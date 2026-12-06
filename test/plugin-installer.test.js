'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { loadConfig } = require('../src/config');
const { buildContext } = require('../src/server');
const { hashPassword } = require('../src/password');
const {
  parseSourceUrl,
  parseAlliedModdersHtml,
  classifySingleFile,
  parseSpIncludes,
  extractSharedPluginFile,
  classifyIncDiff,
  normalizePluginMatchName,
  parseNewstatsIndexHtml,
  matchNewstatsAddon,
  parseNewstatsAddonVersionsHtml,
  compareVersions,
  inferPluginInstallUrl,
  parseSourceRepoUrl,
  parseGitHubAuthorReposHtml,
  matchAuthorRepoNamesForPlugin,
  isCollectionRepoName,
} = require('../src/plugin-installer');

function makeZipBuffer(entries) {
  // Minimal valid uncompressed (STORE) ZIP builder for tests
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const crc = zlib.crc32(dataBuf) >>> 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + dataBuf.length;
  }

  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

function request(port, { method = 'GET', path: urlPath, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function cookieJar(res, jar) {
  for (const h of res.headers['set-cookie'] || []) {
    const [pair] = h.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

test('parseSourceUrl handles GitHub repo/tree/blob/release/raw and AlliedModders, rejecting bad hosts', () => {
  const tree = parseSourceUrl('https://github.com/Silvers/L4D2/tree/main/plugins/l4d_demo');
  assert.equal(tree.kind, 'github_tree');
  assert.equal(tree.owner, 'Silvers');
  assert.equal(tree.repo, 'L4D2');
  assert.equal(tree.ref, 'main');
  assert.equal(tree.subpath, 'plugins/l4d_demo');

  const rel = parseSourceUrl('https://github.com/owner/repo/releases/tag/v1.2.3');
  assert.equal(rel.kind, 'github_release');
  assert.equal(rel.tag, 'v1.2.3');

  const am = parseSourceUrl('https://forums.alliedmods.net/showthread.php?t=321696');
  assert.equal(am.kind, 'alliedmodders');
  assert.equal(am.threadId, '321696');

  assert.throws(() => parseSourceUrl('http://github.com/a/b'), /HTTPS/);
  assert.throws(() => parseSourceUrl('https://evil.example.com/a/b'), /不支援的來源網域/);
});

test('parseAlliedModdersHtml extracts first-post attachments, ignores Get Plugin and .smx, finds GitHub links', () => {
  const html = `
    <html><head><title>[L4D2] Demo Plugin - AlliedModders</title></head><body>
    <div id="post_message_1001">
      Source on https://github.com/author/demo_repo
      <a href="attachment.php?attachmentid=555&amp;d=1700000">Get Plugin</a>
      <a href="attachment.php?attachmentid=556&amp;d=1700000">l4d2_demo.smx</a>
      <a href="attachment.php?attachmentid=557&amp;d=1700000">l4d2_demo.sp</a>
      <a href="attachment.php?attachmentid=558&amp;d=1700000">l4d2_demo.gamedata.txt</a>
    </div>
    <div id="post_message_1002">
      <a href="attachment.php?attachmentid=999&amp;d=1700000">reply_file.sp</a>
    </div>
    </body></html>
  `;
  const parsed = parseAlliedModdersHtml(html);
  assert.equal(parsed.title, '[L4D2] Demo Plugin');
  assert.deepEqual(parsed.attachments.map((a) => a.name), ['l4d2_demo.sp', 'l4d2_demo.gamedata.txt']);
  assert.deepEqual(parsed.githubLinks, ['https://github.com/author/demo_repo']);
});

test('classifySingleFile resolves gamedata, translations, data, cfg, ignores .smx and blocks .dll', () => {
  const refs = {
    gamedataNames: new Set(['my_sigs']),
    translationNames: new Set(['my_plugin.phrases.txt']),
    buildPaths: ['data/my_items.txt'],
  };
  assert.equal(classifySingleFile({ sourceRel: 'my_sigs.txt', text: '"Games"\n{\n}' }, refs).targetRel, 'addons/sourcemod/gamedata/my_sigs.txt');
  assert.equal(classifySingleFile({ sourceRel: 'my_plugin.phrases.txt', text: '"Phrases"\n{\n}' }, refs).targetRel, 'addons/sourcemod/translations/my_plugin.phrases.txt');
  assert.equal(classifySingleFile({ sourceRel: 'my_items.txt', text: 'item1\n' }, refs).targetRel, 'addons/sourcemod/data/my_items.txt');
  assert.equal(classifySingleFile({ sourceRel: 'my_plugin.cfg', text: 'sm_my_cvar "1"\n' }, refs).targetRel, 'cfg/sourcemod/my_plugin.cfg');
  assert.equal(classifySingleFile({ sourceRel: 'my_plugin.smx', text: null }, refs).category, 'ignored');
  assert.equal(classifySingleFile({ sourceRel: 'ext.dll', text: null }, refs).category, 'ignored');
  assert.equal(extractSharedPluginFile('public SharedPlugin __pl_l4dh = { file = "left4dhooks.smx" };'), 'left4dhooks.smx');
  assert.equal(classifyIncDiff('stock void Foo() { return; }', 'stock void Foo() { PrintToServer("x"); }').changed, true);
});

test('HTTP plugin installer: owner-only, GitHub subfolder, two-layer dep check, .inc impact & batch recompile', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-installer-'));
  const gameDir = path.join(tmp, 'left4dead2');
  const dataDir = path.join(tmp, 'data');
  const spcomp = path.join(tmp, 'spcomp.exe');

  await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'plugins'), { recursive: true });
  await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'scripting', 'include'), { recursive: true });
  await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'gamedata'), { recursive: true });
  await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'data'), { recursive: true });
  await fs.mkdir(path.join(gameDir, 'cfg', 'sourcemod'), { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(spcomp, 'stub');

  // Existing include & two existing plugins that depend on shared_lib.inc
  await fs.writeFile(
    path.join(gameDir, 'addons', 'sourcemod', 'scripting', 'include', 'shared_lib.inc'),
    'public SharedPlugin __pl_shared = {\n  name = "shared_lib",\n  file = "shared_lib.smx",\n};\nstock int OldHelper() { return 1; }\n',
  );
  await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'plugins', 'shared_lib.smx'), 'SMX_SHARED_OLD');
  await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'plugins', 'dep_ok.smx'), 'SMX_DEP_OK_OLD');
  await fs.writeFile(
    path.join(gameDir, 'addons', 'sourcemod', 'scripting', 'dep_ok.sp'),
    '#include <shared_lib>\npublic void OnPluginStart() {}\n',
  );
  await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'plugins', 'dep_fail.smx'), 'SMX_DEP_FAIL_ORIG');
  await fs.writeFile(
    path.join(gameDir, 'addons', 'sourcemod', 'scripting', 'dep_fail.sp'),
    '#include <shared_lib>\n// FORCE_FAIL\npublic void OnPluginStart() {}\n',
  );
  // Existing custom cfg that should be protected (not overwritten by default)
  await fs.writeFile(path.join(gameDir, 'cfg', 'sourcemod', 'shared_lib.cfg'), 'sm_shared_val "99"\n');

  // Build GitHub ZIP containing subfolder "plugins/shared_lib"
  const ghZip = makeZipBuffer([
    { name: 'repo-main/plugins/shared_lib/addons/sourcemod/scripting/shared_lib.sp', content: '#include <shared_lib>\npublic Plugin myinfo = { name = "Shared", version = "2.0" };\npublic void OnPluginStart() { LoadGameConfigFile("shared_sigs"); }\n' },
    { name: 'repo-main/plugins/shared_lib/addons/sourcemod/scripting/include/shared_lib.inc', content: 'public SharedPlugin __pl_shared = {\n  name = "shared_lib",\n  file = "shared_lib.smx",\n};\nstock int OldHelper() { return 2; }\n' },
    { name: 'repo-main/plugins/shared_lib/addons/sourcemod/gamedata/shared_sigs.txt', content: '"Games"\n{\n  "left4dead2" {}\n}\n' },
    { name: 'repo-main/plugins/shared_lib/addons/sourcemod/data/shared_extra.txt', content: 'data=1\n' },
    { name: 'repo-main/plugins/shared_lib/cfg/sourcemod/shared_lib.cfg', content: 'sm_shared_val "1"\n' },
    { name: 'repo-main/plugins/shared_lib/addons/sourcemod/plugins/shared_lib.smx', content: 'UNTRUSTED_SMX' },
  ]);

  const missingDepZip = makeZipBuffer([
    { name: 'repo-main/needs_missing.sp', content: '#include <totally_missing_lib>\npublic void OnPluginStart() {}\n' },
  ]);

  const rconCommands = [];
  let remoteSha = 'aaaa111122223333444455556666777788889999';
  let amAttId = '557';
  const mockFetch = async (url) => {
    if (url.includes('codeload.github.com/author/repo/zip/main')) {
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/zip']]), arrayBuffer: async () => ghZip };
    }
    if (url.includes('codeload.github.com/author/missing/zip/main')) {
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/zip']]), arrayBuffer: async () => missingDepZip };
    }
    if (url.includes('api.github.com/repos/author/repo/commits')) {
      const payload = Buffer.from(JSON.stringify([{
        sha: remoteSha,
        commit: { committer: { date: '2026-12-06T12:00:00Z' } },
      }]));
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), arrayBuffer: async () => payload };
    }
    if (url.includes('forums.alliedmods.net/showthread.php?t=109797')) {
      const html = Buffer.from(`<title>Test AM</title><div id="post_message_1"><a href="attachment.php?attachmentid=${amAttId}&amp;d=1800000000">demo.sp</a></div>`);
      return { ok: true, status: 200, headers: new Map([['content-type', 'text/html']]), arrayBuffer: async () => html };
    }
    if (url.includes('forums.alliedmods.net/showthread.php?t=315602')) {
      return {
        ok: false,
        status: 403,
        headers: new Map([['cf-mitigated', 'challenge'], ['server', 'cloudflare']]),
        arrayBuffer: async () => Buffer.from('<title>Just a moment...</title>'),
      };
    }
    if (url === 'https://www.sourcemod.net/newstats.php?mod_id=1186') {
      const html = Buffer.from(`
        <tr><td><a href='http://forums.alliedmods.net/showthread.php?p=2684862'>[L4D &amp; L4D2] Left 4 DHooks Direct (1.13) [05-May-2020]</td><td><a href='newstats.php?mod_id=1186&addon_id=3169'>1657</a></td></tr>
        <tr><td><a href='http://forums.alliedmods.net/showthread.php?p=2653896'>[L4D &amp; L4D2] Console Spam Patches (1.1)</td><td><a href='newstats.php?mod_id=1186&addon_id=3123'>599</a></td></tr>
      `);
      return { ok: true, status: 200, headers: new Map([['content-type', 'text/html']]), arrayBuffer: async () => html };
    }
    if (url === 'https://github.com/singleauthor?tab=repositories') {
      const repoLinks = [
        'unrelated-a', 'unrelated-b', 'unrelated-c', 'unrelated-d', 'unrelated-e',
        'unrelated-f', 'unrelated-g', 'unrelated-h', 'unrelated-i', 'L4D2-Author-Single',
      ].map((r) => `<a href="/singleauthor/${r}" itemprop="name codeRepository">${r}</a>`).join('\n');
      return { ok: true, status: 200, headers: new Map([['content-type', 'text/html']]), arrayBuffer: async () => Buffer.from(repoLinks) };
    }
    if (url === 'https://github.com/singleauthor/L4D2-Author-Single/commits.atom') {
      const xml = Buffer.from('<feed><link rel="alternate" href="https://github.com/singleauthor/L4D2-Author-Single/commits/main"/><entry><id>tag:github.com,2008:Grit::Commit/abcdefabcdefabcdefabcdefabcdefabcdefabcd</id><updated>2026-12-06T12:00:00Z</updated></entry></feed>');
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/atom+xml']]), arrayBuffer: async () => xml };
    }
    if (url === 'https://github.com/singleauthor/L4D2-Author-Single/tree-list/abcdefabcdefabcdefabcdefabcdefabcdefabcd') {
      const body = Buffer.from(JSON.stringify({
        paths: ['addons/sourcemod/scripting/author_single.sp'],
      }));
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), arrayBuffer: async () => body };
    }
    if (url === 'https://raw.githubusercontent.com/singleauthor/L4D2-Author-Single/abcdefabcdefabcdefabcdefabcdefabcdefabcd/addons/sourcemod/scripting/author_single.sp') {
      const sp = Buffer.from('public Plugin myinfo = { name = "Author Single", version = "1.5.0" };\npublic void OnPluginStart() {}\n');
      return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => sp };
    }
        if (url === 'https://github.com/knownauthor/l4d2-pack/commits.atom') {
      const xml = Buffer.from('<feed><link rel="alternate" href="https://github.com/knownauthor/l4d2-pack/commits/master"/><entry><id>tag:github.com,2008:Grit::Commit/11223344556677889900aabbccddeeff11223344</id><updated>2026-12-06T12:00:00Z</updated></entry></feed>');
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/atom+xml']]), arrayBuffer: async () => xml };
    }
    if (url === 'https://github.com/knownauthor/l4d2-pack/tree-list/11223344556677889900aabbccddeeff11223344') {
      const body = Buffer.from(JSON.stringify({
        paths: [
          'catalog_demo/addons/sourcemod/scripting/catalog_demo.sp',
          'catalog_demo/addons/sourcemod/gamedata/catalog_demo.txt',
          'catalog_demo/addons/sourcemod/scripting/include/helper.inc',
        ],
      }));
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), arrayBuffer: async () => body };
    }
    if (url === 'https://raw.githubusercontent.com/knownauthor/l4d2-pack/11223344556677889900aabbccddeeff11223344/catalog_demo/addons/sourcemod/scripting/catalog_demo.sp') {
      const sp = Buffer.from('public Plugin myinfo = { name = "Catalog Demo", version = "2.0.0" };\npublic void OnPluginStart() {}\n');
      return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => sp };
    }
        if (url === 'https://www.sourcemod.net/newstats.php?mod_id=1186&addon_id=3169') {
      const html = Buffer.from(`
        <tr><td><b>Variable</b></td><td><b>Value</b></td><td><b>Servers</b></td></tr>
        <tr><td>left4dhooks_version</td><td>1.174</td><td>449</td></tr>
        <tr><td>left4dhooks_version</td><td>1.175</td><td>106</td></tr>
        <tr><td>left4dhooks_version</td><td>99.9.9</td><td>1</td></tr>
      `);
      return { ok: true, status: 200, headers: new Map([['content-type', 'text/html']]), arrayBuffer: async () => html };
    }
    if (url === 'https://github.com/webtree/pack/tree/master/drop_secondary') {
      const body = Buffer.from(JSON.stringify({
        payload: {
          codeViewTreeRoute: {
            tree: {
              items: [
                { contentType: 'directory', path: 'drop_secondary/scripting' },
                { contentType: 'directory', path: 'drop_secondary/image' },
              ],
            },
          },
        },
      }));
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), arrayBuffer: async () => body };
    }
    if (url === 'https://github.com/webtree/pack/tree/master/drop_secondary/scripting') {
      const body = Buffer.from(JSON.stringify({
        payload: {
          codeViewTreeRoute: {
            tree: {
              items: [
                { contentType: 'file', path: 'drop_secondary/scripting/drop_web.sp' },
              ],
            },
          },
        },
      }));
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), arrayBuffer: async () => body };
    }
    if (url === 'https://github.com/webtree/pack/commits/master/drop_secondary.atom') {
      const xml = Buffer.from('<feed><entry><id>tag:github.com,2008:Grit::Commit/ef37eeeb37c67838d59dc8b76c2dfb7cd53769d3</id><updated>2026-11-07T13:28:08Z</updated></entry></feed>');
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/atom+xml']]), arrayBuffer: async () => xml };
    }
    if (url === 'https://github.com/relonly/plugin/releases/latest') {
      return { ok: false, status: 302, headers: new Map([['location', 'https://github.com/relonly/plugin/releases/tag/v3.4.5']]), arrayBuffer: async () => Buffer.alloc(0) };
    }
    if (url === 'https://raw.githubusercontent.com/webtree/pack/master/drop_secondary/scripting/drop_web.sp') {
      return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => Buffer.from('public void OnPluginStart() {}\n') };
    }
    if (url === 'https://api.github.com/repos/megarepo/pack/contents/drop_secondary?ref=master') {
      const body = Buffer.from(JSON.stringify([
        { type: 'dir', path: 'drop_secondary/gamedata' },
        { type: 'dir', path: 'drop_secondary/scripting' },
        { type: 'dir', path: 'drop_secondary/image' },
        { type: 'file', path: 'drop_secondary/readme.md', download_url: 'https://raw.githubusercontent.com/megarepo/pack/master/drop_secondary/readme.md' },
      ]));
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), arrayBuffer: async () => body };
    }
    if (url === 'https://api.github.com/repos/megarepo/pack/contents/drop_secondary/gamedata?ref=master') {
      const body = Buffer.from(JSON.stringify([
        { type: 'file', path: 'drop_secondary/gamedata/drop_sec.txt', download_url: 'https://raw.githubusercontent.com/megarepo/pack/master/drop_secondary/gamedata/drop_sec.txt' },
      ]));
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), arrayBuffer: async () => body };
    }
    if (url === 'https://api.github.com/repos/megarepo/pack/contents/drop_secondary/scripting?ref=master') {
      const body = Buffer.from(JSON.stringify([
        { type: 'file', path: 'drop_secondary/scripting/drop_sec.sp', download_url: 'https://raw.githubusercontent.com/megarepo/pack/master/drop_secondary/scripting/drop_sec.sp' },
      ]));
      return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), arrayBuffer: async () => body };
    }
    if (url === 'https://raw.githubusercontent.com/megarepo/pack/master/drop_secondary/gamedata/drop_sec.txt') {
      return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => Buffer.from('"Games"\n{\n}\n') };
    }
    if (url === 'https://raw.githubusercontent.com/megarepo/pack/master/drop_secondary/scripting/drop_sec.sp') {
      return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => Buffer.from('public void OnPluginStart() { LoadGameConfigFile("drop_sec"); }\n') };
    }
    return { ok: false, status: 404, headers: new Map(), arrayBuffer: async () => Buffer.alloc(0) };
  };

  // Mock spcomp (callback-style execFileImpl): succeeds unless source contains "FORCE_FAIL"
  const mockExecFile = (_bin, args, _opts, cb) => {
    const srcAbs = args[0];
    const outArg = args.find((a) => a.startsWith('-o'));
    const outAbs = outArg.slice(2);
    fs.readFile(srcAbs, 'utf8').then(async (srcText) => {
      if (srcText.includes('FORCE_FAIL')) {
        const err = new Error('compile failed');
        err.stdout = 'error 017: undefined symbol "BROKEN"';
        err.stderr = '';
        cb(err, err.stdout, err.stderr);
        return;
      }
      await fs.writeFile(outAbs, `COMPILED:${path.basename(srcAbs)}`);
      cb(null, 'Compilation succeeded.', '');
    }).catch((err) => cb(err, '', ''));
  };

  const panelRoot = path.join(tmp, 'panel');
  const stagingDir = path.join(tmp, 'staging');
  await fs.mkdir(panelRoot, { recursive: true });
  await fs.mkdir(stagingDir, { recursive: true });
  const config = loadConfig({
    panelRoot,
    skipEnv: true,
    quiet: true,
    overrides: {
      host: '127.0.0.1',
      port: 0,
      server: {
        root: gameDir,
        gameDir,
        spcomp,
        rcon: {
          host: '127.0.0.1',
          port: 1,
          password: 'test-rcon-password',
          autoReadFromServerCfg: false,
          timeoutMs: 1000,
        },
      },
      dataDir,
      stagingDir,
    },
  });
  const ctx = await buildContext(config, {
    pluginInstallerFetch: mockFetch,
    execFileImpl: mockExecFile,
    rcon: {
      async exec(cmd) {
        rconCommands.push(cmd);
        return 'OK';
      },
    },
  });

  await ctx.users.setPassword('owner1', 'OwnerPass123!');
  await ctx.users.createOperator({ username: 'op1', createdBy: 'owner1' });
  await ctx.users.setPassword('op1', 'OperatorPass123!');

  const server = http.createServer(ctx.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // Login as operator -> must be 403
    const opJar = {};
    cookieJar(await request(port, { path: '/api/setup-status' }), opJar);
    const opLoginRes = await request(port, {
      method: 'POST',
      path: '/api/login',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(opJar), 'x-csrf-token': opJar.l4d2_csrf },
      body: JSON.stringify({ username: 'op1', password: 'OperatorPass123!' }),
    });
    cookieJar(opLoginRes, opJar);
    const opCsrf = opLoginRes.json.csrfToken;
    const opDenied = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-url',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(opJar), 'x-csrf-token': opCsrf },
      body: JSON.stringify({ url: 'https://github.com/author/repo/tree/main/plugins/shared_lib' }),
    });
    assert.equal(opDenied.status, 403);
    assert.equal(opDenied.json.code, 'FORBIDDEN');

    // Login as owner
    const jar = {};
    cookieJar(await request(port, { path: '/api/setup-status' }), jar);
    const ownerLoginRes = await request(port, {
      method: 'POST',
      path: '/api/login',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': jar.l4d2_csrf },
      body: JSON.stringify({ username: 'owner1', password: 'OwnerPass123!' }),
    });
    cookieJar(ownerLoginRes, jar);
    const ownerCsrf = ownerLoginRes.json.csrfToken;
    const authHeaders = () => ({ 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': ownerCsrf });

    // 1. Missing dependency blocks deploy
    const missRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-url',
      headers: authHeaders(),
      body: JSON.stringify({ url: 'https://github.com/author/missing/tree/main' }),
    });
    assert.equal(missRes.status, 200, missRes.raw);
    assert.equal(missRes.json.canDeploy, false);
    assert.equal(missRes.json.dependencies.missingInc.length, 1);
    assert.equal(missRes.json.dependencies.missingInc[0].name, 'totally_missing_lib');

    // 2. Stage GitHub subfolder with .sp + .inc + gamedata + data + protected cfg + ignored .smx
    const stageRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-url',
      headers: authHeaders(),
      body: JSON.stringify({ url: 'https://github.com/author/repo/tree/main/plugins/shared_lib' }),
    });
    assert.equal(stageRes.status, 200);
    const sess = stageRes.json;
    assert.equal(sess.canDeploy, true);

    const smxItem = sess.items.find((i) => i.baseName === 'shared_lib.smx');
    assert.equal(smxItem.status, 'ignored');
    assert.equal(smxItem.selected, false);

    const cfgItem = sess.items.find((i) => i.baseName === 'shared_lib.cfg');
    assert.equal(cfgItem.status, 'overwrite');
    assert.equal(cfgItem.selected, false, 'existing user cfg must not be selected by default');
    assert.equal(cfgItem.hasDiff, true);

    // Check diff endpoint
    const diffRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/diff',
      headers: authHeaders(),
      body: JSON.stringify({ sessionId: sess.sessionId, itemId: cfgItem.id }),
    });
    assert.equal(diffRes.status, 200);
    assert.equal(diffRes.json.diff.changed, true);

    // Check .inc impact scan found dep_ok.smx and dep_fail.smx
    const affectedNames = sess.incImpact.affectedPlugins.map((p) => p.pluginRel).sort();
    assert.deepEqual(affectedNames, ['dep_fail.smx', 'dep_ok.smx']);

    // Apply deployment
    const applyRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/apply',
      headers: authHeaders(),
      body: JSON.stringify({ sessionId: sess.sessionId }),
    });
    assert.equal(applyRes.status, 200);
    assert.deepEqual(applyRes.json.deployedPlugins, ['shared_lib.smx']);
    assert.ok(applyRes.json.gamedataUpdated.includes('addons/sourcemod/gamedata/shared_sigs.txt'));
    assert.ok(applyRes.json.backupsCreated.length >= 2);

    // Verify compiled .smx (NOT UNTRUSTED_SMX) was deployed and user cfg was preserved!
    assert.equal(await fs.readFile(path.join(gameDir, 'addons', 'sourcemod', 'plugins', 'shared_lib.smx'), 'utf8'), 'COMPILED:shared_lib.sp');
    assert.equal(await fs.readFile(path.join(gameDir, 'cfg', 'sourcemod', 'shared_lib.cfg'), 'utf8'), 'sm_shared_val "99"\n');
    assert.ok(rconCommands.some((c) => c.includes('reload') && c.includes('shared_lib')));

    // Verify data/shared_extra.txt was auto-linked to shared_lib.smx extra files
    const linked = await ctx.pluginFiles.list('shared_lib.smx');
    assert.ok(linked.some((l) => l.gameRel === 'addons/sourcemod/data/shared_extra.txt'));

    // 3. Batch recompile affected plugins: dep_ok succeeds, dep_fail fails and keeps original .smx!
    const recompRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/recompile-batch',
      headers: authHeaders(),
      body: JSON.stringify({ plugins: ['dep_ok.smx', 'dep_fail.smx'] }),
    });
    assert.equal(recompRes.status, 200);
    const byPlug = new Map(recompRes.json.results.map((r) => [r.plugin, r]));
    assert.equal(byPlug.get('dep_ok.smx').ok, true);
    assert.equal(byPlug.get('dep_fail.smx').ok, false);
    assert.equal(await fs.readFile(path.join(gameDir, 'addons', 'sourcemod', 'plugins', 'dep_ok.smx'), 'utf8'), 'COMPILED:dep_ok.sp');
    assert.equal(await fs.readFile(path.join(gameDir, 'addons', 'sourcemod', 'plugins', 'dep_fail.smx'), 'utf8'), 'SMX_DEP_FAIL_ORIG');

    // 4. Manual upload staging
    const uploadRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-upload',
      headers: authHeaders(),
      body: JSON.stringify({
        files: [{
          name: 'uploaded_demo.sp',
          base64: Buffer.from('public void OnPluginStart() {}\n').toString('base64'),
        }],
      }),
    });
    assert.equal(uploadRes.status, 200);
    assert.equal(uploadRes.json.canDeploy, true);
    assert.equal(uploadRes.json.compileResults[0].smxName, 'uploaded_demo.smx');

    // 5. Phase 2: source registry & one-click update check
    const srcListRes = await request(port, {
      path: '/api/plugins/sources',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(srcListRes.status, 200);
    assert.ok(srcListRes.json.sources['shared_lib.smx']);
    assert.equal(srcListRes.json.sources['shared_lib.smx'].installedFingerprint, `sha:${remoteSha}`);

    // Operator gets 403 on all update/source/source-repo endpoints (owner-only)
    const opSrcRead = await request(port, {
      path: '/api/plugins/sources',
      headers: { cookie: cookieHeader(opJar) },
    });
    assert.equal(opSrcRead.status, 403);
    const opReposRead = await request(port, {
      path: '/api/plugins/source-repos',
      headers: { cookie: cookieHeader(opJar) },
    });
    assert.equal(opReposRead.status, 403);
    const opRepoAdd = await request(port, {
      method: 'POST',
      path: '/api/plugins/source-repos',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(opJar), 'x-csrf-token': opCsrf },
      body: JSON.stringify({ url: 'https://github.com/knownauthor/l4d2-pack' }),
    });
    assert.equal(opRepoAdd.status, 403);
    const opCheckDenied = await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/check',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(opJar), 'x-csrf-token': opCsrf },
      body: JSON.stringify({}),
    });
    assert.equal(opCheckDenied.status, 403);

    // Manual link with http:// AlliedModders URL auto-upgrades to https://
    const linkRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/link',
      headers: authHeaders(),
      body: JSON.stringify({ plugin: 'dep_ok.smx', url: 'http://forums.alliedmods.net/showthread.php?t=109797' }),
    });
    assert.equal(linkRes.status, 200);
    assert.equal(linkRes.json.entry.url, 'https://forums.alliedmods.net/showthread.php?t=109797');

    // Check updates when remote SHA unchanged -> shared_lib.smx is up_to_date
    const chk1 = await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/check',
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    assert.equal(chk1.status, 200);
    assert.equal(chk1.json.checked, 2);
    assert.equal(chk1.json.sources['shared_lib.smx'].lastCheck.status, 'up_to_date');

    // Advance remote SHA -> shared_lib.smx reports update_available
    remoteSha = 'bbbb999988887777666655554444333322221111';
    const chk2 = await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/check',
      headers: authHeaders(),
      body: JSON.stringify({ plugins: ['shared_lib.smx'] }),
    });
    assert.equal(chk2.status, 200);
    assert.equal(chk2.json.updatesAvailable, 1);
    assert.equal(chk2.json.sources['shared_lib.smx'].lastCheck.status, 'update_available');

    // Unlink dep_ok.smx
    const unlinkRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/unlink',
      headers: authHeaders(),
      body: JSON.stringify({ plugin: 'dep_ok.smx' }),
    });
    assert.equal(unlinkRes.status, 200);
    assert.equal(unlinkRes.json.removed, true);

    // 6. GitHub mega-repo subfolder uses Contents API directly (without downloading whole repo zip)
    const megaRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-url',
      headers: authHeaders(),
      body: JSON.stringify({ url: 'https://github.com/megarepo/pack/tree/master/drop_secondary' }),
    });
    assert.equal(megaRes.status, 200, megaRes.raw);
    assert.equal(megaRes.json.canDeploy, true);
    assert.ok(megaRes.json.items.some((i) => i.targetRel === 'addons/sourcemod/gamedata/drop_sec.txt'));
    assert.ok(megaRes.json.items.some((i) => i.targetRel === 'addons/sourcemod/scripting/drop_sec.sp'));

    // 7. GitHub web tree JSON works even when api.github.com is rate-limited / 404
    const webTreeRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-url',
      headers: authHeaders(),
      body: JSON.stringify({ url: 'https://github.com/webtree/pack/tree/master/drop_secondary' }),
    });
    assert.equal(webTreeRes.status, 200, webTreeRes.raw);
    assert.equal(webTreeRes.json.canDeploy, true);
    assert.ok(webTreeRes.json.items.some((i) => i.targetRel === 'addons/sourcemod/scripting/drop_web.sp'));

    // 8. Zero-quota update checks via Atom feed & releases/latest redirect (without api.github.com)
    await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/link',
      headers: authHeaders(),
      body: JSON.stringify({ plugin: 'dep_ok.smx', url: 'https://github.com/webtree/pack/tree/master/drop_secondary' }),
    });
    await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/link',
      headers: authHeaders(),
      body: JSON.stringify({ plugin: 'dep_fail.smx', url: 'https://github.com/relonly/plugin/releases' }),
    });
    const zeroQuotaChk = await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/check',
      headers: authHeaders(),
      body: JSON.stringify({ plugins: ['dep_ok.smx', 'dep_fail.smx'] }),
    });
    assert.equal(zeroQuotaChk.status, 200);
    assert.equal(zeroQuotaChk.json.errors, 0);
    assert.equal(zeroQuotaChk.json.sources['dep_ok.smx'].lastCheck.remoteFingerprint, 'sha:ef37eeeb37c67838d59dc8b76c2dfb7cd53769d3');
    assert.equal(zeroQuotaChk.json.sources['dep_fail.smx'].lastCheck.remoteFingerprint, 'tag:v3.4.5');

    // 9. AlliedModders Cloudflare 403 returns CLOUDFLARE_BLOCKED with details.sourceUrl
    const cfRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-url',
      headers: authHeaders(),
      body: JSON.stringify({ url: 'https://forums.alliedmods.net/showthread.php?t=315602' }),
    });
    assert.equal(cfRes.status, 502);
    assert.equal(cfRes.json.code, 'CLOUDFLARE_BLOCKED');
    assert.equal(cfRes.json.details.sourceUrl, 'https://forums.alliedmods.net/showthread.php?t=315602');

    // 10. Guided upload preserves AlliedModders sourceUrl and records installedVersion
    const dhooksSp = [
      'public Plugin myinfo = {',
      '  name = "[L4D & L4D2] Left 4 DHooks Direct",',
      '  version = "1.174",',
      '  url = "https://forums.alliedmods.net/showthread.php?t=315602"',
      '};',
      'public void OnPluginStart() {}',
    ].join('\n');
    const guidedStage = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-upload',
      headers: authHeaders(),
      body: JSON.stringify({
        sourceUrl: 'https://forums.alliedmods.net/showthread.php?t=315602',
        files: [{ name: 'left4dhooks.sp', base64: Buffer.from(dhooksSp).toString('base64') }],
      }),
    });
    assert.equal(guidedStage.status, 200, guidedStage.raw);
    assert.equal(guidedStage.json.sourceMeta.kind, 'alliedmodders');
    assert.equal(guidedStage.json.sourceMeta.url, 'https://forums.alliedmods.net/showthread.php?t=315602');

    // 10b. Append companion gamedata file into the same staged session before apply
    const addMoreRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/add-files',
      headers: authHeaders(),
      body: JSON.stringify({
        sessionId: guidedStage.json.sessionId,
        files: [{
          name: 'left4dhooks.l4d2.txt',
          base64: Buffer.from('"Games"\n{\n\t"left4dead2"\n\t{\n\t}\n}\n').toString('base64'),
        }],
      }),
    });
    assert.equal(addMoreRes.status, 200, addMoreRes.raw);
    assert.equal(addMoreRes.json.canDeploy, true);
    assert.ok(addMoreRes.json.items.some((i) => i.targetRel === 'addons/sourcemod/scripting/left4dhooks.sp'));
    assert.ok(addMoreRes.json.items.some((i) => i.targetRel === 'addons/sourcemod/gamedata/left4dhooks.l4d2.txt'));

    const guidedApply = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/apply',
      headers: authHeaders(),
      body: JSON.stringify({ sessionId: guidedStage.json.sessionId }),
    });
    assert.equal(guidedApply.status, 200, guidedApply.raw);

    // Guided upload deploy should immediately populate lastCheck.checkedAt & up_to_date
    const afterGuidedSrc = await request(port, {
      path: '/api/plugins/sources',
      headers: authHeaders(),
    });
    assert.equal(afterGuidedSrc.status, 200);
    assert.ok(afterGuidedSrc.json.sources['left4dhooks.smx'].lastCheck);
    assert.equal(afterGuidedSrc.json.sources['left4dhooks.smx'].lastCheck.status, 'up_to_date');
    assert.ok(afterGuidedSrc.json.sources['left4dhooks.smx'].lastCheck.checkedAt > 0);

    // Locally modified .sp hash detection: CRLF-only change is NOT locallyModified, real edit IS locallyModified
    const liveDhooksPath = path.join(gameDir, 'addons', 'sourcemod', 'scripting', 'left4dhooks.sp');
    await fs.writeFile(liveDhooksPath, dhooksSp.replace(/\n/g, '\r\n'));
    const nextDhooksSp = dhooksSp.replace('1.174', '1.175');
    const crlfStage = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-upload',
      headers: authHeaders(),
      body: JSON.stringify({ files: [{ name: 'left4dhooks.sp', base64: Buffer.from(nextDhooksSp).toString('base64') }] }),
    });
    assert.equal(crlfStage.status, 200);
    assert.deepEqual(crlfStage.json.locallyModifiedFiles, []);

    await fs.writeFile(liveDhooksPath, `${dhooksSp}\n// [CUSTOM] local tweak\n`);
    const modStage = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-upload',
      headers: authHeaders(),
      body: JSON.stringify({ files: [{ name: 'left4dhooks.sp', base64: Buffer.from(nextDhooksSp).toString('base64') }] }),
    });
    assert.equal(modStage.status, 200);
    assert.deepEqual(modStage.json.locallyModifiedFiles, ['addons/sourcemod/scripting/left4dhooks.sp']);
    assert.equal(modStage.json.items.find((i) => i.baseName === 'left4dhooks.sp').locallyModified, true);

    // 11. Update check falls back to sourcemod.net/newstats.php by plugin name and detects 1.175 > 1.174
    const nsChk = await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/check',
      headers: authHeaders(),
      body: JSON.stringify({ plugins: ['left4dhooks.smx'] }),
    });
    assert.equal(nsChk.status, 200, nsChk.raw);
    assert.equal(nsChk.json.errors, 0);
    assert.equal(nsChk.json.updatesAvailable, 1);
    assert.equal(nsChk.json.sources['left4dhooks.smx'].lastCheck.status, 'update_available');
    assert.equal(nsChk.json.sources['left4dhooks.smx'].lastCheck.remoteFingerprint, 'newstats:3169:1.175');

    // 12. Source Repo Catalog: add repo, match unlinked plugin by .sp stem, detect 2.0.0 > 1.0.0, toggle & delete
    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'plugins', 'catalog_demo.smx'), Buffer.from('FAKE_SMX'));
    await fs.writeFile(
      path.join(gameDir, 'addons', 'sourcemod', 'scripting', 'catalog_demo.sp'),
      'public Plugin myinfo = { name = "Catalog Demo", version = "1.0.0" };\npublic void OnPluginStart() {}\n',
    );
    const addRepoRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/source-repos',
      headers: authHeaders(),
      body: JSON.stringify({ url: 'https://github.com/knownauthor/l4d2-pack', note: 'Known Author Pack' }),
    });
    assert.equal(addRepoRes.status, 200, addRepoRes.raw);
    const repoId = addRepoRes.json.repo.id;

    const catChk = await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/check',
      headers: authHeaders(),
      body: JSON.stringify({ plugins: ['catalog_demo.smx'] }),
    });
    assert.equal(catChk.status, 200, catChk.raw);
    assert.equal(catChk.json.errors, 0);
    assert.equal(catChk.json.updatesAvailable, 1);
    const cm = catChk.json.catalogMatches['catalog_demo.smx'];
    assert.ok(cm);
    assert.equal(cm.status, 'update_available');
    assert.equal(cm.remoteVersion, '2.0.0');
    assert.equal(cm.installUrl, 'https://github.com/knownauthor/l4d2-pack/tree/master/catalog_demo');

    // 12b. Acknowledge current version (2.0.0) without overwriting local 1.0.0 -> future check shows up_to_date
    const ackStage = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/stage-upload',
      headers: authHeaders(),
      body: JSON.stringify({
        files: [{
          name: 'catalog_demo.sp',
          base64: Buffer.from('public Plugin myinfo = { name = "Catalog Demo", version = "2.0.0" };\npublic void OnPluginStart() {}\n').toString('base64'),
        }],
      }),
    });
    assert.equal(ackStage.status, 200);
    const ackRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/install/acknowledge',
      headers: authHeaders(),
      body: JSON.stringify({ sessionId: ackStage.json.sessionId }),
    });
    assert.equal(ackRes.status, 200, ackRes.raw);
    assert.deepEqual(ackRes.json.acknowledgedPlugins, ['catalog_demo.smx']);
    // Local .sp on disk must remain untouched (still 1.0.0)
    const stillLocal = await fs.readFile(path.join(gameDir, 'addons', 'sourcemod', 'scripting', 'catalog_demo.sp'), 'utf8');
    assert.ok(stillLocal.includes('1.0.0'));
    // Re-checking updates should now report up_to_date instead of update_available
    const catChkAfterAck = await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/check',
      headers: authHeaders(),
      body: JSON.stringify({ plugins: ['catalog_demo.smx'] }),
    });
    assert.equal(catChkAfterAck.status, 200);
    assert.equal(catChkAfterAck.json.updatesAvailable, 0);
    assert.equal(catChkAfterAck.json.catalogMatches['catalog_demo.smx'].status, 'up_to_date');

    const patchRepo = await request(port, {
      method: 'PATCH',
      path: `/api/plugins/source-repos/${encodeURIComponent(repoId)}`,
      headers: authHeaders(),
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(patchRepo.status, 200);
    assert.equal(patchRepo.json.repo.enabled, false);

    const delRepo = await request(port, {
      method: 'DELETE',
      path: `/api/plugins/source-repos/${encodeURIComponent(repoId)}`,
      headers: authHeaders(),
    });
    assert.equal(delRepo.status, 200);
    assert.equal(delRepo.json.removed, true);

    // 13. Author Profile Source Repo: add https://github.com/singleauthor, match candidate repo & detect 1.5.0 > 1.0.0
    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'plugins', 'author_single.smx'), Buffer.from('FAKE_SMX'));
    await fs.writeFile(
      path.join(gameDir, 'addons', 'sourcemod', 'scripting', 'author_single.sp'),
      'public Plugin myinfo = { name = "Author Single", version = "1.0.0" };\npublic void OnPluginStart() {}\n',
    );
    const addAuthorRes = await request(port, {
      method: 'POST',
      path: '/api/plugins/source-repos',
      headers: authHeaders(),
      body: JSON.stringify({ url: 'https://github.com/singleauthor', note: 'Single-Repo Author' }),
    });
    assert.equal(addAuthorRes.status, 200, addAuthorRes.raw);
    assert.equal(addAuthorRes.json.repo.kind, 'github_author');
    assert.equal(addAuthorRes.json.repo.id, 'author:singleauthor');

    const authorChk = await request(port, {
      method: 'POST',
      path: '/api/plugins/sources/check',
      headers: authHeaders(),
      body: JSON.stringify({ plugins: ['author_single.smx'] }),
    });
    assert.equal(authorChk.status, 200, authorChk.raw);
    assert.equal(authorChk.json.errors, 0);
    assert.equal(authorChk.json.updatesAvailable, 1);
    const am = authorChk.json.catalogMatches['author_single.smx'];
    assert.ok(am);
    assert.equal(am.status, 'update_available');
    assert.equal(am.remoteVersion, '1.5.0');
    assert.equal(am.installUrl, 'https://github.com/singleauthor/L4D2-Author-Single/tree/main');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('newstats index/version parsing, name matching, and version comparison', () => {
  assert.equal(normalizePluginMatchName('[L4D & L4D2] Left 4 DHooks Direct (1.13) [05-May-2020]'), 'left 4 dhooks direct');
  assert.equal(compareVersions('1.175', '1.174'), 1);
  assert.equal(compareVersions('1.174', '1.174'), 0);
  assert.equal(compareVersions('1.9', '1.10'), -1);
  assert.equal(compareVersions('2.1b', '2.1a'), 1);

  const indexHtml = `
    <tr><td><a href='http://forums.alliedmods.net/showthread.php?p=2684862'>[L4D &amp; L4D2] Left 4 DHooks Direct (1.13) [05-May-2020]</td><td><a href='newstats.php?mod_id=1186&addon_id=3169'>1657</a></td></tr>
    <tr><td><a href='http://forums.alliedmods.net/showthread.php?p=2653896'>[L4D &amp; L4D2] Console Spam Patches (1.1)</td><td><a href='newstats.php?mod_id=1186&addon_id=3123'>599</a></td></tr>
  `;
  const entries = parseNewstatsIndexHtml(indexHtml);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].addonId, '3169');
  assert.equal(entries[0].postId, '2684862');

  const byPost = matchNewstatsAddon(entries, { postId: '2684862', pluginRel: 'something.smx' });
  assert.equal(byPost && byPost.addonId, '3169');

  const byName = matchNewstatsAddon(entries, { myinfoName: '[L4D & L4D2] Console Spam Patches', pluginRel: 'l4d_console_spam.smx' });
  assert.equal(byName && byName.addonId, '3123');

  const noMatch = matchNewstatsAddon(entries, { myinfoName: 'Completely Unrelated Custom Plugin', pluginRel: 'custom_xyz.smx' });
  assert.equal(noMatch, null);

  const verHtml = `
    <tr><td><b>Variable</b></td><td><b>Value</b></td><td><b>Servers</b></td></tr>
    <tr><td>left4dhooks_version</td><td>1.174</td><td>449</td></tr>
    <tr><td>left4dhooks_version</td><td>1.175</td><td>106</td></tr>
    <tr><td>left4dhooks_version</td><td>99.0</td><td>1</td></tr>
    <tr><td>left4dhooks_version</td><td>custom</td><td>5</td></tr>
  `;
  const parsedVer = parseNewstatsAddonVersionsHtml(verHtml);
  assert.equal(parsedVer.latestVersion, '1.175');
  assert.equal(parsedVer.cvarName, 'left4dhooks_version');
});

test('inferPluginInstallUrl extracts plugin subfolder or blob URL cleanly', () => {
  assert.equal(
    inferPluginInstallUrl('fbef0102', 'L4D1_2-Plugins', 'master', 'drop_secondary/addons/sourcemod/scripting/drop_secondary.sp'),
    'https://github.com/fbef0102/L4D1_2-Plugins/tree/master/drop_secondary',
  );
  assert.equal(
    inferPluginInstallUrl('author', 'repo', 'main', 'my_plugin/scripting/my_plugin.sp'),
    'https://github.com/author/repo/tree/main/my_plugin',
  );
  assert.equal(
    inferPluginInstallUrl('author', 'repo', 'main', 'standalone.sp'),
    'https://github.com/author/repo/blob/main/standalone.sp',
  );
});

test('formatDiff normalizes CRLF/LF and BOM, and handles large files via prefix/suffix trimming', () => {
  const { formatDiff } = require('../src/diffutil');

  // Same content with CRLF + BOM vs LF should show no diff (lineEndingOnly)
  const same = formatDiff('\uFEFFline1\r\nline2\r\nline3\r\n', 'line1\nline2\nline3\n');
  assert.equal(same.changed, false);
  assert.equal(same.lineEndingOnly, true);

  // Single changed line between CRLF local and LF remote should show only that line, not whole file
  const oneChange = formatDiff(
    'a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\n',
    'a\nb\nc\nD_NEW\ne\nf\ng\nh\n',
  );
  assert.equal(oneChange.changed, true);
  assert.equal(oneChange.tooLarge, false);
  const dels = oneChange.lines.filter((l) => l.type === 'del');
  const adds = oneChange.lines.filter((l) => l.type === 'add');
  assert.deepEqual(dels.map((l) => l.text), ['d']);
  assert.deepEqual(adds.map((l) => l.text), ['D_NEW']);

  // Large 3000-line file with 1 changed line should NOT hit tooLarge
  const baseLines = Array.from({ length: 3000 }, (_, i) => `line_${i}`);
  const modLines = baseLines.slice();
  modLines[1500] = 'line_1500_UPDATED';
  const bigDiff = formatDiff(baseLines.join('\r\n'), modLines.join('\n'));
  assert.equal(bigDiff.tooLarge, false);
  assert.equal(bigDiff.changed, true);
  assert.equal(bigDiff.lines.filter((l) => l.type === 'add').length, 1);
  assert.equal(bigDiff.lines.filter((l) => l.type === 'del').length, 1);
});

test('parseSourceRepoUrl, parseGitHubAuthorReposHtml, and matchAuthorRepoNamesForPlugin', () => {
  const a1 = parseSourceRepoUrl('https://github.com/dragokas');
  assert.equal(a1.kind, 'github_author');
  assert.equal(a1.owner, 'dragokas');

  const a2 = parseSourceRepoUrl('https://github.com/dragokas?tab=repositories');
  assert.equal(a2.kind, 'github_author');
  assert.equal(a2.owner, 'dragokas');

  assert.throws(() => parseSourceRepoUrl('https://github.com/explore'));

  const html = `
    <a href="/dragokas/L4D-Tank-Props" itemprop="name codeRepository">L4D-Tank-Props</a>
    <a href="/dragokas/l4d_vote_manager" itemprop="name codeRepository">l4d_vote_manager</a>
    <a class="next_page" rel="next" href="/dragokas?after=Y3Vyc29y&amp;tab=repositories">Next</a>
  `;
  const parsed = parseGitHubAuthorReposHtml(html, 'dragokas');
  assert.deepEqual(parsed.repos, ['L4D-Tank-Props', 'l4d_vote_manager']);
  assert.equal(parsed.nextUrl, 'https://github.com/dragokas?after=Y3Vyc29y&tab=repositories');

  const matched = matchAuthorRepoNamesForPlugin(
    ['other-tool', 'L4D-Tank-Props', 'l4d_vote_manager'],
    { pluginRel: 'l4d2_tank_props.smx', myinfoName: '[L4D & L4D2] Tank Props' },
  );
  assert.deepEqual(matched, ['L4D-Tank-Props']);
});

test('formatDiff supports myers, patience, and lcs algorithms including large head+tail edits', () => {
  const { formatDiff } = require('../src/diffutil');

  // 4000-line file with edits at BOTH line 5 and line 3995 (spans ~3990 middle lines: exceeds LCS 2.5M limit!)
  const aLines = Array.from({ length: 4000 }, (_, i) => `stock void Func_${i}() { return ${i}; }`);
  const bLines = aLines.slice();
  bLines[5] = 'stock void Func_5() { return 555; }';
  bLines[3995] = 'stock void Func_3995() { return 9999; }';
  const aText = aLines.join('\r\n');
  const bText = bLines.join('\n');

  // LCS hits tooLarge because 3990 * 3990 > 2,500,000
  const lcsRes = formatDiff(aText, bText, { algorithm: 'lcs' });
  assert.equal(lcsRes.tooLarge, true);
  assert.equal(lcsRes.algorithm, 'lcs');

  // Myers handles it cleanly & fast
  const myersRes = formatDiff(aText, bText, { algorithm: 'myers' });
  assert.equal(myersRes.tooLarge, false);
  assert.equal(myersRes.changed, true);
  assert.equal(myersRes.algorithm, 'myers');
  assert.equal(myersRes.lines.filter((l) => l.type === 'del').length, 2);
  assert.equal(myersRes.lines.filter((l) => l.type === 'add').length, 2);

  // Patience handles it cleanly & fast
  const patRes = formatDiff(aText, bText, { algorithm: 'patience' });
  assert.equal(patRes.tooLarge, false);
  assert.equal(patRes.changed, true);
  assert.equal(patRes.algorithm, 'patience');
  assert.equal(patRes.lines.filter((l) => l.type === 'del').length, 2);
  assert.equal(patRes.lines.filter((l) => l.type === 'add').length, 2);
});

test('parseSpIncludes distinguishes #undef REQUIRE_PLUGIN and #tryinclude as optional dependencies', () => {
  const sp = [
    '#include <sourcemod>',
    '#undef REQUIRE_PLUGIN',
    '#include <mapchooser>',
    '#include <updater>',
    '#define REQUIRE_PLUGIN',
    '#include <left4dhooks>',
    '#tryinclude <optional_ext>',
  ].join('\n');
  const parsed = parseSpIncludes(sp);
  assert.deepEqual(parsed.required.map((e) => e.name), ['sourcemod', 'left4dhooks']);
  assert.deepEqual(parsed.optional.map((e) => e.name), ['mapchooser', 'updater', 'optional_ext']);
  const mapEntry = parsed.optional.find((e) => e.name === 'mapchooser');
  assert.equal(mapEntry.runtimeRequired, false);
  assert.equal(mapEntry.incRequired, true);
  assert.equal(mapEntry.optionalReason, 'undef_require_plugin');
  const tryEntry = parsed.optional.find((e) => e.name === 'optional_ext');
  assert.equal(tryEntry.runtimeRequired, false);
  assert.equal(tryEntry.incRequired, false);
  assert.equal(tryEntry.optionalReason, 'tryinclude');
});

test('isCollectionRepoName and leading-hyphen L4D2 repo matching handle LuxLuma-style repos', () => {
  assert.equal(isCollectionRepoName('Left-4-fix'), true);
  assert.equal(isCollectionRepoName('L4D-small-plugins'), true);
  assert.equal(isCollectionRepoName('L4D2-Plugins'), true);
  assert.equal(isCollectionRepoName('spin-prompts'), false);

  const matched = matchAuthorRepoNamesForPlugin(
    ['spin-prompts', '-L4D2-Survivor_Legs', '-L4D2-M60_GrenadeLauncher_patches'],
    { pluginRel: 'l4d2_survivor_legs.smx', myinfoName: '[L4D2] Survivor Legs' },
  );
  assert.deepEqual(matched, ['-L4D2-Survivor_Legs']);
});
