'use strict';

const { loadConfig } = require('../src/config');
const { createUserStore } = require('../src/users');
const { assertPasswordPolicy, assertUsername, assertNewUsername } = require('../src/password');

async function readStdinLine() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0] || '';
}

function askHidden(prompt) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      if (ch === '\n' || ch === '\r' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        stdout.write('\n');
        resolve(value);
        return;
      }
      if (ch === '\u0003') {
        stdout.write('\n');
        process.exit(1);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
        stdout.clearLine(0);
        stdout.cursorTo(0);
        stdout.write(prompt + '*'.repeat(value.length));
      } else if (ch.charCodeAt(0) >= 32) {
        value += ch;
        stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

async function readPassword() {
  if (!process.stdin.isTTY) return readStdinLine();
  const first = await askHidden('新密碼：');
  const second = await askHidden('再輸入一次：');
  if (first !== second) {
    console.error('兩次輸入的密碼不相同。');
    process.exit(1);
  }
  return first;
}

async function main() {
  const username = process.argv[2];
  if (!username || process.argv.includes('-h') || process.argv.includes('--help')) {
    console.error('用法: npm run set-password -- <帳號>');
    console.error('密碼請在提示後輸入，或從 stdin 傳入一行。不要把密碼放在命令列。');
    process.exit(username ? 0 : 1);
  }
  const config = loadConfig();
  const users = createUserStore(config.resolved.usersFile);
  await users.load();
  const existing = await users.get(username);
  try {
    if (existing) {
      assertUsername(username);
    } else {
      assertNewUsername(username);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const password = await readPassword();
  try {
    assertPasswordPolicy(password, username);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  await users.setPassword(username, password);
  console.log(`已更新帳號 ${username} 的密碼。`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
