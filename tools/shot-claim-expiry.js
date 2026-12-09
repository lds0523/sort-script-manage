'use strict';

/**
 * 界面断言：认领超时的两个可见入口（探针 data-expiryui + 5187，不碰真实数据）
 *
 *   1. 「我的剧本」列表里，快到期的认领显示「策划案还剩 N 天」
 *   2. 被系统收回的认领给编剧发通知：铃铛有未读点，下拉里是橙色超时消息
 *   3. 1440 宽下不横向溢出、无 JS 报错
 *
 * 跑法：node tools/shot-claim-expiry.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-expiryui');
const PORT = Number(process.env.PROBE_PORT || 5187);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(ROOT, 'shots');
const SAMPLE = path.join(ROOT, 'data', 'samples', '样章-都市甜宠.docx');
const DAY = 24 * 3600 * 1000;

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function prepareData() {
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  fs.cpSync(path.join(ROOT, 'data', 'uploads'), path.join(PROBE_DATA, 'uploads'), { recursive: true });
  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.claimLogs = [];
  db.notices = [];
  (db.scripts || []).forEach((s) => {
    s.claims = [];
    s.releases = [];
  });
  fs.writeFileSync(file, JSON.stringify(db, null, 2));
}

let log = '';
function startProbe() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: PROBE_DATA,
      SEED: '0',
      CLAIM_AUTO_RELEASE: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => {
    log += String(d);
  });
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
    await sleep(200);
  }
  return false;
}

async function stop(child) {
  if (!child) return;
  await sleep(1200);
  child.kill();
  await sleep(700);
}

const cookies = new Map();
async function login(username, password) {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const setCookie = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')];
  const raw = (setCookie || []).filter(Boolean).map((c) => c.split(';')[0]).join('; ');
  cookies.set(username, raw);
  if (!r.ok) throw new Error(`登录失败 ${username}`);
  return raw;
}

async function call(who, method, url, body) {
  const headers = { Cookie: cookies.get(who) || '' };
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await fetch(`${BASE}${url}`, { method, headers, body: payload });
  let data = null;
  try {
    data = await r.json();
  } catch {
    /* 非 JSON */
  }
  return { status: r.status, data };
}

async function uploadScript(title) {
  const fd = new FormData();
  fd.append('title', title);
  fd.append('type', 'AI真人剧');
  fd.append('genre', '都市');
  fd.append('tags', '超时界面');
  fd.append('claimLimit', '1');
  fd.append('file', new Blob([fs.readFileSync(SAMPLE)]), `${title}.docx`);
  const res = await call('admin', 'POST', '/api/scripts', fd);
  if (res.status !== 200) throw new Error(`上传失败：${res.status}`);
  return res.data.script;
}

(async () => {
  let probe = null;
  try {
    if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS, { recursive: true });
    console.log('\n【准备】副本 + 两个剧本，分别拨到 3 天前 / 6 天前');
    prepareData();
    probe = startProbe();
    if (!(await waitReady())) throw new Error('探针服务没起来');

    await login('admin', 'admin123');
    await login('bianju01', '123456');

    const soon = await uploadScript('超时界面-还剩两天');
    const gone = await uploadScript('超时界面-超时收回');
    for (const s of [soon, gone]) {
      const r = await call('bianju01', 'POST', `/api/scripts/${s.id}/claim`, {});
      if (r.status !== 200) throw new Error(`认领失败：${r.status}`);
    }

    await stop(probe);
    probe = null;

    const file = path.join(PROBE_DATA, 'db.json');
    const db = JSON.parse(fs.readFileSync(file, 'utf8'));
    const now = Date.now();
    db.scripts.find((s) => s.id === soon.id).claims.forEach((c) => {
      c.claimedAt = new Date(now - 3 * DAY).toISOString();
    });
    db.scripts.find((s) => s.id === gone.id).claims.forEach((c) => {
      c.claimedAt = new Date(now - 6 * DAY).toISOString();
    });
    fs.writeFileSync(file, JSON.stringify(db, null, 2));

    probe = startProbe();
    if (!(await waitReady())) throw new Error('探针服务第二次没起来');
    await login('admin', 'admin123');
    const sweep = await call('admin', 'POST', '/api/maintenance/sweep-claims', {});
    check('管理员手动扫描释放了超期的那本', (sweep.data.released || []).length === 1, String((sweep.data.released || []).length));

    console.log('\n【界面】编剧视角');
    const { chromium } = require('playwright-core');
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));

    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await page.fill('#login-username', 'bianju01');
    await page.fill('#login-password', '123456');
    await page.click('#login-submit');
    await page.waitForSelector('.nav-item', { timeout: 15000 });
    await page.click('.nav-item[data-key="mine"]');
    await page.waitForSelector('#content table', { timeout: 15000 });
    await page.waitForTimeout(800);

    const dueTexts = await page.locator('.row-note.due').allInnerTexts();
    check('列表出现期限提示', dueTexts.length === 1, JSON.stringify(dueTexts));
    check('提示文案是「策划案还剩 2 天」', (dueTexts[0] || '').includes('还剩 2 天'), dueTexts[0] || '');
    check('提示带说明（悬停可看规则）', (await page.locator('.row-note.due').first().getAttribute('title') || '').includes('5 天'), '');
    await page.locator('#content').screenshot({ path: path.join(SHOTS, 'claim-expiry-list.png') });

    // 超时通知
    const dot = await page.locator('#notice-dot').count();
    const dotVisible = dot ? await page.locator('#notice-dot').isVisible() : false;
    check('铃铛有未读红点', dotVisible, `count=${dot}`);

    await page.click('#btn-notices');
    await page.waitForSelector('#notice-pop .np-item', { timeout: 8000 });
    await page.waitForTimeout(500);
    const npTitles = await page.locator('#notice-pop .np-title').allInnerTexts();
    check(
      '通知里出现「超时未交，已自动取消认领」',
      npTitles.some((t) => t.includes('超时未交') && t.includes('超时收回')),
      JSON.stringify(npTitles),
    );
    check('通知用橙色图标（区别于审核驳回）', (await page.locator('#notice-pop .np-ico.warn').count()) === 1);
    const npComment = await page.locator('#notice-pop .np-comment').first().innerText();
    check('通知说明里写清规则', npComment.includes('5 天未提交策划案'), npComment);
    await page.screenshot({ path: path.join(SHOTS, 'claim-expiry-notice.png') });

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    check('1440 宽不横向溢出', overflow <= 0, String(overflow));
    check('页面没有 JS 报错', errs.length === 0, errs.join('; '));

    await browser.close();
    await stop(probe);
    probe = null;

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    process.exit(fail ? 1 : 0);
  } catch (e) {
    console.error('\n运行出错：', e.message);
    await stop(probe);
    process.exit(2);
  }
})();
