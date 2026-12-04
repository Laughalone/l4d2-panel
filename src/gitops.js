'use strict';

const path = require('path');
const { runExec } = require('./exec');
const { normalizeRelative, isInside } = require('./safe-path');
const { PanelError } = require('./errors');

function createGit({ repoDir, execFileImpl }) {
  function run(args, timeoutMs) {
    return runExec(execFileImpl, 'git', args, {
      cwd: repoDir,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
      },
    });
  }

  function assertRepoPath(rel) {
    const parts = normalizeRelative(rel);
    const abs = path.resolve(repoDir, ...parts);
    if (!isInside(repoDir, abs)) throw new PanelError('路徑超出存放庫。', 'PATH_ESCAPE', 400);
    return parts.join('/');
  }

  async function status() {
    const { stdout } = await run(['status', '--porcelain=v1', '-b'], 30000);
    const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0);
    let branch = '';
    let upstream = '';
    let ahead = 0;
    let behind = 0;
    const entries = [];
    for (const line of lines) {
      if (line.startsWith('##')) {
        const head = line.slice(2).trim();
        const match = head.match(/^(\S+?)(?:\.\.\.(\S+))?(?:\s+\[(.+)\])?$/);
        if (match) {
          branch = match[1];
          upstream = match[2] || '';
          const bracket = match[3] || '';
          const aheadMatch = bracket.match(/ahead\s+(\d+)/);
          const behindMatch = bracket.match(/behind\s+(\d+)/);
          if (aheadMatch) ahead = Number(aheadMatch[1]);
          if (behindMatch) behind = Number(behindMatch[1]);
        } else {
          branch = head;
        }
        continue;
      }
      entries.push({ code: line.slice(0, 2), path: line.slice(3) });
    }
    return {
      branch,
      upstream,
      ahead,
      behind,
      dirty: entries.length,
      entries: entries.slice(0, 200),
      truncated: entries.length > 200,
    };
  }

  function pull() {
    return run(['pull', '--ff-only', '--no-rebase'], 120000);
  }

  async function commit(relPaths, message) {
    if (!Array.isArray(relPaths) || relPaths.length === 0) {
      throw new PanelError('沒有要提交的檔案。', 'GIT_PATH', 400);
    }
    if (relPaths.length > 20) throw new PanelError('一次最多提交 20 個檔案。', 'GIT_PATH', 400);
    const msg = typeof message === 'string' ? message.trim() : '';
    if (!msg || msg.length > 200 || /[\r\n\0]/.test(msg)) {
      throw new PanelError('提交訊息需為單行，1 到 200 字。', 'GIT_MESSAGE', 400);
    }
    const safe = relPaths.map(assertRepoPath);
    await run(['add', '--', ...safe], 30000);
    try {
      const result = await run(['commit', '-m', msg, '--', ...safe], 30000);
      return { ...result, nothing: false };
    } catch (err) {
      const blob = `${err.stdout || ''}\n${err.stderr || ''}`;
      if (/nothing to commit|no changes added to commit|nothing added to commit/i.test(blob)) {
        return { stdout: blob.trim(), stderr: '', args: err.commandArgs, nothing: true };
      }
      throw err;
    }
  }

  function push() {
    return run(['push', 'origin', 'HEAD'], 120000);
  }

  return { status, pull, commit, push, assertRepoPath };
}

module.exports = { createGit };
