'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');

function request(port, { method = 'GET', path: urlPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers,
      rejectUnauthorized: false,
      servername: 'localhost',
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, json, raw });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function cookieJar(res, jar) {
  const raw = res.headers['set-cookie'] || [];
  for (const line of (Array.isArray(raw) ? raw : [raw])) {
    const pair = line.split(';')[0];
    const idx = pair.indexOf('=');
    jar[pair.slice(0, idx)] = decodeURIComponent(pair.slice(idx + 1));
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
}

async function createPanel(extras = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-transhttp-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  const cfgSm = path.join(game, 'cfg', 'sourcemod');
  const plugins = path.join(game, 'addons', 'sourcemod', 'plugins');
  const disabled = path.join(plugins, 'disabled');
  const scripting = path.join(game, 'addons', 'sourcemod', 'scripting');
  const configs = path.join(game, 'addons', 'sourcemod', 'configs');
  const translations = path.join(game, 'addons', 'sourcemod', 'translations');
  const staging = path.join(panel, 'staging');
  await fs.mkdir(cfgSm, { recursive: true });
  await fs.mkdir(disabled, { recursive: true });
  await fs.mkdir(scripting, { recursive: true });
  await fs.mkdir(configs, { recursive: true });
  await fs.mkdir(translations, { recursive: true });
  await fs.mkdir(staging, { recursive: true });
  await fs.writeFile(path.join(game, 'cfg', 'server.cfg'), 'hostname "test"\n');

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
        rcon: {
          host: '127.0.0.1',
          port: 1,
          password: 'test-rcon-password',
          autoReadFromServerCfg: false,
          timeoutMs: 1000,
        },
      },
      dataDir: path.join(panel, 'data'),
      stagingDir: staging,
    },
  });
  const ctx = await buildContext(config, {
    publicDir: path.join(__dirname, '..', 'public'),
    ...extras,
  });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const { server } = await listen(ctx);
  const port = server.address().port;

  async function loginAs(username, password) {
    const jar = {};
    const setup = await request(port, { path: '/api/setup-status' });
    cookieJar(setup, jar);
    const login = await request(port, {
      method: 'POST',
      path: '/api/login',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': jar.l4d2_csrf,
      },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(login.status, 200);
    cookieJar(login, jar);
    return {
      getHeaders: () => ({ cookie: cookieHeader(jar) }),
      postHeaders: () => ({
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': login.json.csrfToken,
      }),
    };
  }

  function loginAdmin() {
    return loginAs('admin', 'correcthorsebattery');
  }

  return {
    root,
    game,
    plugins,
    scripting,
    configs,
    translations,
    ctx,
    port,
    loginAdmin,
    loginAs,
    async close() {
      ctx.publicStatus.stop();
      ctx.tls.stop();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test('HTTP plugin translations: list, file, operator/owner permissions, save+backup+audit, 409, unchanged, fallback, security, and reload', async () => {
  const rconCommands = [];
  let rconDown = false;
  const mockRcon = {
    async exec(cmd) {
      rconCommands.push(cmd);
      if (rconDown) {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'RCON';
        throw err;
      }
      return '[SM] Translations reloaded.';
    },
  };

  const env = await createPanel({ rcon: mockRcon });
  try {
    // Setup languages.cfg (with duplicate ko)
    await fs.writeFile(
      path.join(env.configs, 'languages.cfg'),
      '"Languages"\n{\n\t"en"\t"English"\n\t"zho"\t"TChinese"\n\t"chi"\t"SChinese"\n\t"jp"\t"Japanese"\n\t"ko"\t"KoreanA"\n\t"ko"\t"Korean"\n}\n',
    );

    // Core file
    await fs.writeFile(
      path.join(env.translations, 'common.phrases.txt'),
      '"Phrases"\n{\n\t"Yes"\n\t{\n\t\t"en"\t"Yes"\n\t}\n}\n',
    );
    await fs.writeFile(
      path.join(env.translations, 'basecomm.phrases.txt'),
      '"Phrases"\n{\n\t"Gagged"\n\t{\n\t\t"en"\t"Gagged"\n\t}\n}\n',
    );

    // 1. Main plugin with source loading: core common.phrases, custom demo.phrases, missing ghost.phrases
    await fs.writeFile(path.join(env.plugins, 'demo.smx'), 'SMX');
    await fs.writeFile(
      path.join(env.scripting, 'demo.sp'),
      [
        'public void OnPluginStart() {',
        '  LoadTranslations("common.phrases");',
        '  LoadTranslations("demo.phrases");',
        '  LoadTranslations("ghost.phrases");',
        '}',
      ].join('\n'),
    );
    const demoBasePath = path.join(env.translations, 'demo.phrases.txt');
    const demoBaseInitial = [
      '\uFEFF// Demo phrases',
      '"Phrases"',
      '{',
      '\t"Welcome"',
      '\t{',
      '\t\t"#format"\t"{1:s}"',
      '\t\t"en"\t\t"Welcome {1}"',
      '\t\t"zho"\t\t"歡迎 {1}"',
      '\t}',
      '\t"Bye"',
      '\t{',
      '\t\t"en"\t\t"Goodbye"',
      '\t}',
      '}',
      '',
    ].join('\r\n');
    await fs.writeFile(demoBasePath, demoBaseInitial, 'utf8');

    // Per-language chi file for demo.phrases.txt
    await fs.mkdir(path.join(env.translations, 'chi'), { recursive: true });
    const demoChiPath = path.join(env.translations, 'chi', 'demo.phrases.txt');
    await fs.writeFile(
      demoChiPath,
      '"Phrases"\n{\n\t"Welcome"\n\t{\n\t\t"chi"\t\t"欢迎 {1}"\n\t}\n}\n',
      'utf8',
    );

    // 2. Binary-only plugin matched by name
    await fs.writeFile(path.join(env.plugins, 'binonly.smx'), 'SMX');
    await fs.writeFile(
      path.join(env.translations, 'binonly.phrases.txt'),
      '"Phrases"\n{\n\t"Ping"\n\t{\n\t\t"en"\t"Pong"\n\t}\n}\n',
    );

    // 3. Plugin with source WITHOUT LoadTranslations (even though same-name file exists -> must NOT guess!)
    await fs.writeFile(path.join(env.plugins, 'notrans.smx'), 'SMX');
    await fs.writeFile(path.join(env.scripting, 'notrans.sp'), 'public void OnPluginStart() {}\n');
    await fs.writeFile(
      path.join(env.translations, 'notrans.phrases.txt'),
      '"Phrases"\n{\n\t"Unused"\n\t{\n\t\t"en"\t"Unused"\n\t}\n}\n',
    );

    // 4. Binary-only plugin with no matching file
    await fs.writeFile(path.join(env.plugins, 'emptybin.smx'), 'SMX');

    // 5. Plugin with non-UTF-8 translation file + symlinked translation file
    await fs.writeFile(path.join(env.plugins, 'edge.smx'), 'SMX');
    await fs.writeFile(
      path.join(env.scripting, 'edge.sp'),
      'public void OnPluginStart() { LoadTranslations("badutf8.phrases"); LoadTranslations("linked.phrases"); }\n',
    );
    await fs.writeFile(
      path.join(env.translations, 'badutf8.phrases.txt'),
      Buffer.concat([Buffer.from('"Phrases"\n{\n\t"K"\n\t{\n\t\t"en"\t"'), Buffer.from([0x80, 0xff, 0xfe]), Buffer.from('"\n\t}\n}\n')]),
    );
    const outsideTarget = path.join(env.root, 'secret.txt');
    await fs.writeFile(outsideTarget, '"Phrases"\n{\n\t"S"\n\t{\n\t\t"en"\t"Secret"\n\t}\n}\n');
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideTarget, path.join(env.translations, 'linked.phrases.txt'));
      symlinkCreated = true;
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'ENOTSUP' && err.code !== 'EACCES') throw err;
    }

    // Create operator account
    const createdOp = await env.ctx.users.createOperator({ username: 'op1', createdBy: 'admin' });
    await env.ctx.users.changeOwnPassword('op1', createdOp.password, 'operatorpass1234');
    const ownerAuth = await env.loginAdmin();
    const opAuth = await env.loginAs('op1', 'operatorpass1234');

    // A. GET list for demo.smx: detected 'source', custom files sorted before core, missing flagged, ko deduped
    const listRes = await request(env.port, {
      path: '/api/plugins/translations?plugin=demo.smx',
      headers: ownerAuth.getHeaders(),
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.detected, 'source');
    assert.equal(listRes.json.canEdit, true);
    assert.deepEqual(listRes.json.files.map((f) => f.name), [
      'demo.phrases.txt',
      'ghost.phrases.txt',
      'common.phrases.txt',
    ]);
    assert.equal(listRes.json.files[0].core, false);
    assert.equal(listRes.json.files[0].exists, true);
    assert.equal(listRes.json.files[0].phraseCount, 2);
    assert.equal(listRes.json.files[1].exists, false);
    assert.equal(listRes.json.files[1].missing, true);
    assert.equal(listRes.json.files[2].core, true);
    assert.equal(listRes.json.languages.filter((l) => l.code === 'ko').length, 1);

    // B. Operator GET file succeeds (readOnly:true) but POST save & reload return 403
    const opFile = await request(env.port, {
      path: '/api/plugins/translations/file?plugin=demo.smx&file=demo.phrases.txt',
      headers: opAuth.getHeaders(),
    });
    assert.equal(opFile.status, 200);
    assert.equal(opFile.json.readOnly, true);
    assert.equal(opFile.json.canEdit, false);
    assert.equal(opFile.json.phrases.length, 2);
    assert.equal(opFile.json.phrases[0].format, '{1:s}');
    assert.equal(opFile.json.phrases[0].translations.zho.storage, 'inline');
    assert.equal(opFile.json.phrases[0].translations.chi.storage, 'folder');

    const opSave = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/translations/save',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({
        plugin: 'demo.smx',
        file: 'demo.phrases.txt',
        version: opFile.json.version,
        changes: [{ key: 'Bye', lang: 'zho', text: '再見' }],
        confirm: true,
      }),
    });
    assert.equal(opSave.status, 403);
    assert.equal(opSave.json.code, 'FORBIDDEN');

    const opReload = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/translations/reload',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(opReload.status, 403);
    assert.equal(opReload.json.code, 'FORBIDDEN');

    // C. Owner save updates both inline zho (base file) and folder chi (chi file), backs up, audits without full text
    const ownerFile = await request(env.port, {
      path: '/api/plugins/translations/file?plugin=demo.smx&file=demo.phrases.txt',
      headers: ownerAuth.getHeaders(),
    });
    assert.equal(ownerFile.status, 200);
    assert.equal(ownerFile.json.readOnly, false);

    const secretPhraseText = '超級機密翻譯內容_NEVER_LOG_THIS';
    const saveRes = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/translations/save',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({
        plugin: 'demo.smx',
        file: 'demo.phrases.txt',
        version: ownerFile.json.version,
        changes: [
          { key: 'Bye', lang: 'zho', text: secretPhraseText },
          { key: 'Bye', lang: 'chi', text: '再见' },
        ],
        confirm: true,
      }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.unchanged, false);
    assert.equal(saveRes.json.changedCount, 2);
    assert.notEqual(saveRes.json.version, ownerFile.json.version);
    assert.equal(saveRes.json.backups.length, 2);
    assert.equal(saveRes.json.backups[0].kind, 'plugin-translation-save');
    assert.equal(saveRes.json.phrases[1].translations.zho.text, secretPhraseText);
    assert.equal(saveRes.json.phrases[1].translations.chi.text, '再见');

    // Verify disk contents are exact (BOM + CRLF preserved on base; LF without BOM on chi)
    const demoBaseAfter = await fs.readFile(demoBasePath, 'utf8');
    assert.equal(demoBaseAfter.charCodeAt(0), 0xfeff);
    assert.ok(demoBaseAfter.includes(`\t\t"en"\t\t"Goodbye"\r\n\t\t"zho"\t\t"${secretPhraseText}"\r\n`));
    const demoChiAfter = await fs.readFile(demoChiPath, 'utf8');
    assert.equal(demoChiAfter, '"Phrases"\n{\n\t"Welcome"\n\t{\n\t\t"chi"\t\t"欢迎 {1}"\n\t}\n\t"Bye"\n\t{\n\t\t"chi"\t\t"再见"\n\t}\n}\n');

    // Audit check: recorded with counts/langs/written/backup, NEVER full translation text
    const auditAfterSave = await env.ctx.audit.query({ limit: 50 });
    const saveAudit = auditAfterSave.entries.find((e) => e.action === 'plugin.translations.save' && e.ok === true);
    assert.ok(saveAudit);
    assert.equal(saveAudit.detail.changedCount, 2);
    assert.equal(JSON.stringify(saveAudit).includes(secretPhraseText), false);

    // D. Stale version returns 409 CONFLICT
    const staleRes = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/translations/save',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({
        plugin: 'demo.smx',
        file: 'demo.phrases.txt',
        version: ownerFile.json.version, // old version!
        changes: [{ key: 'Bye', lang: 'zho', text: '新值' }],
        confirm: true,
      }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal(staleRes.json.code, 'CONFLICT');

    // E. Unchanged save -> unchanged: true, no write, no backup
    const backupsBefore = env.ctx.backups.list().length;
    const unchangedRes = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/translations/save',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({
        plugin: 'demo.smx',
        file: 'demo.phrases.txt',
        version: saveRes.json.version,
        changes: [{ key: 'Bye', lang: 'zho', text: secretPhraseText }],
        confirm: true,
      }),
    });
    assert.equal(unchangedRes.status, 200);
    assert.equal(unchangedRes.json.unchanged, true);
    assert.equal(env.ctx.backups.list().length, backupsBefore);

    // F. Core file save rejected (403 CORE_READONLY)
    const coreFile = await request(env.port, {
      path: '/api/plugins/translations/file?plugin=demo.smx&file=common.phrases.txt',
      headers: ownerAuth.getHeaders(),
    });
    assert.equal(coreFile.status, 200);
    assert.equal(coreFile.json.core, true);
    assert.equal(coreFile.json.readOnly, true);

    const coreSave = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/translations/save',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({
        plugin: 'demo.smx',
        file: 'common.phrases.txt',
        version: coreFile.json.version,
        changes: [{ key: 'Yes', lang: 'zho', text: '是' }],
        confirm: true,
      }),
    });
    assert.equal(coreSave.status, 403);
    assert.equal(coreSave.json.code, 'CORE_READONLY');

    // G. No-source fallback by name & creating new per-language folder file
    const binList = await request(env.port, {
      path: '/api/plugins/translations?plugin=binonly.smx',
      headers: ownerAuth.getHeaders(),
    });
    assert.equal(binList.status, 200);
    assert.equal(binList.json.detected, 'name');
    assert.deepEqual(binList.json.files.map((f) => f.name), ['binonly.phrases.txt']);

    // H. Plugin without translations (with source AND without source) -> NO_TRANSLATIONS
    const noTransSrc = await request(env.port, {
      path: '/api/plugins/translations?plugin=notrans.smx',
      headers: ownerAuth.getHeaders(),
    });
    assert.equal(noTransSrc.status, 200);
    assert.equal(noTransSrc.json.detected, 'none');
    assert.equal(noTransSrc.json.reason, 'NO_TRANSLATIONS');
    assert.deepEqual(noTransSrc.json.files, []);

    const noTransBin = await request(env.port, {
      path: '/api/plugins/translations?plugin=emptybin.smx',
      headers: ownerAuth.getHeaders(),
    });
    assert.equal(noTransBin.status, 200);
    assert.equal(noTransBin.json.detected, 'none');
    assert.equal(noTransBin.json.reason, 'NO_TRANSLATIONS');

    // I. Path-escape attempts, unlinked file, and symlink rejected
    const escapeGet = await request(env.port, {
      path: `/api/plugins/translations/file?plugin=demo.smx&file=${encodeURIComponent('../secret.txt')}`,
      headers: ownerAuth.getHeaders(),
    });
    assert.equal(escapeGet.status, 400);
    assert.equal(escapeGet.json.code, 'PATH_ESCAPE');

    const unlinkedGet = await request(env.port, {
      path: '/api/plugins/translations/file?plugin=demo.smx&file=basecomm.phrases.txt',
      headers: ownerAuth.getHeaders(),
    });
    assert.equal(unlinkedGet.status, 404);
    assert.equal(unlinkedGet.json.code, 'NOT_LINKED');

    if (symlinkCreated) {
      const symlinkGet = await request(env.port, {
        path: '/api/plugins/translations/file?plugin=edge.smx&file=linked.phrases.txt',
        headers: ownerAuth.getHeaders(),
      });
      assert.equal(symlinkGet.status, 400);
      assert.equal(symlinkGet.json.code, 'PATH_ESCAPE');
    }

    // J. Non-UTF-8 file is read-only on GET and rejected on save
    const badUtf8Get = await request(env.port, {
      path: '/api/plugins/translations/file?plugin=edge.smx&file=badutf8.phrases.txt',
      headers: ownerAuth.getHeaders(),
    });
    assert.equal(badUtf8Get.status, 200);
    assert.equal(badUtf8Get.json.invalidUtf8, true);
    assert.equal(badUtf8Get.json.readOnly, true);

    const badUtf8Save = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/translations/save',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({
        plugin: 'edge.smx',
        file: 'badutf8.phrases.txt',
        version: badUtf8Get.json.version,
        changes: [{ key: 'K', lang: 'zho', text: '測試' }],
        confirm: true,
      }),
    });
    assert.equal(badUtf8Save.status, 400);
    assert.equal(badUtf8Save.json.code, 'INVALID_UTF8');

    // K. Reload endpoint (success + RCON down + audit)
    const reloadOk = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/translations/reload',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(reloadOk.status, 200);
    assert.equal(reloadOk.json.command, 'sm_reload_translations');
    assert.match(reloadOk.json.output, /Translations reloaded/);
    assert.deepEqual(rconCommands, ['sm_reload_translations']);

    rconDown = true;
    const reloadFail = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/translations/reload',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(reloadFail.status, 502);
    assert.equal(reloadFail.json.code, 'RCON');
    assert.match(reloadFail.json.error, /RCON 無法連線/);

    const finalAudit = await env.ctx.audit.query({ limit: 50 });
    assert.ok(finalAudit.entries.some((e) => e.action === 'plugin.translations.reload' && e.ok === true));
    assert.ok(finalAudit.entries.some((e) => e.action === 'plugin.translations.reload' && e.ok === false));
  } finally {
    await env.close();
  }
});
