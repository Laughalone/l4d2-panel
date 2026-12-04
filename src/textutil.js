'use strict';

function analyzeNewlines(text) {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      if (i > 0 && text[i - 1] === '\r') crlf += 1;
      else lf += 1;
    }
  }
  if (crlf === 0 && lf === 0) return process.platform === 'win32' ? '\r\n' : '\n';
  return crlf >= lf ? '\r\n' : '\n';
}

function applyNewline(text, newline) {
  const lf = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return newline === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

module.exports = { analyzeNewlines, applyNewline };
