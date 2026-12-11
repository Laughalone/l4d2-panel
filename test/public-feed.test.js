'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createPublicFeed, parseFeedLine } = require('../src/public-feed');

test('parseFeedLine validates schema, strips control chars, and filters sensitive lines', () => {
  assert.deepEqual(
    parseFeedLine('{"ts":1733670000,"type":"chat","actor":"Nick_TW","text":"前面有 Tank！"}'),
    { ts: 1733670000, type: 'chat', actor: 'Nick_TW', text: '前面有 Tank！' },
  );
  assert.equal(parseFeedLine('not json'), null);
  assert.equal(parseFeedLine('{"ts":1733670000,"type":"unknown","actor":"a","text":"hi"}'), null);
  assert.equal(parseFeedLine('{"ts":1733670000,"type":"chat","actor":"a","text":"rcon_password secret"}'), null);
  assert.equal(parseFeedLine('{"ts":1733670000,"type":"chat","actor":"a","text":""}'), null);
});

test('createPublicFeed returns available=false when file is missing and reads JSONL tail safely', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-feed-'));
  try {
    const feed = createPublicFeed({ gameDir: dir });
    const empty = await feed.getPublic();
    assert.equal(empty.ok, true);
    assert.equal(empty.available, false);
    assert.deepEqual(empty.items, []);

    await fs.mkdir(path.dirname(feed.targetPath), { recursive: true });
    const lines = [
      JSON.stringify({ ts: 1733670001, type: 'join', actor: 'Nick_TW', text: '加入了伺服器' }),
      JSON.stringify({ ts: 1733670002, type: 'chat', actor: 'Nick_TW', text: '大家好 <script>alert(1)</script>' }),
      'corrupted line',
      JSON.stringify({ ts: 1733670005, type: 'boss', actor: '', text: 'Tank 登場了！' }),
    ];
    await fs.writeFile(feed.targetPath, `${lines.join('\n')}\n`, 'utf8');

    const res = await feed.getPublic();
    assert.equal(res.ok, true);
    assert.equal(res.available, true);
    assert.equal(res.items.length, 3);
    assert.equal(res.items[0].type, 'join');
    assert.equal(res.items[1].type, 'chat');
    assert.equal(res.items[2].type, 'boss');
  assert.equal(parseFeedLine(JSON.stringify({ ts: 1733670006, type: 'tank', actor: '', text: 'Tank 登場了！' })).type, 'tank');
  assert.equal(parseFeedLine(JSON.stringify({ ts: 1733670007, type: 'witch', actor: '', text: '附近出現了 Witch' })).type, 'witch');

    const chatOnly = await feed.getPublic({ type: 'chat' });
    assert.equal(chatOnly.items.length, 1);
    assert.equal(chatOnly.items[0].actor, 'Nick_TW');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const { getFeedPluginState } = require('../src/public-feed');

test('getFeedPluginState distinguishes missing, disabled, and enabled plugin states', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-feed-plugin-'));
  try {
    let st = await getFeedPluginState({ gameDir: dir });
    assert.equal(st.status, 'missing');
    assert.equal(st.installed, false);
    assert.equal(st.enabled, false);

    const disabledDir = path.join(dir, 'addons', 'sourcemod', 'plugins', 'disabled');
    await fs.mkdir(disabledDir, { recursive: true });
    await fs.writeFile(path.join(disabledDir, 'l4d2_panel_feed.smx'), 'smx', 'utf8');
    st = await getFeedPluginState({ gameDir: dir });
    assert.equal(st.status, 'disabled');
    assert.equal(st.installed, true);
    assert.equal(st.disabled, true);
    assert.equal(st.enabled, false);

    const enabledDir = path.join(dir, 'addons', 'sourcemod', 'plugins');
    await fs.writeFile(path.join(enabledDir, 'l4d2_panel_feed.smx'), 'smx', 'utf8');
    st = await getFeedPluginState({ gameDir: dir });
    assert.equal(st.status, 'enabled');
    assert.equal(st.installed, true);
    assert.equal(st.enabled, true);
    assert.equal(st.outdated, true);
    assert.ok(st.bundledVersion);

    const scriptingDir = path.join(dir, 'addons', 'sourcemod', 'scripting');
    await fs.mkdir(scriptingDir, { recursive: true });
    await fs.writeFile(path.join(scriptingDir, 'l4d2_panel_feed.sp'), '#define PLUGIN_VERSION "1.0.0"\n', 'utf8');
    st = await getFeedPluginState({ gameDir: dir });
    assert.equal(st.installedVersion, '1.0.0');
    assert.equal(st.outdated, st.bundledVersion !== '1.0.0');

    await fs.writeFile(
      path.join(scriptingDir, 'l4d2_panel_feed.sp'),
      `#define PLUGIN_VERSION "${st.bundledVersion}"\n`,
      'utf8',
    );
    st = await getFeedPluginState({ gameDir: dir });
    assert.equal(st.installedVersion, st.bundledVersion);
    assert.equal(st.outdated, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
