# The phone, from anywhere

Goal: press **Phone** on the computer, scan the code, and the phone shows the same page as the
computer, at home or away, with nothing else to install and nothing to pay.

## Where it stands

Already working:

- Pairing by QR code, with the computer's certificate fingerprint in the code.
- The Android app shows the computer's own page, so it is always the same version as the computer.
- Push through the relay and Firebase Cloud Messaging wakes the phone when an agent needs you.

What is missing is reach. The phone connects straight to the computer, so it works only on the same
Wi-Fi, or with Tailscale on both.

## The design: a tunnel through the relay

```
WebView ──https──▶ local proxy on the phone ──┬── same Wi-Fi ──────────────▶ computer :7319
 (127.0.0.1:7319)                             └── wss ─▶ relay (Cloudflare) ◀── wss ── computer
```

- The computer keeps one outgoing WebSocket open to the relay. No port is opened on the computer
  or the router.
- The phone app runs a small proxy on the phone. The page always loads from `https://127.0.0.1:7319`,
  so its saved settings stay put. For each connection the proxy goes straight to the computer when
  it is on the same network, and through the relay otherwise.
- **The relay only ever sees encrypted bytes.** The TLS connection runs from the WebView to the
  computer, through the relay; the app trusts only the certificate fingerprint from the pairing code,
  as it does today. The relay cannot read or change what passes.
- The relay holds a room per computer, named by a hash of a secret the computer keeps. Only the
  computer can open its room; a phone needs the room name, which only comes in the pairing code. A
  phone in the room still needs its own token, as now.

### Why not a Firebase database

Firestore or the Realtime Database would mean rebuilding the page on top of synced data, would put
your agents' prompts, code and output on Google's servers, and the free quotas (20,000 Firestore
writes a day; 100 connections and 10 GB a month for the Realtime Database) would run out within
hours of live terminal output. Firebase stays for what it is good at here: waking the phone.

### What it costs

Nothing, on Cloudflare's free plan, for one person:

| Free allowance | Use |
|---|---|
| Workers: 100,000 requests a day | One per WebSocket opened, one per push |
| Durable Objects: 100,000 requests a day, WebSocket messages counted 20 to 1 | About 2 million tunnel messages a day |
| Durable Objects: 13,000 GB-seconds a day | Idle connections sleep (hibernation) and use none; an active room uses at most ~11,000 a day |
| Firebase Cloud Messaging | Free, no limit |

## Steps

Steps 1 to 3 and 5 are built and tested, the relay also in Cloudflare's own runtime (`wrangler dev`). The
app builds; it has not been tried on a phone away from home yet, since the relay is not deployed.

1. **Relay: tunnel rooms.** A Durable Object per computer that joins the computer's WebSocket to the
   phones'. Frames are `[stream][kind][bytes]`; the relay adds which phone a frame is from.
2. **Computer: tunnel client.** With phone access on, connect to the relay, open a local connection
   to the phone listener for each stream the phone opens, and reconnect when the network drops. The
   pairing code carries the room. The phone listener accepts the app's local address.
3. **Android: local proxy.** Same network first, relay otherwise. Background checks and push
   registration go through it too.
4. **Deploy the relay** to Cloudflare (free account), and set it as the default.
5. **No more `--phone`.** Done: phone access is switched on and off from the page, without a
   restart, and remembered in `~/.agentwatch/phone.json`. The desktop app's tray checkbox is gone.
   With no single private network (or a relay), the computer listens on `127.0.0.1` alone and the
   relay carries the phone in. The certificate now also covers `127.0.0.1`, so moving between
   networks no longer means pairing again.
6. **Same as the computer?** A phone cannot open terminals or start agents today, on purpose. Opening
   that up is a decision to make (see below).
7. **iPhone.** The page works in Safari on the same network today. An app needs a Mac to build and a
   paid Apple developer account, so it is not free.

## The Flutter app (`mobile/`)

The phone app is being rewritten in Flutter so one code base can later run on iPhone, Mac and the
web. It speaks the same protocol as the Kotlin app in `android/` (same pairing link, same relay
frames), so nothing changes on the computer or the relay.

Done: an animated pairing flow built around the robot (scan or paste, then three steps that tick
off: finding the computer, checking its certificate, pairing), the computer's page in a WebView
through the local proxy, direct on the same network and through the relay otherwise, and tests for
the pairing link and the relay frames. `lib/preview.dart` shows every screen in a browser.

Not yet: push notifications (Firebase) and the background check for phones without push. The web
build only shows how the screens look: a browser cannot open the sockets the proxy needs. The
Kotlin app goes once the Flutter one is confirmed on a phone.

## A team on one relay

Each person's computer has its own room, and a phone reaches only the room named in its own QR code,
so five people on one relay never see each other. To stop strangers using the relay, set a team code
(`wrangler secret put TEAM_CODE`): computers and push requests must present it, phones need only
their room. Each person types it once in the Phone dialog; it is kept in `phone.json`, readable by
that user only. A wrong or missing code shows as "refused" in the dialog.

## Decisions to make

- Should a paired phone be able to open terminals and start agents? Over the internet this means
  anyone holding the phone, unlocked, can run commands on the computer.
- The relay runs on whose Cloudflare account: yours (the default for now), or a shared one for
  everyone who installs AgentWatch?

## Limits

- The computer must stay on, awake, and online.
- The tunnel has no flow control of its own yet: a very large download to the phone is buffered by
  the relay. Fine for the page, terminals and feeds.
- The phone's browser, without the app, still works only on the same network: it cannot run the
  proxy, and the relay must never see plain text.
