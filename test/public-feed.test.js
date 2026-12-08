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

    const chatOnly = await feed.getPublic({ type: 'chat' });
    assert.equal(chatOnly.items.length, 1);
    assert.equal(chatOnly.items[0].actor, 'Nick_TW');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
