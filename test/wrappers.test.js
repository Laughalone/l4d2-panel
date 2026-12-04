'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createGit } = require('../src/gitops');
const { createCompiler } = require('../src/compiler');

function mockExec(handler) {
  const calls = [];
  function execFile(cmd, args, opts, cb) {
    calls.push({ cmd, args, opts });
    assert.equal(opts.shell, false);
    assert.equal(Array.isArray(args), true);
    handler(cmd, args, opts, cb);
  }
  return { execFile, calls };
}

test('git pull, push, and commit use argument arrays and fast-forward only', async () => {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'l4d2-git-'));
  const calls = [];
  const execFile = (cmd, args, opts, cb) => {
    calls.push({ cmd, args, opts });
    assert.equal(cmd, 'git');
    assert.equal(opts.shell, false);
    assert.equal(opts.cwd, repo);
    assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(opts.env.GCM_INTERACTIVE, 'never');
    if (args[0] === 'status') {
      cb(null, Buffer.from('## master...origin/master [ahead 2]\n M cfg/server.cfg\n?? sqlite.sq3\n'), Buffer.alloc(0));
      return;
    }
    cb(null, Buffer.from('ok'), Buffer.alloc(0));
  };
  const git = createGit({ repoDir: repo, execFileImpl: execFile });
  const status = await git.status();
  assert.equal(status.branch, 'master');
  assert.equal(status.upstream, 'origin/master');
  assert.equal(status.ahead, 2);
  assert.equal(status.dirty, 2);
  await git.pull();
  await git.push();
  await git.commit(['cfg/server.cfg'], '調整主機名稱');
  assert.deepEqual(calls[1].args, ['pull', '--ff-only', '--no-rebase']);
  assert.deepEqual(calls[2].args, ['push', 'origin', 'HEAD']);
  assert.deepEqual(calls[3].args, ['add', '--', 'cfg/server.cfg']);
  assert.deepEqual(calls[4].args, ['commit', '-m', '調整主機名稱', '--', 'cfg/server.cfg']);
  assert.equal(calls.some((call) => call.args.includes('-A') || call.args.includes('.')), false);
  await assert.rejects(() => git.commit(['../outside.cfg'], 'x'), (err) => err.code === 'PATH_ESCAPE');
  await assert.rejects(() => git.commit(['cfg/server.cfg'], 'line\nbreak'), (err) => err.code === 'GIT_MESSAGE');
  await fsp.rm(repo, { recursive: true, force: true });
});

test('spcomp is invoked outside plugins and failed output is not kept', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'l4d2-sp-'));
  const scripting = path.join(root, 'scripting');
  const include = path.join(scripting, 'include');
  const plugins = path.join(root, 'plugins');
  const staging = path.join(root, 'staging');
  await fsp.mkdir(include, { recursive: true });
  await fsp.mkdir(plugins, { recursive: true });
  await fsp.writeFile(path.join(scripting, 'admin.sp'), '#include <sourcemod>\n');
  const spcomp = path.join(scripting, 'spcomp.exe');
  const good = mockExec((_cmd, args, _opts, cb) => {
    const out = args.find((arg) => arg.startsWith('-o')).slice(2);
    assert.equal(path.basename(out), 'admin.smx');
    assert.equal(out.startsWith(staging), true);
    assert.equal(out.includes(`${path.sep}plugins${path.sep}`), false);
    fs.writeFileSync(out, 'FAKE');
    cb(null, Buffer.from('Code size: 10'), Buffer.alloc(0));
  });
  const compiler = createCompiler({
    spcomp,
    scriptingDir: scripting,
    includeDirs: [include, scripting],
    stagingDir: staging,
    pluginsDir: plugins,
    execFileImpl: good.execFile,
  });
  const result = await compiler.compile('admin.sp');
  assert.equal(result.ok, true);
  assert.equal(result.staged.name, 'admin.smx');
  assert.equal(good.calls[0].cmd, spcomp);
  assert.equal(good.calls[0].opts.cwd, scripting);
  assert.equal(good.calls[0].args.filter((arg) => arg.startsWith('-i')).length, 2);
  assert.equal(fs.existsSync(path.join(plugins, 'admin.smx')), false);

  const bad = mockExec((_cmd, args, _opts, cb) => {
    const out = args.find((arg) => arg.startsWith('-o')).slice(2);
    fs.writeFileSync(out, 'BAD');
    const err = new Error('failed');
    err.code = 1;
    cb(err, Buffer.alloc(0), Buffer.from('admin.sp(1) : error 010: nope'));
  });
  const failing = createCompiler({
    spcomp,
    scriptingDir: scripting,
    includeDirs: [include],
    stagingDir: staging,
    pluginsDir: plugins,
    execFileImpl: bad.execFile,
  });
  const failed = await failing.compile('admin.sp');
  assert.equal(failed.ok, false);
  assert.match(failed.output, /error 010/);
  assert.equal(fs.existsSync(path.join(staging, 'admin.smx')), false);

  const evil = mockExec(() => {
    throw new Error('should not run');
  });
  const guarded = createCompiler({
    spcomp,
    scriptingDir: scripting,
    includeDirs: [include],
    stagingDir: staging,
    pluginsDir: plugins,
    execFileImpl: evil.execFile,
  });
  await assert.rejects(() => guarded.compile('../admin.sp'));
  await assert.rejects(() => guarded.compile('foo.sp & calc'));
  assert.equal(evil.calls.length, 0);
  assert.throws(() => createCompiler({
    spcomp,
    scriptingDir: scripting,
    includeDirs: [include],
    stagingDir: plugins,
    pluginsDir: plugins,
    execFileImpl: evil.execFile,
  }).assertStagingSafe(), (err) => err.code === 'STAGING');
  await fsp.rm(root, { recursive: true, force: true });
});
