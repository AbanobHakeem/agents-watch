// AgentWatch's push relay, as a Cloudflare Worker. A computer running AgentWatch calls it when an
// agent needs you, with the push ID of each paired phone; it wakes the phone through Firebase
// Cloud Messaging.
//
// It holds the Firebase key, which cannot ship inside the public apps. What it sends is always the
// same and says nothing about your agents: the phone then asks your own computer, over your own
// private network, what is going on. It stores nothing; for a few seconds it remembers which push
// IDs it just woke, so it cannot be used to flood a phone.

export interface Env {
  /** The Firebase service account's JSON key, set with: wrangler secret put SERVICE_ACCOUNT */
  SERVICE_ACCOUNT: string;
}

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

type Fetch = typeof fetch;

const PUSH_ID = /^[\w:.-]{20,4096}$/;
const GAP_MS = 10_000;
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const recent = new Map<string, number>();
let access: { token: string; until: number; account: string } | undefined;

const json = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const base64url = (data: ArrayBuffer | string) =>
  btoa(typeof data === 'string' ? data : String.fromCharCode(...new Uint8Array(data)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/** A Google access token for sending, from the service account's key. Kept until shortly before it expires. */
async function accessToken(account: ServiceAccount, send: Fetch, now: number): Promise<string> {
  if (access && access.account === account.client_email && now < access.until) return access.token;
  const pem = account.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const iat = Math.floor(now / 1000);
  const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(
    JSON.stringify({ iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }),
  )}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const res = await send(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${base64url(signature)}` }),
  });
  if (!res.ok) throw new Error(`Google refused the key (${res.status})`);
  const reply = (await res.json()) as { access_token: string; expires_in: number };
  access = { token: reply.access_token, until: now + (reply.expires_in - 300) * 1000, account: account.client_email };
  return access.token;
}

export async function handle(req: Request, env: Env, send: Fetch = fetch, now = Date.now()): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'POST only' });
  const body = (await req.json().catch(() => undefined)) as { token?: unknown } | undefined;
  const token = body?.token;
  if (typeof token !== 'string' || !PUSH_ID.test(token)) return json(400, { error: 'send {"token": push ID}' });

  if (now - (recent.get(token) ?? 0) < GAP_MS) return json(429, { error: 'woken a moment ago' });
  if (recent.size > 50_000) recent.clear();
  recent.set(token, now);

  let account: ServiceAccount;
  try {
    account = JSON.parse(env.SERVICE_ACCOUNT);
  } catch {
    return json(503, { error: 'the relay has no Firebase key yet' });
  }

  try {
    const res = await send(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken(account, send, now)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          token,
          data: { kind: 'needs-you' },
          // High priority wakes a sleeping phone; one waiting push replaces another.
          android: { priority: 'HIGH', ttl: '600s', collapse_key: 'needs-you' },
        },
      }),
    });
    if (res.ok) return json(200, {});
    // The app was uninstalled or its data cleared: the computer should forget this ID.
    if (res.status === 404 || res.status === 400) return json(410, { error: 'unknown push ID' });
    return json(502, { error: `Firebase did not take it (${res.status})` });
  } catch (err) {
    return json(502, { error: (err as Error).message });
  }
}

export default { fetch: (req: Request, env: Env) => handle(req, env) };
