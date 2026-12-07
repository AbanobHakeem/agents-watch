// How the `aw` command finds the running service: a small file only this user can read.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ServiceFile {
  url: string;
  /** Unlike the page's token, this one may start any command, not only the known agents. */
  adminToken: string;
  pid: number;
}

export function serviceFilePath(env: Record<string, string | undefined> = process.env): string {
  return path.join(env.AW_HOME || path.join(os.homedir(), '.agentwatch'), 'service.json');
}

export function writeServiceFile(data: ServiceFile): void {
  const file = serviceFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.rmSync(file, { force: true }); // so the mode below applies
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
}

export function readServiceFile(): ServiceFile | undefined {
  try {
    return JSON.parse(fs.readFileSync(serviceFilePath(), 'utf8')) as ServiceFile;
  } catch {
    return undefined;
  }
}

export function removeServiceFile(): void {
  if (readServiceFile()?.pid === process.pid) fs.rmSync(serviceFilePath(), { force: true });
}
