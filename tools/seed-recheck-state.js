'use strict';

/**
 * 演示数据：给一条「已通过」的稿件造一个新版本，形成「新版本待复核」状态。
 * 只在首次执行时生效，可重复执行。
 *
 *   node tools/seed-recheck-state.js
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));

let target = null;
for (const s of db.scripts) {
  for (const c of s.claims || []) {
    if (!c.submission) continue;
    if (!c.review || c.review.status !== 'approved') continue;
    const reviewed = c.review.reviewedVersion || 1;
    if ((c.submission.version || 1) > reviewed) {
      console.log('已存在待复核记录：', s.title, '—', c.writerName);
      process.exit(0);
    }
    if (!target) target = { s, c };
  }
}

if (!target) {
  console.log('没有找到「已通过」的稿件，无法造演示数据');
  process.exit(0);
}

const { s, c } = target;
const src = path.join(UPLOAD_DIR, c.submission.storedName);
if (!fs.existsSync(src)) {
  console.log('稿件文件不存在：', src);
  process.exit(1);
}

// 复制一份当成「后续内容」，版本号 +1，但审核结论仍停在上一版
const storedName = `${Date.now()}-recheck-${c.id}.docx`;
fs.copyFileSync(src, path.join(UPLOAD_DIR, storedName));

c.submission = {
  ...c.submission,
  storedName,
  originalName: c.submission.originalName.replace(/\.docx$/i, '-后续内容.docx'),
  size: fs.statSync(path.join(UPLOAD_DIR, storedName)).size,
  uploadedAt: new Date().toISOString(),
  note: '接着往下写了 10 集，麻烦复核',
  version: (c.submission.version || 1) + 1,
};
c.review.reviewedVersion = c.review.reviewedVersion || 1;
s.updatedAt = new Date().toISOString();

fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
console.log(`已造好待复核演示：《${s.title}》— ${c.writerName} V${c.submission.version}（已通过 V${c.review.reviewedVersion}）`);
