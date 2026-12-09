'use strict';

/**
 * 给现有交稿记录补上审核状态，方便演示完整流转。
 *
 *   node tools/seed-review-states.js          # 补状态（已有 review 的跳过）
 *   node tools/seed-review-states.js --reset  # 清空所有审核结论，全部回到待审核
 *
 * 分配顺序（按剧本 ID）：待审核 → 已通过 → 已售 → 已驳回 → 待审核 …
 * 需先停掉服务，脚本直接改 data/db.json。
 */

const fs = require('fs');
const path = require('path');

const DB_FILE = path.join(__dirname, '..', 'data', 'db.json');
if (!fs.existsSync(DB_FILE)) {
  console.error('找不到 data/db.json，请先启动一次服务生成数据库');
  process.exit(1);
}

const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
const admin = db.users.find((u) => u.role === 'admin') || { id: 1, name: '内容管理员' };
const reset = process.argv.includes('--reset');

const PLAN = [
  null,
  { status: 'approved', comment: '节奏和冲突都到位，可以进入售出流程' },
  { status: 'sold', comment: '已售予红果短剧，保底 0.3 万' },
  { status: 'rejected', comment: '第 8 集冲突不够，节奏拖沓，请重写前 10 集' },
];

const claims = [];
db.scripts
  .slice()
  .sort((a, b) => String(a.id).localeCompare(String(b.id)))
  .forEach((s) => s.claims.forEach((c) => c.submission && claims.push({ script: s, claim: c })));

let changed = 0;
claims.forEach(({ script, claim }, i) => {
  if (reset) {
    if (claim.review) {
      delete claim.review;
      changed += 1;
      console.log(`  清空 ${script.id} ${claim.id} ${claim.writerName}`);
    }
    return;
  }
  if (claim.review) return;
  const plan = PLAN[i % PLAN.length];
  if (!plan) return;
  const at = claim.submission.uploadedAt || new Date().toISOString();
  claim.review = {
    status: plan.status,
    comment: plan.comment || '',
    reviewedAt: at,
    reviewedBy: admin.id,
    reviewedByName: admin.name || '内容管理员',
    approvedAt: plan.status === 'approved' ? at : null,
    soldAt: plan.status === 'sold' ? at : null,
  };
  changed += 1;
  console.log(`  ${script.id} ${claim.id} ${claim.writerName} → ${plan.status}`);
});

fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
console.log(
  reset
    ? `已清空 ${changed} 条审核结论，全部回到待审核`
    : `已补 ${changed} 条审核状态（共 ${claims.length} 条交稿记录）`,
);
