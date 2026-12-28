// Ending a command ends what it started too: behind a .cmd shim on Windows, or a shell script elsewhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLlm } from '../src/llm/index.js';
import { killTree, spawnCommand } from '../src/llm/spawn.js';
import { alive, launcher, until } from './helpers.js';

// a program that says who it is, then stays for a minute
function sleeper(dir) {
  const js = path.join(dir, 'sleeper.js'), pidFile = path.join(dir, 'pid');
  fs.writeFileSync(js, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 60000);\n`);
  // not exec'ed: the shell stays, and the program is its child, as behind a .cmd shim
  return { cmd: launcher(dir, 'sleeper', js, { exec: false }), pid: async () => ((await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'))) ? Number(fs.readFileSync(pidFile, 'utf8')) : null) };
}

test('killTree ends the program behind the launcher, not only the launcher', async () => {
  const s = sleeper(fs.mkdtempSync(path.join(os.tmpdir(), 'keeperkit-kill-')));
  const child = spawnCommand(s.cmd, [], { stdio: 'ignore', ownGroup: true });
  const closed = new Promise((r) => child.on('close', r));
  const pid = await s.pid();
  assert.ok(pid && pid !== child.pid, 'the program is not the launcher itself');
  assert.equal(alive(pid), true);
  killTree(child);
  await closed;
  assert.equal(await until(() => !alive(pid)), true, 'the program is gone');
  killTree(child);   // once more, on one that has ended: nothing happens
  killTree(null);
});

test('a CLI that takes too long is ended with what it started', { skip: process.platform !== 'win32' && 'the CLI backends give the command no group of its own' }, async () => {
  const s = sleeper(fs.mkdtempSync(path.join(os.tmpdir(), 'keeperkit-kill-')));
  const asked = assert.rejects(createLlm({ backend: 'command', command: s.cmd, timeoutSeconds: 1.5 }).ask({ prompt: 'x' }), (e) => e.code === 'timeout');
  const pid = await s.pid();
  assert.ok(pid);
  await asked;
  assert.equal(await until(() => !alive(pid)), true, 'the program behind the shim is gone');
});
