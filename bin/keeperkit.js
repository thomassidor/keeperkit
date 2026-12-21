#!/usr/bin/env node
// keeperkit password   asks for a password (not shown) and prints its hash, for an app's config or environment.
// The password is never an argument, so it stays out of shell history. Without a terminal it reads one line
// from stdin: `echo "$PW" | npx keeperkit password`.
import readline from 'node:readline';
import { hashPassword } from '../src/auth/password.js';

const [cmd, ...rest] = process.argv.slice(2);
if (cmd !== 'password' || rest.length) {
  console.error(cmd === 'password' ? 'Type the password at the prompt: arguments end up in shell history.' : 'Usage: keeperkit password');
  process.exit(2);
}

function ask(question) {
  if (!process.stdin.isTTY) {
    return new Promise((resolve) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => (buf += d));
      process.stdin.on('end', () => resolve(buf.split(/\r?\n/)[0]));
    });
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(s); };   // hide what's typed
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
}

const password = await ask('Password (not shown): ');
if (password.length < 10) { console.error('Use at least 10 characters.'); process.exit(2); }
if (process.stdin.isTTY && (await ask('Once more: ')) !== password) { console.error('The two passwords differ.'); process.exit(2); }
console.log(await hashPassword(password));
