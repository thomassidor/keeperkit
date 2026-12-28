// Shared by the tests of the CLI backends: test/fake-cli.js behind a launcher, as an installed CLI is.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-cli.js');

/** A launcher for a script: a shell script, or a .cmd shim on Windows (cmd.exe, with the script as its child). */
export function launcher(dir, name, script, { exec = true } = {}) {
  const cmd = path.join(dir, process.platform === 'win32' ? `${name}.cmd` : name);
  if (process.platform === 'win32') fs.writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`);
  else fs.writeFileSync(cmd, `#!/bin/sh\n${exec ? 'exec ' : ''}"${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return cmd;
}

/** Each test gets its own log; the fake CLI reads its settings from the environment. restore() puts it back. */
export function withFake(kind, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeperkit-test-'));
  const log = path.join(dir, 'calls.jsonl');
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_CLI: kind, FAKE_CLI_LOG: log, ...extra });
  return {
    dir, log, cmd: launcher(dir, 'fake', FAKE),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    restore: () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); },
  };
}

/** Whether a process is still there. */
export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Waits until check() is true, looking every 25 ms; false when it never was. */
export async function until(check, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return Boolean(await check());
}
