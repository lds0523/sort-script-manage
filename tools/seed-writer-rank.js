'use strict';

/**
 * 给演示数据补「已通过」记录，让工作台的编剧排行榜有内容。
 *
 *   node tools/seed-writer-rank.js          # 每位编剧补 1~2 条已通过
 *   node tools/seed-writer-rank.js --dry    # 只看会改什么
 *
 * 做法：从编剧手上「创作中」的认领里挑几条，把该剧本的原稿复制一份当交稿文件，
 * 再标记为 approved，保证数据自洽（不会出现「没交稿却已通过」）。
 * 需先停掉服务，脚本直接改 data/db.json。
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DRY = process.argv.includes('--dry');

if (!fs.existsSync(DB_FILE)) {
  console.error('找不到 data/db.json，请先启动一次服务');
  process.exit(1);
}

const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
const admin = db.users.find((u) => u.role === 'admin') || { id: 1, name: '内容管理员' };

// 每位编剧补几条，让榜单有层次（初七已有 2 条通过，补 1 条变 3）
const PLAN = { 初七: 1, 三月: 1, 姜子: 1, 江舟: 1, 宋瑶: 1 };

function stage(c) {
  const st = c.review && c.review.status;
  if (st === 'sold' || st === 'approved' || st === 'rejected') return st;
  return c.submission ? 'pending' : 'writing';
}

let changed = 0;
db.scripts.forEach((script) => {
  script.claims.forEach((claim) => {
    if (stage(claim) !== 'writing') return;
    const quota = PLAN[claim.writerName];
    if (!quota) return;

    // 交稿文件：没交过就复制原稿
    if (!claim.submission) {
      const src = script.originalFile && path.join(UPLOAD_DIR, script.originalFile.storedName);
      if (!src || !fs.existsSync(src)) return;
      const storedName = `${Date.now()}-rank-${Math.random().toString(16).slice(2, 8)}.docx`;
      if (!DRY) fs.copyFileSync(src, path.join(UPLOAD_DIR, storedName));
      claim.submission = {
        storedName,
        originalName: `${script.title}-终稿-${claim.writerName}.docx`,
        size: fs.statSync(src).size,
        uploadedAt: new Date(Date.now() - 36 * 3600 * 1000).toISOString(),
        note: '按意见改完了，请审阅',
        version: 1,
      };
    }

    const at = new Date().toISOString();
    claim.review = {
      status: 'approved',
      comment: '整体达标，可以进入售出流程',
      reviewedAt: at,
      reviewedBy: admin.id,
      reviewedByName: admin.name || '内容管理员',
      approvedAt: at,
      soldAt: null,
    };

    PLAN[claim.writerName] -= 1;
    changed += 1;
    console.log(`  ${script.id} ${claim.id} ${claim.writerName} → approved（${script.title.slice(0, 14)}）`);
  });
});

if (!DRY && changed) fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
console.log(DRY ? `[dry] 将改动 ${changed} 条` : `已补 ${changed} 条「已通过」记录`);
