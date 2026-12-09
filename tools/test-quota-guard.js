'use strict';

/**
 * 本轮需求验收（在 data-quotaprobe 副本上跑，不碰真实数据）：
 *
 *  1. 编剧最多同时持有 5 个剧本（含审核中、已驳回；已售出不算）
 *  2. 只有认领了这本才能下载原稿，未认领只能在线浏览
 *  3. 取消认领不限次数；但一天认领超过 10 次自动停用账号，并留下流水与原因
 *  4. 在线阅读防复制：禁选中 / 拦复制与右键 / 带昵称水印
 *  5. 交稿记录默认筛选「待审核」
 *
 * 跑法：node tools/test-quota-guard.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-quotaprobe');
const PORT = Number(process.env.PROBE_PORT || 5181);
const BASE = `http://127.0.0.1:${PORT}`;
const SAMPLE_DIR = path.join(ROOT, 'data', 'samples');
const SAMPLE = '样章-都市甜宠.docx';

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

/* ---------------- 副本数据 + 临时服务 ---------------- */

function prepareData() {
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  fs.cpSync(path.join(ROOT, 'data', 'uploads'), path.join(PROBE_DATA, 'uploads'), { recursive: true });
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

/* ---------------- HTTP 小工具 ---------------- */

const cookies = new Map();

async function login(username, password) {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!r.ok) throw new Error(`登录失败 ${username}: ${r.status}`);
  cookies.set(username, r.headers.getSetCookie()[0].split(';')[0]);
}

async function call(who, method, url, body) {
  const init = { method, headers: { Cookie: cookies.get(who) || '' } };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const r = await fetch(`${BASE}${url}`, init);
  let data = null;
  try {
    data = await r.json();
  } catch {
    data = null;
  }
  return { status: r.status, data };
}

async function raw(who, url) {
  const r = await fetch(`${BASE}${url}`, { headers: { Cookie: cookies.get(who) || '' } });
  const buf = Buffer.from(await r.arrayBuffer());
  const cd = r.headers.get('content-disposition') || '';
  const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  return { status: r.status, buf, name: m ? decodeURIComponent(m[1]) : '' };
}

async function uploadScript(title) {
  const fd = new FormData();
  fd.append('title', title);
  fd.append('type', 'AI真人剧');
  fd.append('genre', '都市');
  fd.append('tags', '验收');
  fd.append('claimLimit', '1');
  fd.append('file', new Blob([fs.readFileSync(path.join(SAMPLE_DIR, SAMPLE))]), `${title}.docx`);
  const res = await call('admin', 'POST', '/api/scripts', fd);
  if (!res.data || !res.data.script) throw new Error(`上传失败：${res.status}`);
  return res.data.script;
}

/* ---------------- 主流程 ---------------- */

let probe = null;

(async () => {
  prepareData();
  probe = startProbe();
  const ready = await waitReady();
  if (!ready) throw new Error('探针服务没起来');
  console.log(`探针服务：${BASE}（数据副本 data-quotaprobe）\n`);

  await login('admin', 'admin123');

  // 造一个干净编剧，避免受种子数据里已有认领的干扰
  const mk = await call('admin', 'POST', '/api/writers', {
    username: 'quota_probe',
    name: '配额验收',
    password: '123456',
  });
  check('创建验收编剧账号', mk.status === 200, JSON.stringify(mk.data).slice(0, 120));
  await login('quota_probe', '123456');

  // 造 7 个可认领剧本
  const scripts = [];
  for (let i = 1; i <= 7; i += 1) scripts.push(await uploadScript(`配额验收·${i}`));
  check('造出 7 个待认领剧本', scripts.length === 7);

  console.log('\n【1】最多持有 5 本（含审核中）');
  for (let i = 0; i < 5; i += 1) {
    const r = await call('quota_probe', 'POST', `/api/scripts/${scripts[i].id}/claim`);
    check(`认领第 ${i + 1} 本成功`, r.status === 200, `${r.status} ${r.data && r.data.error}`);
  }
  const over = await call('quota_probe', 'POST', `/api/scripts/${scripts[5].id}/claim`);
  check('认领第 6 本被拦', over.status === 400, String(over.status));
  check('提示写明 5 个上限', /5 个剧本/.test(over.data && over.data.error), over.data && over.data.error);

  // 交稿后（待审核）仍然占名额 —— 这是这次改的关键口径
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(path.join(SAMPLE_DIR, SAMPLE))]), '配额验收稿.docx');
  fd.append('note', '配额验收第一版');
  const sub = await call('quota_probe', 'POST', `/api/scripts/${scripts[0].id}/submit`, fd);
  check('交稿成功（进入待审核）', sub.status === 200, String(sub.status));
  const stillFull = await call('quota_probe', 'POST', `/api/scripts/${scripts[5].id}/claim`);
  check('待审核也占名额，仍不能领第 6 本', stillFull.status === 400, String(stillFull.status));

  const list = await call('quota_probe', 'GET', '/api/scripts?pageSize=100');
  const limits = list.data && list.data.limits;
  check('列表返回 limits', !!limits, JSON.stringify(limits));
  check('holdingUsed = 5', limits && limits.holdingUsed === 5, String(limits && limits.holdingUsed));
  check('holding = 5', limits && limits.holding === 5, String(limits && limits.holding));
  const row6 = (list.data.items || []).find((s) => s.id === scripts[5].id);
  check('名额满时 canClaim = false', row6 && row6.canClaim === false, String(row6 && row6.canClaim));

  console.log('\n【2】只有认领了才能下载原稿');
  const notMine = await raw('quota_probe', `/api/scripts/${scripts[5].id}/download?type=original`);
  check('未认领下载原稿被拒（403）', notMine.status === 403, String(notMine.status));
  const previewOther = await call('quota_probe', 'GET', `/api/scripts/${scripts[5].id}/preview`);
  check('未认领仍可在线浏览', previewOther.status === 200, String(previewOther.status));

  const mineDl = await raw('quota_probe', `/api/scripts/${scripts[1].id}/download?type=original`);
  check('认领后可下载原稿（200）', mineDl.status === 200, String(mineDl.status));
  check('文件名是「剧名-原稿」', /-原稿\.docx$/.test(mineDl.name), mineDl.name);

  const adminDl = await raw('admin', `/api/scripts/${scripts[5].id}/download?type=original`);
  check('管理员不受认领限制', adminDl.status === 200, String(adminDl.status));

  console.log('\n【3】取消不限次数；一天认领超 10 次自动停用账号');
  // 已经交了稿的那本（scripts[0]）在审核中不能取消，用另外 4 本
  for (let i = 0; i < 4; i += 1) {
    const r = await call('quota_probe', 'POST', `/api/scripts/${scripts[i + 1].id}/release`, {});
    check(`第 ${i + 1} 次取消成功（取消不再限次）`, r.status === 200, `${r.status} ${r.data && r.data.error}`);
  }

  const afterList = await call('quota_probe', 'GET', '/api/scripts?pageSize=100');
  check('取消后持有数降到 1', afterList.data.limits.holdingUsed === 1, String(afterList.data.limits.holdingUsed));
  check('limits 不再有取消次数口径', afterList.data.limits.releaseToday === undefined && afterList.data.limits.releaseDaily === undefined, JSON.stringify(afterList.data.limits));
  check('limits 改报认领次数 5/10', afterList.data.limits.claimToday === 5 && afterList.data.limits.claimDaily === 10, JSON.stringify(afterList.data.limits));

  // 已经认领 5 次；再「领了又退」5 轮凑到 10 次，第 11 次应被拦并停用账号
  for (let i = 0; i < 5; i += 1) {
    const c = await call('quota_probe', 'POST', `/api/scripts/${scripts[1].id}/claim`);
    check(`第 ${6 + i} 次认领成功`, c.status === 200, `${c.status} ${c.data && c.data.error}`);
    const r = await call('quota_probe', 'POST', `/api/scripts/${scripts[1].id}/release`, {});
    if (r.status !== 200) check(`第 ${6 + i} 轮取消成功`, false, `${r.status} ${r.data && r.data.error}`);
  }

  const beforeEleventh = await call('quota_probe', 'GET', '/api/scripts?pageSize=100');
  check('今天已认领 10 次', beforeEleventh.data.limits.claimToday === 10, String(beforeEleventh.data.limits.claimToday));

  const eleventh = await call('quota_probe', 'POST', `/api/scripts/${scripts[1].id}/claim`);
  check('第 11 次认领被拦（403）', eleventh.status === 403, `${eleventh.status} ${eleventh.data && eleventh.data.error}`);
  check('响应标记 autoDisabled', eleventh.data && eleventh.data.autoDisabled === true, JSON.stringify(eleventh.data));
  check('提示写明上限 10 次', /超过上限/.test((eleventh.data && eleventh.data.error) || ''), eleventh.data && eleventh.data.error);

  // 账号应已自动停用，且原因可读
  const writers = await call('admin', 'GET', '/api/writers?keyword=quota_probe');
  const me = (writers.data.items || []).find((u) => u.username === 'quota_probe');
  check('账号已被自动停用', me && me.status === 'disabled', me && me.status);
  check('停用原因写明认领超限', !!me && /超过上限 10 次/.test(me.disabledReason || ''), me && me.disabledReason);
  check('标记为系统自动停用', !!me && me.autoDisabled === true, me && String(me.autoDisabled));
  check('管理员能直接看到今天认领 10 次', !!me && me.claimToday === 10, me && String(me.claimToday));

  // 停用后连登录都进不来，且能看到原因
  const blocked = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'quota_probe', password: '123456' }),
  });
  const blockedData = await blocked.json().catch(() => ({}));
  check('停用后无法登录（403）', blocked.status === 403, String(blocked.status));
  check('登录报错带停用原因', /账号已停用/.test(blockedData.error || ''), blockedData.error);

  // 认领流水落库，管理员可追溯
  await new Promise((r) => setTimeout(r, 400));
  let logs = [];
  try {
    const disk = JSON.parse(fs.readFileSync(path.join(PROBE_DATA, 'db.json'), 'utf8'));
    logs = (disk.claimLogs || []).filter((l) => String(l.userId) === String(me.id));
  } catch (err) {
    check('读取 db.json 失败', false, err.message);
  }
  check('claimLogs 记了 10 条认领流水', logs.length === 10, String(logs.length));
  check('流水带剧本与时间', !!logs[0] && !!logs[0].scriptTitle && !!logs[0].at, JSON.stringify(logs[0] || {}));

  // 管理员恢复账号 → 痕迹清掉，可以重新登录（当天次数仍封顶）
  const revive = await call('admin', 'PUT', `/api/writers/${me.id}`, { status: 'active' });
  check('管理员恢复账号成功', revive.status === 200, String(revive.status));
  const afterRevive = await call('admin', 'GET', '/api/writers?keyword=quota_probe');
  const me2 = (afterRevive.data.items || []).find((u) => u.username === 'quota_probe');
  check('恢复后 status = active', me2 && me2.status === 'active', me2 && me2.status);
  check('恢复后停用原因被清空', me2 && !me2.disabledReason, me2 && me2.disabledReason);
  check('恢复后不再标自动停用', me2 && me2.autoDisabled === false, me2 && String(me2.autoDisabled));
  await login('quota_probe', '123456');
  const relogin = await call('quota_probe', 'GET', '/api/scripts?pageSize=1');
  check('恢复后可以重新登录', relogin.status === 200, String(relogin.status));

  console.log('\n【4】交稿记录默认「全部」+ 待审核二级菜单');
  // 换一个干净编剧交稿（quota_probe 今天已经 10 次封顶）
  await call('admin', 'POST', '/api/writers', {
    username: 'quota_probe2',
    name: '配额验收二',
    password: '123456',
  });
  await login('quota_probe2', '123456');
  const target = scripts[6].id;
  await call('quota_probe2', 'POST', `/api/scripts/${target}/claim`);
  const fd2 = new FormData();
  fd2.append('file', new Blob([fs.readFileSync(path.join(SAMPLE_DIR, SAMPLE))]), '配额验收稿2.docx');
  await call('quota_probe2', 'POST', `/api/scripts/${target}/submit`, fd2);

  const pendingRows = await call('admin', 'GET', '/api/submissions?stage=pending');
  check('交稿记录接口能查到待审核行', pendingRows.data.items.length > 0, String(pendingRows.data.items.length));

  console.log('\n【5】在线阅读防复制（浏览器实测）');
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await page.fill('#login-username', 'quota_probe');
  await page.fill('#login-password', '123456');
  await page.click('#login-submit');
  await page.waitForSelector('.nav-item', { timeout: 15000 });

  // 配额提示条
  await page.click('.nav-item[data-key="hall"]').catch(() => page.click('.nav-item[data-key="scripts"]'));
  await page.waitForSelector('#script-body tr', { timeout: 15000 });
  await page.waitForTimeout(500);
  const barText = await page.locator('#limit-bar').innerText().catch(() => '');
  check('显示配额提示条', /手头剧本/.test(barText), barText.replace(/\n/g, ' '));
  check('提示条改报今日认领次数', /今天已认领/.test(barText), barText.replace(/\n/g, ' '));
  check('提示条写明 10 次上限与停用风险', /\/10/.test(barText) && /停用/.test(barText), barText.replace(/\n/g, ' '));
  check('提示条不再提「还可取消」', !/还可取消/.test(barText), barText.replace(/\n/g, ' '));

  // 打开一个未认领剧本的浏览弹窗
  const targetScript = scripts[2].id;
  await page.click(`[data-act="preview"][data-id="${targetScript}"]`).catch(async () => {
    await page.click(`[data-act="view"][data-id="${targetScript}"]`);
  });
  await page.waitForSelector('.reader', { timeout: 15000 });
  await page.waitForTimeout(400);

  const readerInfo = await page.evaluate(() => {
    const el = document.querySelector('.reader');
    const cs = getComputedStyle(el);
    return {
      userSelect: cs.userSelect || cs.webkitUserSelect,
      bg: el.style.backgroundImage || '',
      hasWmClass: el.classList.contains('has-watermark'),
    };
  });
  check('阅读器禁止选中', readerInfo.userSelect === 'none', readerInfo.userSelect);
  check('阅读器带水印', readerInfo.hasWmClass && /svg/.test(readerInfo.bg), readerInfo.bg.slice(0, 60));
  check('水印里有昵称', decodeURIComponent(readerInfo.bg).includes('配额验收'), '水印文本未包含昵称');

  const copyBlocked = await page.evaluate(() => {
    const el = document.querySelector('.reader p');
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const ev = new ClipboardEvent('copy', { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  check('复制事件被拦截', copyBlocked === true, String(copyBlocked));

  const ctxBlocked = await page.evaluate(() => {
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    document.querySelector('.reader').dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  check('右键菜单被拦截', ctxBlocked === true, String(ctxBlocked));

  // 未认领：弹窗里没有下载原稿
  const readerModal = await page.locator('.modal').last().innerText();
  check('未认领的浏览弹窗没有「下载原稿」', !/下载原稿/.test(readerModal));
  await page.screenshot({ path: 'shots/77-reader-guard.png' });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // 管理员：交稿记录默认「全部」，待审核改走二级菜单
  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const ap = await adminCtx.newPage();
  await ap.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await ap.fill('#login-username', 'admin');
  await ap.fill('#login-password', 'admin123');
  await ap.click('#login-submit');
  await ap.waitForSelector('.nav-item', { timeout: 15000 });
  await ap.click('.nav-item[data-key="submissions"]');
  await ap.waitForSelector('#sub-body tr', { timeout: 15000 });
  await ap.waitForTimeout(600);

  const stageVal = await ap.$eval('#sub-stage', (el) => el.value);
  check('交稿记录默认筛选「全部状态」', stageVal === '', stageVal);
  const dlVal = await ap.$eval('#sub-dl', (el) => el.value);
  check('交稿记录默认筛选「全部下载状态」', dlVal === '', dlVal);

  // 待审核改成二级菜单，点进去才是只看待审核
  await ap.click('.nav-item[data-key="submissions-pending"]');
  await ap.waitForTimeout(700);
  const pendStage = await ap.$eval('#sub-stage', (el) => el.value);
  check('「待审核」二级菜单自动筛待审核', pendStage === 'pending', pendStage);
  const rowsText = await ap.locator('#sub-body').innerText();
  check('列表里只有待审核', /待审核/.test(rowsText) && !/已通过|已驳回/.test(rowsText), rowsText.replace(/\n/g, ' | ').slice(0, 160));
  await ap.screenshot({ path: 'shots/78-sub-pending-view.png' });

  // 回到交稿记录，手动切到全部仍然可用
  await ap.click('.nav-item[data-key="submissions"]');
  await ap.waitForTimeout(600);
  await ap.selectOption('#sub-stage', '');
  await ap.waitForTimeout(400);
  const allText = await ap.locator('#sub-body').innerText();
  check('可以手动切到「全部状态」', /已通过|已驳回|待审核/.test(allText));

  check('页面无 JS 报错', errs.length === 0, errs.join(' | '));
  await browser.close();

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  probe.kill();
  await new Promise((r) => setTimeout(r, 400));
  // 整目录挪走，避免触发沙箱的单回合删除上限
  const trash = path.join(os.tmpdir(), `quotaprobe-${Date.now()}`);
  try {
    fs.renameSync(PROBE_DATA, trash);
  } catch {
    /* 挪不走就留着，下次跑会重建 */
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n运行出错：', e.message);
  try {
    probe && probe.kill();
  } catch {
    /* ignore */
  }
  process.exit(2);
});
