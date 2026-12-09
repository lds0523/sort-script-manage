'use strict';

/**
 * 离线清理验收脚本留下的测试数据（必须在服务停止时跑）。
 *
 *   node tools/purge-test-data.js          # 预览
 *   node tools/purge-test-data.js --apply  # 真删
 *
 * 只处理明确带测试前缀的数据：
 *   剧本：标题以「测试项目·」「验收·」「取消认领测试·」「编剧自传测试·」
 *         「复核流程验收-」「批量上传验收」开头，或含「E2E 自动化测试创建」
 *   账号：username 以 e2e_writer / probe_writer 开头
 * 业务数据（真实剧本、真实编剧）不会被动到。
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const apply = process.argv.includes('--apply');

const TEST_TITLE =
  /^(测试项目·|验收·|取消认领测试·|编剧自传测试·|复核流程验收-|批量上传验收|烟雾测试|释放测试)|E2E 自动化测试创建/;
const TEST_USER = /^(e2e_writer|probe_writer)/;

const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
db.notices = db.notices || [];

const badScripts = db.scripts.filter((s) => TEST_TITLE.test(s.title || ''));
const badUsers = db.users.filter((u) => TEST_USER.test(u.username || ''));

console.log(`剧本 ${db.scripts.length} 个 → 测试剧本 ${badScripts.length} 个`);
badScripts.slice(0, 12).forEach((s) => console.log('  -', s.id, s.title));
if (badScripts.length > 12) console.log(`  … 还有 ${badScripts.length - 12} 个`);
console.log(`账号 ${db.users.length} 个 → 测试账号 ${badUsers.length} 个`);
badUsers.forEach((u) => console.log('  -', u.username, u.name));

if (!apply) {
  console.log('\n加 --apply 才会真的写入');
  process.exit(0);
}

const files = new Set();
const badIds = new Set(badScripts.map((s) => s.id));
badScripts.forEach((s) => {
  if (s.originalFile) files.add(s.originalFile.storedName);
  (s.claims || []).forEach((c) => c.submission && files.add(c.submission.storedName));
  (s.releases || []).forEach((r) => r.submission && files.add(r.submission.storedName));
});

db.scripts = db.scripts.filter((s) => !badIds.has(s.id));

const badUserIds = new Set(badUsers.map((u) => u.id));
db.users = db.users.filter((u) => !badUserIds.has(u.id));
db.notices = db.notices.filter((n) => !badUserIds.has(n.userId) && !badIds.has(n.scriptId));

// 认领流水：测试剧本 / 测试账号的记录一起清掉，顺手清掉指向已不存在剧本的孤儿流水
// （正常剧本有认领时不允许删除，所以孤儿流水一定是测试残留）
const liveScriptIds = new Set(db.scripts.map((s) => String(s.id)));
const liveUserIds = new Set(db.users.map((u) => String(u.id)));
db.claimLogs = (db.claimLogs || []).filter(
  (l) =>
    !badIds.has(l.scriptId) &&
    !badUserIds.has(l.userId) &&
    liveScriptIds.has(String(l.scriptId)) &&
    liveUserIds.has(String(l.userId)),
);

const tmp = `${DB_FILE}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
fs.renameSync(tmp, DB_FILE);

let removed = 0;
files.forEach((name) => {
  try {
    fs.unlinkSync(path.join(UPLOAD_DIR, name));
    removed += 1;
  } catch {
    /* 文件可能已经不在 */
  }
});

console.log(`\n已删除：剧本 ${badScripts.length} 个 / 账号 ${badUsers.length} 个 / 文件 ${removed} 个`);
console.log(`剩余：剧本 ${db.scripts.length} 个 / 账号 ${db.users.length} 个 / 认领流水 ${db.claimLogs.length} 条`);
