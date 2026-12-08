// Puts a copy of the AgentWatch service in desktop/service, for the app to ship: the built
// JavaScript, the page, the production packages, and the Node.js that runs it, so people
// do not need Node.js installed. Native packages (node-pty) are built for the machine this
// runs on, so each platform's app is bundled on that platform.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const out = fileURLToPath(new URL('../service/', import.meta.url));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (args, cwd) => execFileSync(npm, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });

run(['run', 'build'], repo);

for (const entry of fs.readdirSync(out)) if (entry !== '.gitignore') fs.rmSync(path.join(out, entry), { recursive: true, force: true });
for (const dir of ['dist', 'web', 'bin']) fs.cpSync(path.join(repo, dir), path.join(out, dir), { recursive: true });
for (const file of ['package-lock.json', 'LICENSE']) fs.copyFileSync(path.join(repo, file), path.join(out, file));
// Without "prepare", which would try to build again with tools that are not installed here.
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
delete pkg.scripts;
delete pkg.devDependencies;
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify(pkg, null, 2));

// Only the packages the service needs to run.
run(['install', '--omit=dev', '--no-audit', '--no-fund'], out);

// node-pty ships prebuilt binaries for every platform; keep only this one's.
const prebuilds = path.join(out, 'node_modules', 'node-pty', 'prebuilds');
if (fs.existsSync(prebuilds)) {
  for (const dir of fs.readdirSync(prebuilds)) {
    if (dir !== `${process.platform}-${process.arch}`) fs.rmSync(path.join(prebuilds, dir), { recursive: true, force: true });
  }
}

const node = path.join(out, process.platform === 'win32' ? 'node.exe' : 'node');
fs.copyFileSync(process.execPath, node);
fs.chmodSync(node, 0o755);
console.log(`Bundled the service with Node ${process.version} in ${out}`);
