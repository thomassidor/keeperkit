// Arguments reach a command unchanged: a script, or a .cmd shim on Windows (cmd.exe's quoting).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onPath, spawnCommand } from '../src/llm/spawn.js';

test('tricky arguments reach a script or .cmd shim unchanged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeperkit-spawn-'));
  const js = path.join(dir, 'echo-args.js');
  fs.writeFileSync(js, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  const win = process.platform === 'win32';
  const cmd = path.join(dir, win ? 'echo-args.cmd' : 'echo-args');
  if (win) fs.writeFileSync(cmd, `@"${process.execPath}" "${js}" %*\r\n`);
  else fs.writeFileSync(cmd, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  const tricky = ['', 'a b', '"quoted"', '100%', '%PATH%', 'a&b|c<d>e', '^caret', '!bang!', 'back\\slash\\', 'end\\"q', 'x,y;z', '(paren)',
    JSON.stringify({ type: 'object', enum: ['needs info', 'wont_do'], s: 'it\'s "fine" & ok' })];
  const out = await new Promise((resolve, reject) => {
    const child = spawnCommand(cmd, tricky, { env: process.env });
    let s = '';
    child.stdout.on('data', (d) => (s += d));
    child.on('error', reject);
    child.on('close', () => resolve(s));
  });
  assert.deepEqual(JSON.parse(out), tricky);
  assert.equal(onPath(cmd), true);
  assert.equal(onPath(path.join(dir, 'missing')), false);
  assert.equal(onPath(''), false);
});
