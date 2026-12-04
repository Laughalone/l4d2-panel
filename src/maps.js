'use strict';

const fs = require('fs/promises');
const path = require('path');

const CAMPAIGNS = [
  { id: 'c1', title: 'C1 死亡中心 Dead Center', maps: ['c1m1_hotel', 'c1m2_streets', 'c1m3_mall', 'c1m4_atrium'] },
  { id: 'c2', title: 'C2 黑暗嘉年華 Dark Carnival', maps: ['c2m1_highway', 'c2m2_fairgrounds', 'c2m3_coaster', 'c2m4_barns', 'c2m5_concert'] },
  { id: 'c3', title: 'C3 沼澤狂熱 Swamp Fever', maps: ['c3m1_plankcountry', 'c3m2_swamp', 'c3m3_shantytown', 'c3m4_plantation'] },
  { id: 'c4', title: 'C4 暴雨 Hard Rain', maps: ['c4m1_milltown_a', 'c4m2_sugarmill_a', 'c4m3_sugarmill_b', 'c4m4_milltown_b', 'c4m5_milltown_escape'] },
  { id: 'c5', title: 'C5 教區 The Parish', maps: ['c5m1_waterfront', 'c5m2_park', 'c5m3_cemetery', 'c5m4_quarter', 'c5m5_bridge'] },
  { id: 'c6', title: 'C6 短暫時刻 The Passing', maps: ['c6m1_riverbank', 'c6m2_bedlam', 'c6m3_port'] },
  { id: 'c7', title: 'C7 犧牲 The Sacrifice', maps: ['c7m1_docks', 'c7m2_barge', 'c7m3_port'] },
  { id: 'c8', title: 'C8 毫不留情 No Mercy', maps: ['c8m1_apartment', 'c8m2_subway', 'c8m3_sewers', 'c8m4_interior', 'c8m5_rooftop'] },
  { id: 'c9', title: 'C9 速成課程 Crash Course', maps: ['c9m1_alleys', 'c9m2_lots'] },
  { id: 'c10', title: 'C10 死亡喪鐘 Death Toll', maps: ['c10m1_caves', 'c10m2_drainage', 'c10m3_ranchhouse', 'c10m4_mainstreet', 'c10m5_houseboat'] },
  { id: 'c11', title: 'C11 死亡機場 Dead Air', maps: ['c11m1_greenhouse', 'c11m2_offices', 'c11m3_garage', 'c11m4_terminal', 'c11m5_runway'] },
  { id: 'c12', title: 'C12 血腥收割 Blood Harvest', maps: ['c12m1_hilltop', 'c12m2_traintunnel', 'c12m3_bridge', 'c12m4_barn', 'c12m5_cornfield'] },
  { id: 'c13', title: 'C13 冷流 Cold Stream', maps: ['c13m1_alpinecreek', 'c13m2_southpinestream', 'c13m3_memorialbridge', 'c13m4_cutthroatcreek'] },
  { id: 'c14', title: 'C14 最後一戰 The Last Stand', maps: ['c14m1_junkyard', 'c14m2_lighthouse'] },
];

async function scanBsp(dir, into, depth) {
  if (depth > 2) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      await scanBsp(path.join(dir, ent.name), into, depth + 1);
      continue;
    }
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.bsp')) continue;
    const base = ent.name.slice(0, -4);
    if (/^[A-Za-z0-9_]{1,64}$/.test(base)) into.add(base);
  }
}

async function listMaps(gameDir) {
  const installed = new Set();
  await scanBsp(path.join(gameDir, 'maps'), installed, 0);
  const known = new Set();
  const groups = CAMPAIGNS.map((campaign) => ({
    id: campaign.id,
    title: campaign.title,
    maps: campaign.maps.map((name) => {
      known.add(name);
      return { name, installed: installed.has(name) };
    }),
  }));
  const custom = [...installed].filter((name) => !known.has(name)).sort();
  if (custom.length) {
    groups.push({
      id: 'custom',
      title: '其他 / 自訂',
      maps: custom.map((name) => ({ name, installed: true })),
    });
  }
  return groups;
}

module.exports = { listMaps, CAMPAIGNS };
