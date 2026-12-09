'use strict';

/**
 * 首页公告验收（跑在 data-annoprobe 副本 + 5191 临时服务上，不碰真实数据）。
 *
 * 需求：后台填写公告，保存后所有人首页顶部看到滚动通知，点击滚动条弹完整公告。
 *
 * 覆盖：
 *   1. 权限：未登录 401 / 编剧不能改 403 / 管理员可读可写
 *   2. 校验：空内容 400、超长 400、标题截断到 40 字
 *   3. 发布：编剧和管理员都能读到；换行 \r\n 归一成 \n，内容一字不差
 *   4. 下线：编剧读不到（返回 null），管理员仍能读到草稿继续编辑
 *   5. 删除：清空后所有人读不到
 *   6. 界面：后台填写 → 预览滚动条 → 保存并发布 → 首页顶部出现滚动公告 →
 *           点击弹出完整公告（换行保留）→ 下线后首页不再显示
 *
 * 跑法：node tools/test-announcement.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-annoprobe');
const PORT = Number(process.env.PROBE_PORT || 5191);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(ROOT, 'shots');

const CONTENT = `本周创作要求
1. 所有剧本统一按「对标方案」八项格式提交；
2. 策划案 5 天内必须交，逾期系统自动收回；
3. 交稿前先自查错别字与人物名统一。

—— 内容组 11/05`;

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

/* ---------------- 副本数据 ---------------- */

function prepareData() {
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  fs.cpSync(path.join(ROOT, 'data', 'uploads'), path.join(PROBE_DATA, 'uploads'), { recursive: true });

  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.notices = [];
  db.claimLogs = [];
  db.announcement = null;
  (db.users || []).forEach((u) => {
    if (u.role !== 'writer') return;
    u.status = 'active';
    delete u.disabledReason;
    delete u.disabledAt;
    delete u.autoDisabled;
  });
  fs.writeFileSync(file, JSON.stringify(db, null, 2));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 临时服务 ---------------- */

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
      // 公告验收不关心行业榜单，关掉省一次外网抓取
      SHOW_RANKING: '0',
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
    await wait(200);
  }
  return false;
}

async function stop(child) {
  if (!child) return;
  await wait(1000);
  child.kill();
  await wait(600);
}

/* ---------------- HTTP 工具 ---------------- */

const cookies = new Map();

async function login(username, password) {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const setCookie = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')];
  const raw = (setCookie || []).filter(Boolean).map((c) => c.split(';')[0]).join('; ');
  if (!r.ok) throw new Error(`登录失败 ${username}：${r.status}`);
  cookies.set(username, raw);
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

/* ---------------- 主流程 ---------------- */

(async () => {
  let probe = null;
  let browser = null;
  try {
    console.log('\n【准备】副本数据 + 启动服务');
    prepareData();
    probe = startProbe();
    if (!(await waitReady())) throw new Error('探针服务没起来');
    await login('admin', 'admin123');
    await login('bianju01', '123456');
    await login('bianju02', '123456');

    console.log('\n【1】权限与校验');
    let r = await fetch(`${BASE}/api/announcement`);
    check('未登录读取 401', r.status === 401, String(r.status));
    r = await call('admin', 'GET', '/api/announcement');
    check('初始没有公告', r.status === 200 && r.data.announcement === null, JSON.stringify(r.data));
    r = await call('bianju01', 'PUT', '/api/announcement', { content: '编剧不能发公告' });
    check('编剧修改 403', r.status === 403, String(r.status));
    r = await call('admin', 'PUT', '/api/announcement', { content: '   ', active: true });
    check('空内容 400', r.status === 400, JSON.stringify(r.data));
    r = await call('admin', 'PUT', '/api/announcement', { content: 'a'.repeat(2001) });
    check('超长 400', r.status === 400, JSON.stringify(r.data));

    console.log('\n【2】发布公告');
    r = await call('admin', 'PUT', '/api/announcement', {
      title: '本周创作要求',
      content: CONTENT.replace(/\n/g, '\r\n'), // 故意用 CRLF 传进去
    });
    check('发布成功', r.status === 200, JSON.stringify(r.data));
    check('返回 active=true', r.data.announcement && r.data.announcement.active === true);
    check('标题保存', r.data.announcement.title === '本周创作要求');
    check('CRLF 归一成 LF', r.data.announcement.content === CONTENT);
    check('带发布人', r.data.announcement.updatedByName === '内容管理员');

    const w1 = await call('bianju01', 'GET', '/api/announcement');
    check('编剧能读到公告', w1.data.announcement && w1.data.announcement.content === CONTENT);
    const w2 = await call('bianju02', 'GET', '/api/announcement');
    check('其他编剧也能读到', w2.data.announcement && w2.data.announcement.id === w1.data.announcement.id);

    console.log('\n【3】标题截断');
    r = await call('admin', 'PUT', '/api/announcement', {
      title: '标'.repeat(60),
      content: CONTENT,
    });
    check('标题最多 40 字', r.data.announcement.title.length === 40, String(r.data.announcement.title.length));

    console.log('\n【4】下线与再发布');
    r = await call('admin', 'PUT', '/api/announcement', { title: '本周创作要求', content: CONTENT, active: false });
    check('下线成功', r.status === 200 && r.data.announcement.active === false);
    const offWriter = await call('bianju01', 'GET', '/api/announcement');
    check('下线后编剧读不到', offWriter.data.announcement === null, JSON.stringify(offWriter.data));
    const offAdmin = await call('admin', 'GET', '/api/announcement');
    check('管理员仍能读到草稿', offAdmin.data.announcement && offAdmin.data.announcement.active === false);
    r = await call('admin', 'PUT', '/api/announcement', { title: '本周创作要求', content: CONTENT, active: true });
    check('重新发布成功', r.data.announcement.active === true);
    const backWriter = await call('bianju01', 'GET', '/api/announcement');
    check('重新发布后编剧又能看到', backWriter.data.announcement && backWriter.data.announcement.active === true);

    console.log('\n【5】界面：后台发布 + 首页滚动 + 点击弹全文');
    const { chromium } = require('playwright-core');
    browser = await chromium.launch({ channel: 'msedge', headless: true });

    const admin = await browser.newPage({ viewport: { width: 1440, height: 940 } });
    const adminErrs = [];
    admin.on('pageerror', (e) => adminErrs.push(e.message));
    await admin.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await admin.fill('#login-username', 'admin');
    await admin.fill('#login-password', 'admin123');
    await admin.click('#login-submit');
    await admin.waitForSelector('#anno-bar', { timeout: 15000 });

    check('首页顶部出现公告条', await admin.locator('#anno-bar').count() === 1);
    check('公告条带「公告」标签', (await admin.locator('#anno-bar .anno-badge').innerText()) === '公告');
    const trackAnim = await admin.evaluate(() => {
      const t = document.querySelector('#anno-bar .anno-track');
      return t ? getComputedStyle(t).animationName : '';
    });
    check('公告在滚动（anno-scroll 动画）', trackAnim === 'anno-scroll', trackAnim);
    const barText = await admin.locator('#anno-bar .anno-viewport').innerText();
    check('滚动条把换行压成「｜」', barText.includes('｜'), JSON.stringify(barText.slice(0, 50)));
    check('滚动条文字完整', barText.replace(/\s+/g, '').includes('所有剧本统一按'), barText.slice(0, 60));
    await admin.screenshot({ path: path.join(SHOTS, 'announcement-overview.png') });

    // 点滚动条 → 完整公告弹窗
    await admin.click('#anno-bar');
    await admin.waitForSelector('.anno-full', { timeout: 8000 });
    await admin.waitForTimeout(400);
    const fullText = await admin.locator('.anno-full').innerText();
    check('弹窗标题正确', (await admin.locator('.modal-head h3').innerText()) === '本周创作要求');
    check('弹窗正文换行保留（6 行，含空行）', fullText.trim().split('\n').length === CONTENT.split('\n').length, JSON.stringify(fullText));
    check('弹窗正文与发布内容一致', fullText.trim() === CONTENT);
    await admin.screenshot({ path: path.join(SHOTS, 'announcement-modal.png') });
    await admin.click('.modal-foot [data-close]');
    check('管理员首页无 JS 报错', adminErrs.length === 0, adminErrs.join(' | '));

    // 后台公告管理页
    await admin.click('.nav-item[data-key="announcement"]');
    await admin.waitForSelector('#anno-content', { timeout: 15000 });
    await admin.waitForTimeout(300);
    check('侧边栏有「公告管理」', await admin.locator('.nav-item[data-key="announcement"]').count() === 1);
    check('编辑框回填已发布内容', (await admin.locator('#anno-content').inputValue()) === CONTENT);
    check('状态显示已发布', (await admin.locator('#anno-state').innerText()).includes('已发布'));
    check('预览区渲染出滚动条', await admin.locator('#anno-preview .anno-bar').count() === 1);

    // 改一版并发布
    const newContent = `【重要】本周五 18:00 前提交策划案\n未提交的认领将被系统自动收回，请合理安排时间。\n—— 内容组`;
    await admin.fill('#anno-title', '策划案截止提醒');
    await admin.fill('#anno-content', newContent);
    await admin.waitForTimeout(200);
    check('字数统计随输入更新', (await admin.locator('#anno-count').innerText()) === String(newContent.length));
    await admin.screenshot({ path: path.join(SHOTS, 'announcement-admin.png') });
    await admin.click('#anno-publish');
    await admin.waitForTimeout(700);
    check('发布后状态仍是已发布', (await admin.locator('#anno-state').innerText()).includes('已发布'));

    // 编剧端
    const writer = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const writerErrs = [];
    writer.on('pageerror', (e) => writerErrs.push(e.message));
    await writer.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await writer.fill('#login-username', 'bianju01');
    await writer.fill('#login-password', '123456');
    await writer.click('#login-submit');
    await writer.waitForSelector('#anno-bar', { timeout: 15000 });
    const wBar = await writer.locator('#anno-bar .anno-viewport').innerText();
    check('编剧端首页也有公告', wBar.replace(/\s+/g, '').includes('本周五18:00前提交策划案'), JSON.stringify(wBar));
    await writer.screenshot({ path: path.join(SHOTS, 'announcement-writer.png') });
    await writer.click('#anno-bar');
    await writer.waitForSelector('.anno-full', { timeout: 8000 });
    const wFull = await writer.locator('.anno-full').innerText();
    check('编剧端弹窗正文换行保留', wFull.trim().split('\n').length === 3, JSON.stringify(wFull));
    check('编剧端弹窗内容一致', wFull.trim() === newContent);
    check('编剧端无 JS 报错', writerErrs.length === 0, writerErrs.join(' | '));

    console.log('\n【6】下线后首页不再显示');
    await admin.click('.nav-item[data-key="announcement"]');
    await admin.waitForSelector('#anno-off', { timeout: 10000 });
    await admin.click('#anno-off');
    await admin.waitForSelector('#confirm-ok', { timeout: 8000 });
    await admin.click('#confirm-ok');
    await admin.waitForTimeout(700);
    check('下线后状态显示已下线', (await admin.locator('#anno-state').innerText()).includes('已下线'));

    await writer.reload({ waitUntil: 'networkidle' });
    await writer.waitForSelector('.stat-grid', { timeout: 15000 });
    await writer.waitForTimeout(600);
    check('编剧端首页不再有公告条', (await writer.locator('#anno-bar').count()) === 0);

    console.log('\n【7】删除公告');
    r = await call('admin', 'DELETE', '/api/announcement');
    check('删除成功', r.status === 200, JSON.stringify(r.data));
    const gone = await call('admin', 'GET', '/api/announcement');
    check('删除后管理员读到 null', gone.data.announcement === null);
    const goneWriter = await call('bianju01', 'GET', '/api/announcement');
    check('删除后编剧读到 null', goneWriter.data.announcement === null);

    check('探针日志无未捕获异常', !/Unhandled|TypeError|ReferenceError/.test(log), log.slice(-400));
  } catch (err) {
    fail += 1;
    console.log(`\n  ✗ 测试中断：${err.message}`);
    console.error(err);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(probe);
    console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
    process.exit(fail ? 1 : 0);
  }
})();
