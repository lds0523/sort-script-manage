'use strict';

/**
 * 管理员改编剧姓名验收（跑在 data-renameprobe 副本 + 5194 临时服务上，不碰真实数据）。
 *
 * 背景：姓名是冗余存在认领记录（claims[].writerName）、上传人（script.createdByName）、
 * 审核人（review.reviewedByName）里的，改名必须一起同步，否则列表里会残留旧名字。
 *
 * 覆盖：
 *   1. 接口：管理员 PUT /api/writers/:id {name} → 200，名称更新
 *   2. 同步：认领记录里的 writerName 全部跟着变
 *   3. 校验：重名 / 空名 / 超 20 字 → 400
 *   4. 权限：编剧自己调这个接口 → 403；未登录 → 401
 *   5. 生效：编剧下次请求 /api/auth/me 拿到新名字
 *   6. 界面：账号管理页有「改名」按钮 → 弹窗预填当前名 → 保存后列表更新
 *
 * 跑法：node tools/test-writer-rename.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-renameprobe');
const PORT = Number(process.env.PROBE_PORT || 5194);
const BASE = `http://127.0.0.1:${PORT}`;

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

function prepareData() {
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  const uploads = path.join(ROOT, 'data', 'uploads');
  if (fs.existsSync(uploads)) fs.cpSync(uploads, path.join(PROBE_DATA, 'uploads'), { recursive: true });
}

function startProbe() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: PROBE_DATA, SEED: '0' },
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

async function stop(child) {
  if (!child) return;
  await new Promise((r) => setTimeout(r, 800));
  child.kill();
  await new Promise((r) => setTimeout(r, 600));
}

const cookies = new Map();

async function login(username, password) {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const raw = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')])
    .filter(Boolean)
    .map((c) => c.split(';')[0])
    .join('; ');
  cookies.set(username, raw);
  if (!r.ok) throw new Error(`登录失败 ${username}：${r.status}`);
  return raw;
}

async function call(who, method, url, body) {
  const headers = { Cookie: cookies.get(who) || '' };
  let payload;
  if (body !== undefined) {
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

(async () => {
  let probe = null;
  let browser = null;

  try {
    console.log('\n【准备】副本数据 + 探针服务');
    prepareData();
    probe = startProbe();
    if (!(await waitReady())) throw new Error('探针服务没起来');
    await login('admin', 'admin123');
    await login('bianju01', '123456');

    const writers = (await call('admin', 'GET', '/api/writers')).data.items;
    const target = writers.find((u) => u.username === 'bianju01');
    if (!target) throw new Error('找不到 bianju01');
    const oldName = target.name;
    const other = writers.find((u) => u.id !== target.id);
    console.log(`  目标：${target.username} / 原名「${oldName}」，另一个编剧「${other.name}」`);

    console.log('\n【1】管理员改名');
    const newName = '初七（改名验收）';
    const put = await call('admin', 'PUT', `/api/writers/${target.id}`, { name: newName });
    check('改名返回 200', put.status === 200, `实际 ${put.status}`);
    check('返回新名字', put.data && put.data.user && put.data.user.name === newName,
      put.data && put.data.user && put.data.user.name);

    const after = (await call('admin', 'GET', '/api/writers')).data.items.find((u) => u.id === target.id);
    check('列表里名称已更新', after.name === newName, after.name);

    console.log('\n【2】历史记录同步');
    const scripts = (await call('admin', 'GET', '/api/scripts?pageSize=100')).data.items;
    const myClaims = [];
    scripts.forEach((s) => (s.claims || []).forEach((c) => {
      if (String(c.writerId) === String(target.id)) myClaims.push(c);
    }));
    check('该编剧至少有一条认领记录（有得验证）', myClaims.length > 0, `实际 ${myClaims.length}`);
    check(
      '所有认领记录的 writerName 都改了',
      myClaims.length > 0 && myClaims.every((c) => c.writerName === newName),
      myClaims.map((c) => c.writerName).join(' / '),
    );
    check(
      '没有残留旧名字',
      myClaims.every((c) => c.writerName !== oldName),
    );

    console.log('\n【3】校验');
    const dup = await call('admin', 'PUT', `/api/writers/${target.id}`, { name: other.name });
    check('与其他编剧重名 → 400', dup.status === 400, `实际 ${dup.status} ${JSON.stringify(dup.data)}`);
    const empty = await call('admin', 'PUT', `/api/writers/${target.id}`, { name: '   ' });
    check('空名字 → 400', empty.status === 400, `实际 ${empty.status}`);
    const tooLong = await call('admin', 'PUT', `/api/writers/${target.id}`, { name: '一'.repeat(21) });
    check('超过 20 字 → 400', tooLong.status === 400, `实际 ${tooLong.status}`);
    const same = await call('admin', 'PUT', `/api/writers/${target.id}`, { name: newName });
    check('改成和现在一样 → 200（幂等）', same.status === 200, `实际 ${same.status}`);

    console.log('\n【4】权限');
    const byWriter = await call('bianju01', 'PUT', `/api/writers/${target.id}`, { name: '编剧自己改' });
    check('编剧调改名接口 → 403', byWriter.status === 403, `实际 ${byWriter.status}`);
    const anon = await fetch(`${BASE}/api/writers/${target.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '匿名改' }),
    });
    check('未登录调改名接口 → 401', anon.status === 401, `实际 ${anon.status}`);

    console.log('\n【5】编剧端立即生效');
    const me = await call('bianju01', 'GET', '/api/auth/me');
    check('/api/auth/me 返回新名字', me.data && me.data.user && me.data.user.name === newName,
      me.data && me.data.user && me.data.user.name);

    console.log('\n【6】界面：账号管理页的「改名」');
    const { chromium } = require('playwright-core');
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));

    await page.goto(`${BASE}/console`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#login-username', { timeout: 5000 });
    await page.fill('#login-username', 'admin');
    await page.fill('#login-password', 'admin123');
    await page.click('button[type=submit]');
    await page.waitForTimeout(2000);
    await page.evaluate(() => { location.hash = '#/writers'; });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#w-body tr td', { timeout: 8000 });
    await page.waitForTimeout(500);

    const btnCount = await page.$$eval('[data-rename]', (els) => els.length);
    check('每行都有「改名」按钮', btnCount === writers.length, `实际 ${btnCount} / ${writers.length}`);

    // 点第一行的改名，检查弹窗预填
    await page.click('[data-rename]');
    await page.waitForSelector('#prompt-input', { timeout: 5000 });
    const prefill = await page.$eval('#prompt-input', (el) => el.value);
    check('弹窗预填当前姓名', prefill === newName, prefill);
    const labelText = await page.$eval('#modal-root', (el) => el.textContent);
    check('弹窗说明提到会同步历史记录', labelText.includes('历史稿件'), labelText.slice(0, 80));

    await page.fill('#prompt-input', '初七（界面改名）');
    await page.click('#prompt-ok');
    await page.waitForSelector('.toast.success', { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(1200);
    const names = await page.$$eval('#w-body tr td:first-child', (els) => els.map((e) => e.textContent.trim()));
    check('保存后列表显示新名字', names.some((n) => n.includes('初七（界面改名）')), names.join(' | '));

    await page.screenshot({ path: 'shots/writer-rename.png', fullPage: false });
    check('页面无 JS 报错', errs.length === 0, errs.join(' | '));

    // 界面改完，接口也要对得上
    const finalName = (await call('admin', 'GET', '/api/writers')).data.items.find((u) => u.id === target.id).name;
    check('界面改名已落库', finalName === '初七（界面改名）', finalName);
  } catch (e) {
    fail += 1;
    console.log(`\n运行出错：${e.message}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(probe);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
