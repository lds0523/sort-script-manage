'use strict';

/**
 * 批量修改已有剧本的「认领人数上限」
 * 用法（请先停止服务，否则内存中的旧数据会覆盖文件）：
 *   node tools/set-claim-limit.js 1
 *   node tools/set-claim-limit.js 2 --force   # 即使已有认领人数超过上限也强制设置
 */

const fs = require('fs');
const path = require('path');

const dbFile = path.join(__dirname, '..', 'data', 'db.json');
const target = parseInt(process.argv[2], 10);
const force = process.argv.includes('--force');

if (!target || target < 1 || target > 20) {
  console.error('用法: node tools/set-claim-limit.js <1-20> [--force]');
  process.exit(1);
}

if (!fs.existsSync(dbFile)) {
  console.error('未找到 data/db.json，请先启动一次服务');
  process.exit(1);
}

const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
let changed = 0;
let skipped = 0;

db.scripts.forEach((script) => {
  const claimed = script.claims.length;
  if (claimed > target && !force) {
    script.claimLimit = claimed;
    skipped += 1;
    return;
  }
  if (script.claimLimit !== target) changed += 1;
  script.claimLimit = target;
});

fs.writeFileSync(dbFile, JSON.stringify(db, null, 2), 'utf8');
console.log(`完成：${changed} 个剧本已设为 ${target} 人上限`);
if (skipped) {
  console.log(`有 ${skipped} 个剧本已有超过 ${target} 位编剧认领，已保留为实际认领人数（可加 --force 强制覆盖）`);
}
console.log('请重新启动服务使改动生效。');
