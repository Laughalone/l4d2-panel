'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const {
  parseChangelog,
  extractSection,
  sectionsBetween,
  formatSections,
  MAX_INPUT_BYTES,
  MAX_OUTPUT_CHARS,
} = require('../src/changelog');
const { rawChangelogUrl } = require('../src/update/release');
const { loadConfig } = require('../src/config');
const { buildContext } = require('../src/server');
const MdLite = require('../public/mdlite');

function headerMap(map) {
  return { get: (name) => map[String(name).toLowerCase()] ?? null };
}

function runNodeScript(scriptPath, args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [scriptPath, ...args], { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function createUpdateEnv({ fetchImpl, version = '1.0.9' }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-cl-upd-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  const config = loadConfig({
    panelRoot: panel,
    skipEnv: true,
    quiet: true,
    overrides: {
      host: '127.0.0.1',
      port: 0,
      server: {
        root: game,
        gameDir: game,
        rcon: { host: '127.0.0.1', port: 1, password: 'x', autoReadFromServerCfg: false, timeoutMs: 1000 },
      },
      dataDir: path.join(panel, 'data'),
      stagingDir: path.join(panel, 'staging'),
    },
  });
  const ctx = await buildContext(config, { fetchImpl, version });
  return {
    root,
    panel,
    ctx,
    async close() {
      ctx.publicStatus.stop();
      ctx.tls.stop();
      ctx.updates.stop();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

const SAMPLE_CHANGELOG = `# 更新日誌

這是一段前言，應該被略過。

## 1.0.12 - 未發布

### 新增
- 新功能十二

## v1.0.11 - 2026-12-06

### 新增
- 新功能十一

### 修正
- 修正十一

## 1.0.10 - 2026-12-05

### 變更
- 變更十

## 1.0.9 - 2026-12-01

### 新增
- 舊版功能九
`;

test('parseChangelog, extractSection, and sectionsBetween handle ordering, v-prefix, dates, junk, and caps', () => {
  const sections = parseChangelog(SAMPLE_CHANGELOG);
  assert.equal(sections.length, 4);
  assert.deepEqual(sections.map((s) => ({ v: s.version, d: s.date })), [
    { v: '1.0.12', d: '未發布' },
    { v: '1.0.11', d: '2026-12-06' },
    { v: '1.0.10', d: '2026-12-05' },
    { v: '1.0.9', d: '2026-12-01' },
  ]);

  // extractSection supports both plain and v-prefixed versions
  assert.match(extractSection(SAMPLE_CHANGELOG, '1.0.11'), /新功能十一/);
  assert.match(extractSection(SAMPLE_CHANGELOG, 'v1.0.11'), /修正十一/);
  assert.equal(extractSection(SAMPLE_CHANGELOG, '9.9.9'), null);
  assert.equal(extractSection(SAMPLE_CHANGELOG, 'not-a-version'), null);

  // sectionsBetween returns strictly installed < v <= latest, newest first
  const between = sectionsBetween(SAMPLE_CHANGELOG, '1.0.9', '1.0.11');
  assert.deepEqual(between.map((s) => s.version), ['1.0.11', '1.0.10']);

  // Out-of-order input is still sorted newest first
  const shuffled = '## 1.0.10 - 2026-12-05\n- A\n\n## 1.0.11 - 2026-12-06\n- B\n';
  assert.deepEqual(sectionsBetween(shuffled, 'v1.0.9', 'v1.0.11').map((s) => s.version), ['1.0.11', '1.0.10']);

  // installed == latest => empty; installed > latest => empty
  assert.deepEqual(sectionsBetween(SAMPLE_CHANGELOG, '1.0.11', '1.0.11'), []);
  assert.deepEqual(sectionsBetween(SAMPLE_CHANGELOG, '1.0.12', '1.0.11'), []);

  // Junk / non-string input
  assert.deepEqual(parseChangelog(null), []);
  assert.deepEqual(parseChangelog('no headings here\njust junk'), []);
  assert.deepEqual(sectionsBetween('junk', '1.0.0', '2.0.0'), []);

  // Huge input (> 200KB) is capped safely and huge output (~20000 chars) is capped
  const bigLine = `- ${'甲'.repeat(100)}\n`;
  const hugeChangelog = `## 2.0.0 - 2026-12-10\n### 新增\n${bigLine.repeat(1000)}\n## 1.5.0 - 2026-12-01\n- old\n`;
  assert.ok(Buffer.byteLength(hugeChangelog, 'utf8') > MAX_INPUT_BYTES);
  const bigParsed = parseChangelog(hugeChangelog);
  assert.ok(bigParsed.length >= 1);
  assert.equal(bigParsed[0].version, '2.0.0');
  assert.ok(bigParsed[0].body.length <= MAX_OUTPUT_CHARS);
  const formatted = formatSections(bigParsed);
  assert.ok(formatted.length <= MAX_OUTPUT_CHARS);
});

test('scripts/changelog-section.js outputs matching section and exits 0 with empty output when missing', async () => {
  const script = path.join(__dirname, '..', 'scripts', 'changelog-section.js');
  const ok = await runNodeScript(script, ['v1.0.10']);
  assert.match(ok.stdout, /### 新增/);
  assert.match(ok.stdout, /### 變更/);
  assert.equal(ok.stdout.includes('## 1.0.10'), false);

  const missing = await runNodeScript(script, ['v9.9.9']);
  assert.equal(missing.stdout, '');
});

test('rawChangelogUrl validates repo and strict tag format', () => {
  assert.equal(
    rawChangelogUrl('Laughalone/l4d2-panel', 'v1.0.11'),
    'https://raw.githubusercontent.com/Laughalone/l4d2-panel/v1.0.11/CHANGELOG.md',
  );
  assert.equal(
    rawChangelogUrl('Laughalone/l4d2-panel', '1.0.11'),
    'https://raw.githubusercontent.com/Laughalone/l4d2-panel/1.0.11/CHANGELOG.md',
  );
  assert.throws(() => rawChangelogUrl('bad repo', 'v1.0.11'));
  assert.throws(() => rawChangelogUrl('Laughalone/l4d2-panel', 'v1.0.11/../evil'));
  assert.throws(() => rawChangelogUrl('Laughalone/l4d2-panel', 'v1.0.11-rc.1'));
  assert.throws(() => rawChangelogUrl('Laughalone/l4d2-panel', 'main'));
});

test('update service uses raw CHANGELOG notes for versions newer than installed, reuses cache, and invalidates on version change', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const href = String(url);
    calls.push({ url: href, opts });
    if (href.startsWith('https://github.com/')) {
      return {
        status: 302,
        headers: headerMap({ location: 'https://github.com/Laughalone/l4d2-panel/releases/tag/v1.0.11' }),
        body: { cancel: async () => {} },
      };
    }
    if (href === 'https://raw.githubusercontent.com/Laughalone/l4d2-panel/v1.0.11/CHANGELOG.md') {
      assert.equal(opts.headers.Authorization, undefined);
      return {
        status: 200,
        ok: true,
        headers: headerMap({}),
        text: async () => SAMPLE_CHANGELOG,
      };
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  const env = await createUpdateEnv({ fetchImpl, version: '1.0.9' });
  try {
    const first = await env.ctx.updates.check({ manual: true, user: 'admin', ip: '127.0.0.1' });
    assert.equal(first.updateAvailable, true);
    assert.equal(first.latestVersion, '1.0.11');
    assert.equal(first.error, null);
    assert.equal(first.notice, null);
    assert.equal(first.htmlUrl, 'https://github.com/Laughalone/l4d2-panel/releases/tag/v1.0.11');
    // Includes 1.0.11 and 1.0.10 (newest first), excludes 1.0.9 (installed) and 1.0.12 (newer than latest)
    assert.ok(first.notes.includes('## 1.0.11 - 2026-12-06'));
    assert.ok(first.notes.includes('## 1.0.10 - 2026-12-05'));
    assert.ok(first.notes.indexOf('1.0.11') < first.notes.indexOf('1.0.10'));
    assert.equal(first.notes.includes('1.0.9'), false);
    assert.equal(first.notes.includes('1.0.12'), false);
    // Did NOT touch api.github.com
    assert.equal(calls.some((c) => c.url.includes('api.github.com')), false);
    assert.equal(calls.filter((c) => c.url.includes('raw.githubusercontent.com')).length, 1);

    // Second check reuses notes-cache.json without fetching raw again
    const second = await env.ctx.updates.check({ manual: true, user: 'admin', ip: '127.0.0.1' });
    assert.equal(second.notes, first.notes);
    assert.equal(calls.filter((c) => c.url.includes('raw.githubusercontent.com')).length, 1);

    // Simulate installed version changing to 1.0.10: cache for 1.0.9 must be invalidated
    const cachePath = path.join(env.panel, 'data', 'update', 'notes-cache.json');
    const savedCache = JSON.parse(await fs.readFile(cachePath, 'utf8'));
    assert.equal(savedCache.installedVersion, '1.0.9');

    const ctx2 = await buildContext(env.ctx.config, { fetchImpl, version: '1.0.10' });
    try {
      const third = await ctx2.updates.check({ manual: true, user: 'admin', ip: '127.0.0.1' });
      assert.equal(calls.filter((c) => c.url.includes('raw.githubusercontent.com')).length, 2);
      assert.ok(third.notes.includes('## 1.0.11 - 2026-12-06'));
      assert.equal(third.notes.includes('1.0.10'), false);
    } finally {
      ctx2.publicStatus.stop();
      ctx2.tls.stop();
      ctx2.updates.stop();
    }
  } finally {
    await env.close();
  }
});

test('update service falls back to release body when raw CHANGELOG fails and handles API rate limit gracefully', async () => {
  const calls = [];
  let apiMode = 'ok';
  const reset = Math.floor(Date.now() / 1000) + 1800;
  const fetchImpl = async (url) => {
    const href = String(url);
    calls.push(href);
    if (href.startsWith('https://github.com/')) {
      return {
        status: 302,
        headers: headerMap({ location: 'https://github.com/Laughalone/l4d2-panel/releases/tag/v1.0.11' }),
        body: { cancel: async () => {} },
      };
    }
    if (href.startsWith('https://raw.githubusercontent.com/')) {
      return { status: 404, ok: false, headers: headerMap({}), text: async () => 'Not Found' };
    }
    if (href.startsWith('https://api.github.com/')) {
      if (apiMode === 'ratelimit') {
        return {
          status: 429,
          ok: false,
          headers: headerMap({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }),
          text: async () => '{"message":"rate limit"}',
        };
      }
      return {
        status: 200,
        ok: true,
        headers: headerMap({ etag: '"rel-1"' }),
        text: async () => JSON.stringify({
          tag_name: 'v1.0.11',
          body: '### 新增\n- 備援發行說明',
          html_url: 'https://github.com/Laughalone/l4d2-panel/releases/tag/v1.0.11',
        }),
      };
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  const env1 = await createUpdateEnv({ fetchImpl, version: '1.0.10' });
  try {
    const res = await env1.ctx.updates.check({ manual: true, user: 'admin', ip: '127.0.0.1' });
    assert.equal(res.updateAvailable, true);
    assert.match(res.notes, /備援發行說明/);
    assert.equal(res.notice, null);
  } finally {
    await env1.close();
  }

  apiMode = 'ratelimit';
  const env2 = await createUpdateEnv({ fetchImpl, version: '1.0.10' });
  try {
    const res = await env2.ctx.updates.check({ manual: true, user: 'admin', ip: '127.0.0.1' });
    assert.equal(res.updateAvailable, true);
    assert.equal(res.latestVersion, '1.0.11');
    assert.equal(res.error, null);
    assert.match(res.notice, /仍可更新/);
  } finally {
    await env2.close();
  }
});

test('MdLite.parse emits expected tokens and strips minimal emphasis without interpreting HTML', () => {
  const input = [
    '## 1.0.11 - 2026-12-06',
    '### 新增',
    '- 支援 **粗體** 與 `maps *` 指令',
    '- 測試 <script>alert(1)</script> 與 <img src=x onerror=alert(1)>',
    '一般段落說明',
  ].join('\n');

  const tokens = MdLite.parse(input);
  assert.deepEqual(tokens, [
    { type: 'h2', text: '1.0.11 - 2026-12-06' },
    { type: 'h3', text: '新增' },
    { type: 'li', text: '支援 粗體 與 maps * 指令' },
    { type: 'li', text: '測試 <script>alert(1)</script> 與 <img src=x onerror=alert(1)>' },
    { type: 'p', text: '一般段落說明' },
  ]);
});

test('MdLite.render builds DOM safely via createElement/textContent only (XSS payload stays literal text)', () => {
  function makeNode(tag) {
    return {
      tag,
      className: '',
      children: [],
      _text: '',
      get textContent() {
        return this._text;
      },
      set textContent(v) {
        this._text = String(v);
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
    };
  }
  const fakeDoc = {
    createDocumentFragment: () => makeNode('#fragment'),
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ tag: '#text', textContent: String(text), children: [] }),
  };

  const payload = [
    '## 1.0.11 - 未發布',
    '### 新增',
    '- <script>alert("xss")</script>',
    '- <img src=x onerror=alert(1)>',
    '普通段落 <svg onload=alert(1)>',
  ].join('\n');

  const frag = MdLite.render(payload, fakeDoc);
  assert.equal(frag.tag, '#fragment');
  assert.deepEqual(frag.children.map((n) => n.tag), ['h4', 'div', 'ul', 'p']);
  assert.equal(frag.children[0].textContent, '1.0.11 - 未發布');
  assert.equal(frag.children[1].children[0].tag, 'strong');
  assert.equal(frag.children[1].children[0].textContent, '新增');

  const ul = frag.children[2];
  assert.equal(ul.children.length, 2);
  assert.equal(ul.children[0].tag, 'li');
  assert.equal(ul.children[0].textContent, '<script>alert("xss")</script>');
  assert.equal(ul.children[1].tag, 'li');
  assert.equal(ul.children[1].textContent, '<img src=x onerror=alert(1)>');
  assert.equal(frag.children[3].textContent, '普通段落 <svg onload=alert(1)>');

  // Verify no unsafe element tags were created anywhere in the tree
  const allTags = [];
  (function walk(node) {
    allTags.push(node.tag);
    for (const ch of (node.children || [])) walk(ch);
  }(frag));
  assert.equal(allTags.includes('script'), false);
  assert.equal(allTags.includes('img'), false);
  assert.equal(allTags.includes('svg'), false);
});

test('public/mdlite.js and public/app.js contain no unsafe HTML injection sinks', async () => {
  const forbidden = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
  const mdliteSrc = await fs.readFile(path.join(__dirname, '..', 'public', 'mdlite.js'), 'utf8');
  assert.equal(forbidden.test(mdliteSrc), false, 'public/mdlite.js must not contain unsafe HTML sinks');

  const appSrc = await fs.readFile(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.equal(forbidden.test(appSrc), false, 'public/app.js must not contain unsafe HTML sinks');
});
