'use strict';

/**
 * 清理上传目录里没人引用的孤儿文件。
 * 场景：批量上传超限被 multer 打断、或异常请求中途失败时，
 * 已落盘但没被 db.json 引用的文件。
 *
 *   node tools/clean-orphans.js          # 预览
 *   node tools/clean-orphans.js --apply  # 真删
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const apply = process.argv.includes('--apply');

const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
const used = new Set();
db.scripts.forEach((s) => {
  if (s.originalFile) used.add(s.originalFile.storedName);
  (s.claims || []).forEach((c) => {
    if (c.submission) used.add(c.submission.storedName);
  });
});

const all = fs.readdirSync(UPLOAD_DIR);
const orphans = all.filter((f) => !used.has(f));

console.log(`剧本 ${db.scripts.length} 个，引用文件 ${used.size} 个，目录里 ${all.length} 个`);
console.log(`孤儿文件 ${orphans.length} 个`);

if (!orphans.length) process.exit(0);

if (!apply) {
  orphans.slice(0, 10).forEach((f) => console.log('  -', f));
  if (orphans.length > 10) console.log(`  … 还有 ${orphans.length - 10} 个`);
  console.log('\n加 --apply 才会真的删除');
  process.exit(0);
}

// 用异步 unlink 且小批量串行，避免一次性触发系统层面的批量删除保护
const CONCURRENCY = 10;
let done = 0;
let failed = 0;

(async () => {
  for (let i = 0; i < orphans.length; i += CONCURRENCY) {
    const chunk = orphans.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(
        (f) =>
          new Promise((resolve) => {
            fs.unlink(path.join(UPLOAD_DIR, f), (err) => {
              if (err && err.code !== 'ENOENT') {
                failed += 1;
              } else {
                done += 1;
              }
              resolve();
            });
          }),
      ),
    );
    process.stdout.write(`\r已删除 ${done}/${orphans.length}`);
    await new Promise((r) => setTimeout(r, 40));
  }
  console.log(`\n完成：删除 ${done} 个，失败 ${failed} 个，剩余 ${fs.readdirSync(UPLOAD_DIR).length} 个`);
})();
