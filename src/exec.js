'use strict';

const path = require('path');
const { execFile } = require('child_process');

function decodeOutput(buf) {
  if (!buf || !buf.length) return '';
  const utf8 = buf.toString('utf8');
  if (utf8.includes('\uFFFD')) return buf.toString('latin1');
  return utf8;
}

function runExec(execFileImpl, cmd, args, opts) {
  if (typeof cmd !== 'string' || !cmd) return Promise.reject(new Error('指令不合法'));
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    return Promise.reject(new Error('參數必須是字串陣列'));
  }
  const impl = execFileImpl || execFile;
  return new Promise((resolve, reject) => {
    impl(cmd, args, { ...opts, encoding: 'buffer', shell: false, windowsHide: true }, (err, stdout, stderr) => {
      const out = decodeOutput(stdout);
      const errOut = decodeOutput(stderr);
      if (err) {
        let message = (errOut || out || '').trim();
        if (!message) {
          if (err.code === 'ENOENT') message = `找不到可執行檔：${path.basename(cmd)}`;
          else if (err.killed) message = '指令逾時或被中止';
          else message = err.message || '指令失敗';
        }
        const wrapped = new Error(message.slice(0, 4000));
        wrapped.code = 'EXEC_FAILED';
        wrapped.exitCode = err.code;
        wrapped.stdout = out;
        wrapped.stderr = errOut;
        wrapped.commandArgs = args;
        wrapped.command = cmd;
        reject(wrapped);
        return;
      }
      resolve({ stdout: out, stderr: errOut, args, command: cmd });
    });
  });
}

module.exports = { runExec, decodeOutput };
