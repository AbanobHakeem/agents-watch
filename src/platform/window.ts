// AgentWatch as an app: its own window, and an entry in the desktop's app menu.
// The window is a Chromium-family browser in app mode (no tabs or address bar); without one,
// the page opens in the default browser instead.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LINUX_BROWSERS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge', 'vivaldi'];
const MAC_BROWSERS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

function onPath(name: string, env = process.env): string | undefined {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {}
  }
  return undefined;
}

/** A browser that can show a page as an app window, if there is one. */
export function appBrowser(platform = process.platform, env = process.env): string | undefined {
  if (env.AW_BROWSER) return env.AW_BROWSER;
  if (platform === 'darwin') return MAC_BROWSERS.find((file) => fs.existsSync(file));
  if (platform === 'win32') {
    const roots = [env['ProgramFiles'], env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean) as string[];
    const files = roots.flatMap((root) => [
      path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ]);
    return files.find((file) => fs.existsSync(file));
  }
  for (const name of LINUX_BROWSERS) {
    const found = onPath(name, env);
    if (found) return found;
  }
  return undefined;
}

/** Opens `link` in its own window. Returns how, for the log. */
export function openWindow(link: string): string {
  const browser = appBrowser();
  const [command, args] = browser
    ? [browser, [`--app=${link}`, '--class=AgentWatch']]
    : process.platform === 'darwin'
      ? ['open', [link]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', link]]
        : ['xdg-open', [link]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore' });
  child.on('error', (err) => console.error(`Could not open a window: ${err.message}`));
  child.unref();
  return browser ? `in ${path.basename(browser)}` : 'in your default browser';
}

/** The `aw` script, from both the source and the built copy. */
export const AW_SCRIPT = fileURLToPath(new URL('../../bin/aw.js', import.meta.url));
const ICON = fileURLToPath(new URL('../../web/icon.svg', import.meta.url));

function dataHome(env = process.env): string {
  return env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
}

export function launcherFiles(env = process.env): { entry: string; icon: string } {
  return {
    entry: path.join(dataHome(env), 'applications', 'agentwatch.desktop'),
    icon: path.join(dataHome(env), 'icons', 'hicolor', 'scalable', 'apps', 'agentwatch.svg'),
  };
}

/** Quoting for the Exec line of a desktop entry. */
const quote = (arg: string) => `"${arg.replace(/(["`$\\])/g, '\\$1')}"`;

export function desktopEntry(node: string, script: string): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=AgentWatch',
    'Comment=See and control your AI agents',
    `Exec=${quote(node)} ${quote(script)} app`,
    'Icon=agentwatch',
    'Terminal=false',
    'Categories=Development;',
    'StartupWMClass=AgentWatch',
    '',
  ].join('\n');
}

/** Adds AgentWatch to the app menu (Linux desktops that follow the freedesktop standard). */
export function installLauncher(env = process.env): string {
  const { entry, icon } = launcherFiles(env);
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.mkdirSync(path.dirname(icon), { recursive: true });
  fs.copyFileSync(ICON, icon);
  fs.writeFileSync(entry, desktopEntry(process.execPath, AW_SCRIPT), { mode: 0o644 });
  return entry;
}

export function uninstallLauncher(env = process.env): string {
  const { entry, icon } = launcherFiles(env);
  fs.rmSync(entry, { force: true });
  fs.rmSync(icon, { force: true });
  return entry;
}
