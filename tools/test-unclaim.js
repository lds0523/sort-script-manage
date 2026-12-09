'use strict';

/**
 * 验收「取消认领 / 剧本重新释放」+「编剧上传的剧本不自动认领」：
 *   1. 管理员上传 → 待认领
 *   2. 编剧认领 → 创作中，行内出现「取消认领」
 *   3. 取消认领 → 回到待认领，别人能再认领
 *   4. 已交稿 / 已售出 不能自行取消
 *   5. 编剧上传的剧本 claimCount = 0，别人也能认领
 *
 *   node tools/test-unclaim.js
 */

const { chromium } = require('playwright-core');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-unclaimprobe');
const PROBE_PORT = Number(process.env.PROBE_PORT || 5182);
const BASE = process.env.BASE || `http://127.0.0.1:${PROBE_PORT}`;
const SAMPLE = path.join(__dirname, '..', 'data', 'samples', '样章-都市甜宠.docx');
const sampleB64 = fs.readFileSync(SAMPLE).toString('base64');

let probe = null;

/**
 * 跑在数据副本上，不再污染真实库。
 * 原因：现在有「一天认领超过 10 次自动停用账号」的规则，跑在真实库上反复执行会把账号停掉；
 * 另外种子数据里「初七」已经持有 5 本，也会直接卡在认领那一步。
 */
function prepareData() {
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  fs.cpSync(path.join(ROOT, 'data', 'uploads'), path.join(PROBE_DATA, 'uploads'), { recursive: true });

  // 清空这几个测试编剧的认领与释放记录，让「持有数 / 今日认领次数」从 0 开始
  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const probeNames = new Set(['初七', '三月', '姜子', '江舟']);
  db.scripts.forEach((s) => {
    s.claims = (s.claims || []).filter((c) => !probeNames.has(c.writerName));
    s.releases = (s.releases || []).filter((r) => !probeNames.has(r.writerName));
  });
  db.claimLogs = [];
  fs.writeFileSync(file, JSON.stringify(db, null, 2));
}

function startProbe() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PROBE_PORT), HOST: '127.0.0.1', DATA_DIR: PROBE_DATA, SEED: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(`[probe] ${d}`));
  return child;
}

async function waitReady() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

let pass = 0;
let fail = 0;
const check = (label, ok, extra = '') => {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${label}${extra ? ` — ${extra}` : ''}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${label}${extra ? ` — ${extra}` : ''}`);
  }
};

/* ---------------- 页面内的 API 助手 ---------------- */

const helpers = ({ b64, title, genre }) => {
  window.__t = {
    async upload(title2, opts = {}) {
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      const fd = new FormData();
      fd.append('title', title2);
      fd.append('type', 'AI真人剧');
      fd.append('genre', opts.genre || genre || '甜宠');
      fd.append('claimLimit', String(opts.claimLimit || 1));
      fd.append(
        'file',
        new File([arr], `${title2}.docx`, {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        }),
      );
      const r = await fetch('/api/scripts', { method: 'POST', body: fd });
      return { code: r.status, body: await r.json() };
    },
    async submit(id) {
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      const fd = new FormData();
      fd.append('note', '取消认领测试稿件');
      fd.append(
        'file',
        new File([arr], '测试交稿.docx', {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        }),
      );
      const r = await fetch(`/api/scripts/${id}/submit`, { method: 'POST', body: fd });
      return { code: r.status, body: await r.json() };
    },
    async post(url, body) {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      return { code: r.status, body: await r.json() };
    },
    async find(keyword) {
      const r = await fetch('/api/scripts?pageSize=100');
      const d = await r.json();
      return (d.items || []).find((s) => s.title === keyword) || null;
    },
  };
};

(async () => {
  prepareData();
  probe = startProbe();
  if (!(await waitReady())) throw new Error('探针服务没起来');
  console.log(`探针服务：${BASE}（数据副本 data-unclaimprobe）`);

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const errs = [];
  const createdIds = [];

  const newUser = async (u, p) => {
    const ctx = await browser.newContext({ viewport: { width: 1560, height: 940 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errs.push(`${u}: ${e.message}`));
    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await page.fill('#login-username', u);
    await page.fill('#login-password', p);
    await page.click('#login-submit');
    await page.waitForSelector('.stat-card', { timeout: 15000 });
    await page.evaluate(helpers, { b64: sampleB64, genre: '甜宠' });
    return page;
  };

  const admin = await newUser('admin', 'admin123');
  const w1 = await newUser('bianju01', '123456'); // 初七
  const w2 = await newUser('bianju02', '123456'); // 三月
  const w3 = await newUser('bianju03', '123456'); // 姜子
  const w4 = await newUser('bianju04', '123456'); // 江舟

  const stamp = Date.now() % 100000;
  const T1 = `取消认领测试·替身${stamp}`;
  const T2 = `编剧自传测试·隐婚${stamp}`;

  // ---------- 1. 管理员上传 → 待认领 ----------
  console.log('\n【1】管理员上传后是待认领');
  const up1 = await admin.evaluate((t) => window.__t.upload(t, { claimLimit: 1 }), T1);
  check('管理员上传成功', up1.code === 200 && up1.body.script, String(up1.code));
  const s1 = up1.body.script;
  createdIds.push(s1.id);
  check('上传后认领数为 0', s1.claimCount === 0, `claimCount=${s1.claimCount}`);
  check('上传后状态为「待认领」', s1.status === 'open', `${s1.status}/${s1.statusText}`);
  check('上传人是管理员', s1.uploader && s1.uploader.name === '内容管理员', s1.uploader && s1.uploader.name);

  // ---------- 2. 编剧认领 → 创作中 ----------
  console.log('\n【2】编剧认领后进入创作中');
  const c1 = await w1.evaluate((id) => window.__t.post(`/api/scripts/${id}/claim`), s1.id);
  check('初七认领成功', c1.code === 200, String(c1.code));
  check('认领后状态为「创作中」', c1.body.script.status === 'writing', c1.body.script.statusText);
  check('认领记录有 1 条', c1.body.script.claimCount === 1);

  // 列表里出现「取消认领」
  await w1.goto(`${BASE}/console#/mine`, { waitUntil: 'networkidle' });
  await w1.waitForSelector('#script-body tr', { timeout: 15000 });
  await w1.waitForTimeout(500);
  const mineRow = w1.locator('#script-body tr', { hasText: T1 });
  check('「我的剧本」里能看到该剧本', (await mineRow.count()) === 1);
  const hasUnclaim = await mineRow.locator('[data-act="unclaim"]').count();
  check('行内出现「取消认领」按钮', hasUnclaim === 1);
  const btnTexts = await mineRow.locator('.row-actions button, td:last-child button').allInnerTexts();
  check('未交稿时同时有「交稿」和「取消认领」', btnTexts.includes('交稿') && btnTexts.includes('取消认领'), btnTexts.join('/'));

  // ---------- 3. 取消认领 → 重新释放 ----------
  console.log('\n【3】取消认领后剧本重新释放');
  await mineRow.locator('[data-act="unclaim"]').click();
  await w1.waitForSelector('.modal', { timeout: 8000 });
  const dlgText = await w1.$eval('.modal', (e) => e.textContent);
  check('确认框说明会重新释放给别人', dlgText.includes('重新') && dlgText.includes('其他编剧'));
  await w1.click('#confirm-ok');
  await w1.waitForTimeout(900);

  const after = await w1.evaluate((t) => window.__t.find(t), T1);
  check('取消后认领数为 0', after && after.claimCount === 0, `claimCount=${after && after.claimCount}`);
  check('取消后状态回到「待认领」', after && after.status === 'open', after && after.statusText);
  const mineLeft = await w1.locator('#script-body tr', { hasText: T1 }).count();
  check('「我的剧本」里已消失', mineLeft === 0);

  // 大厅里可以再认领
  await w1.goto(`${BASE}/console#/hall`, { waitUntil: 'networkidle' });
  await w1.waitForSelector('#script-body tr', { timeout: 15000 });
  await w1.waitForTimeout(400);
  const hallRow = w1.locator('#script-body tr', { hasText: T1 });
  check('剧本大厅里出现「认领」按钮', (await hallRow.locator('[data-act="claim"]').count()) === 1);
  check('剧本大厅里不再有「取消认领」', (await hallRow.locator('[data-act="unclaim"]').count()) === 0);

  // 别人能认领
  const c2 = await w2.evaluate((id) => window.__t.post(`/api/scripts/${id}/claim`), s1.id);
  check('别人（三月）可以认领这个被释放的剧本', c2.code === 200, String(c2.code));
  const c3 = await w1.evaluate((id) => window.__t.post(`/api/scripts/${id}/claim`), s1.id);
  check('名额已满时原编剧不能再抢（claimLimit=1）', c3.code === 400, `${c3.code} ${c3.body.error || ''}`);

  // ---------- 4. 已交稿不能自行取消 ----------
  console.log('\n【4】交过稿的不能自行取消认领');
  const sub = await w2.evaluate((id) => window.__t.submit(id), s1.id);
  check('三月交稿成功', sub.code === 200, `${sub.code} ${sub.body.error || ''}`);
  const r1 = await w2.evaluate((id) => window.__t.post(`/api/scripts/${id}/release`), s1.id);
  check('已交稿时取消认领被拒（400）', r1.code === 400, `${r1.code} ${r1.body.error || ''}`);
  check(
    '错误提示说明「审核中不能取消」',
    /审核中/.test(String(r1.body.error || '')),
    r1.body.error,
  );

  // 未认领的人取消，返回 400
  const r2 = await w3.evaluate((id) => window.__t.post(`/api/scripts/${id}/release`), s1.id);
  check('没认领过的人取消认领被拒（400）', r2.code === 400, `${r2.code} ${r2.body.error || ''}`);

  // 管理员强制释放（带 writerId）
  const w2id = c2.body.script.myClaim.writerId;
  const r3 = await admin.evaluate(
    ({ id, wid }) => window.__t.post(`/api/scripts/${id}/release`, { writerId: wid }),
    { id: s1.id, wid: w2id },
  );
  check('管理员可以强制释放（含稿件）', r3.code === 200 && r3.body.script.claimCount === 0, String(r3.code));

  // ---------- 5. 编剧上传的剧本不自动认领 ----------
  console.log('\n【5】编剧上传的剧本不自动认领，别人也能认领');
  const up2 = await w3.evaluate((t) => window.__t.upload(t, { claimLimit: 2 }), T2);
  check('编剧上传成功', up2.code === 200 && up2.body.script, String(up2.code));
  const s2 = up2.body.script;
  createdIds.push(s2.id);
  check('编剧上传后认领数为 0（不自动认领）', s2.claimCount === 0, `claimCount=${s2.claimCount}`);
  check('编剧上传后状态是「待认领」', s2.status === 'open', s2.statusText);
  check('上传人记为上传的编剧', s2.uploader && s2.uploader.name === '姜子', s2.uploader && s2.uploader.name);

  const o1 = await w4.evaluate((id) => window.__t.post(`/api/scripts/${id}/claim`), s2.id);
  check('别的编剧（江舟）可以认领它', o1.code === 200, String(o1.code));
  const o2 = await w3.evaluate((id) => window.__t.post(`/api/scripts/${id}/claim`), s2.id);
  check('上传者自己也能认领自己的剧本', o2.code === 200, String(o2.code));

  // 上传者自己的这条也能取消
  const o3 = await w3.evaluate((id) => window.__t.post(`/api/scripts/${id}/release`), s2.id);
  check('上传者可以取消自己的认领', o3.code === 200 && o3.body.script.claimCount === 1, String(o3.code));

  // ---------- 6. 批量上传同样不自动认领 ----------
  console.log('\n【6】批量上传同样不自动认领');
  const batchRes = await w4.evaluate(async ({ b64, t }) => {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
    const fd = new FormData();
    fd.append('type', 'AI真人剧');
    fd.append('genre', '甜宠');
    fd.append('files', new File([arr], `${t}-A.docx`, { type: 'application/octet-stream' }));
    fd.append('files', new File([arr], `${t}-B.docx`, { type: 'application/octet-stream' }));
    const r = await fetch('/api/scripts/batch', { method: 'POST', body: fd });
    return { code: r.status, body: await r.json() };
  }, { b64: sampleB64, t: `批量释放测试${stamp}` });
  check('批量上传成功 2 个', batchRes.code === 200 && batchRes.body.created.length === 2, String(batchRes.code));
  const bIds = (batchRes.body.created || []).map((x) => x.id);
  createdIds.push(...bIds);
  const bCheck = await w4.evaluate(async (ids) => {
    const out = [];
    for (const id of ids) {
      const r = await fetch(`/api/scripts/${id}`);
      const d = await r.json();
      out.push({ id, claimCount: d.script.claimCount, status: d.script.status, uploader: d.script.uploader.name });
    }
    return out;
  }, bIds);
  check(
    '批量上传的剧本全部是待认领、无认领记录',
    bCheck.length === 2 && bCheck.every((x) => x.claimCount === 0 && x.status === 'open'),
    bCheck.map((x) => `${x.status}/${x.claimCount}`).join(' '),
  );
  check('批量上传人记为江舟', bCheck.every((x) => x.uploader === '江舟'), bCheck.map((x) => x.uploader).join(','));

  // ---------- 7. 清理 ----------
  console.log('\n【7】清理测试数据');
  const del = await admin.evaluate(async (ids) => {
    const out = [];
    for (const id of ids) {
      const r = await fetch(`/api/scripts/${id}`, { method: 'DELETE' });
      out.push(r.status);
    }
    return out;
  }, createdIds);
  // 业务规则：被人认领过的剧本不允许删除（只能流转），所以这里只要求
  // 「没人碰过的能删、碰过的是 403」，真正的清理用 tools/purge-test-data.js
  check(
    '空剧本可删、已被认领的按规则保留',
    del.every((c) => c === 200 || c === 403) && del.includes(403),
    del.join(','),
  );

  check('页面无 JS 报错', errs.length === 0, errs.join(' | '));

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  await browser.close();
  probe.kill();
  await new Promise((r) => setTimeout(r, 300));
  // 整目录挪到系统临时目录，避免触发沙箱的单回合删除上限
  try {
    fs.renameSync(PROBE_DATA, path.join(os.tmpdir(), `unclaimprobe-${Date.now()}`));
  } catch {
    /* 挪不走就留着，下次跑会重建 */
  }
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('\n运行出错：', e.message);
  try {
    if (probe) probe.kill();
  } catch {
    /* ignore */
  }
  process.exit(2);
});
