'use strict';

/**
 * 一次性数据整理：把「旧规则下编剧上传时被自动认领」的记录释放掉。
 *
 * 旧行为：编剧上传剧本会自动生成一条认领记录（等于自己先占住名额）。
 * 新行为：上传后统一进入「待认领」，谁都能认领（含上传者自己）。
 *
 * 只处理**安全可释放**的记录：上传者自己的认领、且从未交过稿、且未进入审核/已售。
 * 已经交过稿的一律跳过（释放会删掉稿件文件）。
 *
 *   node tools/migrate-unclaim-uploads.js          # 只预览
 *   node tools/migrate-unclaim-uploads.js --apply  # 真的释放
 */

const BASE = process.env.BASE || 'http://localhost:5178';
const ADMIN = { username: process.env.ADMIN_USER || 'admin', password: process.env.ADMIN_PASS || 'admin123' };
const APPLY = process.argv.includes('--apply');

async function login() {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ADMIN),
  });
  if (!r.ok) throw new Error(`管理员登录失败：${r.status}`);
  const raw = r.headers.getSetCookie ? r.headers.getSetCookie()[0] : r.headers.get('set-cookie');
  return raw.split(';')[0];
}

(async () => {
  const cookie = await login();
  const r = await fetch(`${BASE}/api/scripts?pageSize=100`, { headers: { Cookie: cookie } });
  const { items } = await r.json();

  const targets = items.filter((s) => {
    if (!s.uploader || s.uploader.role !== 'writer') return false;
    if (s.claimCount !== 1) return false;
    const c = s.claims[0];
    if (String(c.writerId) !== String(s.uploader.id)) return false;
    if (c.submission) return false;
    if (c.stage !== 'writing') return false;
    return true;
  });

  console.log(`扫描 ${items.length} 个剧本，可释放 ${targets.length} 个`);
  for (const s of targets) {
    console.log(`  · ${s.title} — 上传人 ${s.uploader.name}，当前 ${s.statusText}`);
  }

  if (!targets.length) return console.log('没有需要处理的记录');
  if (!APPLY) return console.log('\n（预览模式，加 --apply 才会真的释放）');

  let ok = 0;
  for (const s of targets) {
    const res = await fetch(`${BASE}/api/scripts/${s.id}/release`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ writerId: s.uploader.id }),
    });
    if (res.ok) {
      ok += 1;
      console.log(`  ✓ 已释放：${s.title}`);
    } else {
      console.log(`  ✗ 失败：${s.title} — ${res.status} ${(await res.json()).error || ''}`);
    }
  }
  console.log(`\n完成：${ok}/${targets.length}`);
})();
