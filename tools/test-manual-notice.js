'use strict';

/**
 * 管理员手动发通知验收（跑在 data-noticeprobe 副本 + 5190 临时服务上，不碰真实数据）。
 *
 * 需求：后台可以手动发通知，复用审核通知那套铃铛；可以发全站，也可以指定某个编剧；
 *      内容是固定格式的创作规范模板，换行/缩进必须原样送到编剧端。
 *
 * 覆盖：
 *   1. 权限：未登录 401 / 编剧 403 / 管理员 200
 *   2. 校验：空内容 400、超长 400、指定编剧不存在 400、停用账号 400
 *   3. 指定发送：只有目标编剧收到，标题/正文（含换行）一字不差
 *   4. 全站发送：所有正常状态编剧各一条，停用账号收不到
 *   5. 换行统一：\r\n 存成 \n，缩进与空行不丢
 *   6. 发送记录：按批次聚合，接收人数 / 已读数正确
 *   7. 已读：编剧打开面板后该批次已读 +1
 *   8. 界面：插入模板 → 预览格式正确 → 发送 → 编剧端铃铛收到 → 点开看全文，换行保留
 *
 * 跑法：node tools/test-manual-notice.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-noticeprobe');
const PORT = Number(process.env.PROBE_PORT || 5190);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(ROOT, 'shots');

// 模板直接从前端源码里取，保证测试验的就是线上那一份
const APP_SRC = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const TPL_BLOCK = APP_SRC.match(/const NOTICE_TEMPLATE = \[([\s\S]*?)\]\.join\('\\n'\);/);
if (!TPL_BLOCK) throw new Error('public/app.js 里找不到 NOTICE_TEMPLATE');
const TEMPLATE = (TPL_BLOCK[1].match(/'[^']*'/g) || []).map((s) => s.slice(1, -1)).join('\n');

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
  // 把编剧都恢复成正常状态，避免真实库里的停用账号干扰「全站」人数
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
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: PROBE_DATA, SEED: '0' },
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

    const meta = await call('admin', 'GET', '/api/meta');
    const bj1 = (meta.data.writers || []).find((w) => w.username === 'bianju01');
    const bj2 = (meta.data.writers || []).find((w) => w.username === 'bianju02');
    const bj6 = (meta.data.writers || []).find((w) => w.username === 'bianju06');
    check('拿到编剧账号', !!(bj1 && bj2 && bj6));
    check('前端模板是 8 行', TEMPLATE.split('\n').length === 8, TEMPLATE);

    console.log('\n【1】权限与校验');
    let r = await fetch(`${BASE}/api/notices/manual`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audience: 'all', content: 'x' }),
    });
    check('未登录发送 401', r.status === 401, String(r.status));
    r = await call('bianju01', 'POST', '/api/notices/manual', { audience: 'all', content: 'x' });
    check('编剧发送 403', r.status === 403, String(r.status));
    r = await call('admin', 'POST', '/api/notices/manual', { audience: 'all', content: '   ' });
    check('空内容 400', r.status === 400, JSON.stringify(r.data));
    r = await call('admin', 'POST', '/api/notices/manual', { audience: 'all', content: 'a'.repeat(5001) });
    check('超长 400', r.status === 400, JSON.stringify(r.data));
    r = await call('admin', 'POST', '/api/notices/manual', { audience: 'writer', writerId: '99999', content: 'x' });
    check('指定编剧不存在 400', r.status === 400, JSON.stringify(r.data));

    console.log('\n【2】指定发给一个编剧');
    r = await call('admin', 'POST', '/api/notices/manual', {
      audience: 'writer',
      writerId: bj1.id,
      title: '剧本创作规范（对标方案模板）',
      content: TEMPLATE,
    });
    check('发送成功', r.status === 200, JSON.stringify(r.data));
    check('只发 1 人', r.data.count === 1, String(r.data.count));
    check('返回接收人姓名', (r.data.recipients || [])[0] === '初七', JSON.stringify(r.data.recipients));

    let mine = await call('bianju01', 'GET', '/api/notices?limit=20');
    const manual = (mine.data.items || [])[0];
    check('目标编剧收到 1 条', (mine.data.items || []).length === 1);
    check('是手动通知', manual && manual.kind === 'manual');
    check('标题一致', manual && manual.title === '剧本创作规范（对标方案模板）', manual && manual.title);
    check('正文一字不差（含换行）', manual && manual.content === TEMPLATE);
    check('未读数为 1', mine.data.unread === 1, String(mine.data.unread));

    const other = await call('bianju02', 'GET', '/api/notices?limit=20');
    check('其他编剧没收到', (other.data.items || []).length === 0);

    console.log('\n【3】换行统一 + 缩进空行不丢');
    const rawContent = '一、对标方案\r\n  原剧:剧名+故事简述\r\n\r\n本剧:剧名+故事简述\r\n';
    r = await call('admin', 'POST', '/api/notices/manual', {
      audience: 'writer',
      writerId: bj2.id,
      title: '换行测试',
      content: rawContent,
    });
    check('发送成功', r.status === 200, JSON.stringify(r.data));
    mine = await call('bianju02', 'GET', '/api/notices?limit=20');
    const n2 = (mine.data.items || [])[0];
    check(
      'CRLF 统一成 LF 且缩进/空行保留',
      n2 && n2.content === '一、对标方案\n  原剧:剧名+故事简述\n\n本剧:剧名+故事简述',
      n2 && JSON.stringify(n2.content),
    );

    console.log('\n【4】全站发送，停用账号收不到');
    await call('admin', 'PUT', `/api/writers/${bj6.id}`, { status: 'disabled' });
    r = await call('admin', 'POST', '/api/notices/manual', {
      audience: 'all',
      title: '全站通知',
      content: '本周五前提交策划案。',
    });
    check('全站发送成功', r.status === 200, JSON.stringify(r.data));
    check('接收人数 = 正常状态编剧数', r.data.count === 5, String(r.data.count));
    const bj6Login = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bianju06', password: '123456' }),
    });
    check('停用账号无法登录（收不到通知）', !bj6Login.ok);
    r = await call('admin', 'POST', '/api/notices/manual', {
      audience: 'writer',
      writerId: bj6.id,
      content: '停用账号不该收到',
    });
    check('给停用账号单发 400', r.status === 400, JSON.stringify(r.data));

    console.log('\n【5】发送记录（按批次聚合）');
    const hist = await call('admin', 'GET', '/api/notices/manual');
    check('记录接口 200', hist.status === 200);
    check('3 个批次', (hist.data.items || []).length === 3, String((hist.data.items || []).length));
    const latest = (hist.data.items || [])[0];
    check('最新一批是全站', latest && latest.audience === 'all' && latest.count === 5);
    check('最新一批标题正确', latest && latest.title === '全站通知');
    check('已读 0/5', latest && latest.readCount === 0);
    check('记录里有内容全文', latest && latest.content === '本周五前提交策划案。');
    check('记录带发送人', latest && latest.sentByName === '内容管理员', latest && latest.sentByName);
    const single = (hist.data.items || []).find((b) => b.title === '剧本创作规范（对标方案模板）');
    check('指定批次接收人正确', single && single.count === 1 && single.recipients[0] === '初七');

    console.log('\n【6】已读回写');
    await call('bianju01', 'POST', '/api/notices/read', {});
    const hist2 = await call('admin', 'GET', '/api/notices/manual');
    const single2 = (hist2.data.items || []).find((b) => b.title === '剧本创作规范（对标方案模板）');
    check('看完后该批次已读 1/1', single2 && single2.readCount === 1, JSON.stringify(single2 && single2.readCount));

    console.log('\n【7】界面：发送页 + 编剧端铃铛');
    const { chromium } = require('playwright-core');
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));

    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await page.fill('#login-username', 'admin');
    await page.fill('#login-password', 'admin123');
    await page.click('#login-submit');
    await page.waitForSelector('.nav-item', { timeout: 15000 });
    check('侧边栏有「发送通知」', await page.locator('.nav-item[data-key="notices"]').count() === 1);
    await page.click('.nav-item[data-key="notices"]');
    await page.waitForSelector('#nt-content', { timeout: 15000 });
    await page.waitForTimeout(400);

    check('接收范围默认全站', await page.locator('input[name="nt-aud"][value="all"]').isChecked());
    check('指定编剧下拉默认禁用', await page.locator('#nt-writer').isDisabled());

    await page.click('#nt-tpl');
    const taVal = await page.locator('#nt-content').inputValue();
    check('插入模板后内容与固定格式完全一致', taVal === TEMPLATE, JSON.stringify(taVal.slice(0, 40)));
    const preview = await page.locator('#nt-preview').innerText();
    check('预览保留 8 行', preview.trim().split('\n').length === 8, JSON.stringify(preview));
    check('预览第一行是「一、对标方案」', preview.trim().split('\n')[0] === '一、对标方案');
    check('字数统计正确', (await page.locator('#nt-count').innerText()) === String(TEMPLATE.length));

    // 切到指定编剧，确认下拉可用
    await page.check('input[name="nt-aud"][value="one"]');
    check('选指定后下拉可用', !(await page.locator('#nt-writer').isDisabled()));
    await page.selectOption('#nt-writer', String(bj1.id));
    await page.fill('#nt-title', '剧本创作规范（对标方案模板）');
    await page.screenshot({ path: path.join(SHOTS, 'manual-notice-admin.png') });

    await page.click('#nt-send');
    await page.waitForSelector('#confirm-ok', { timeout: 8000 });
    const confirmText = await page.locator('.modal').innerText();
    check('确认弹窗点名接收人', confirmText.includes('初七'), confirmText.replace(/\n/g, ' '));
    await page.click('#confirm-ok');
    await page.waitForTimeout(900);
    const toastText = await page.locator('.toast').first().innerText().catch(() => '');
    check('发送后提示人数', /1 位编剧/.test(toastText), toastText);
    const histRows = await page.locator('#nt-hist tr.nt-hist-row').count();
    check('最近发送列表刷新', histRows >= 3, String(histRows));
    check('发送页无 JS 报错', errs.length === 0, errs.join(' | '));

    // 编剧端
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const p2 = await ctx2.newPage();
    const errs2 = [];
    p2.on('pageerror', (e) => errs2.push(e.message));
    await p2.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await p2.fill('#login-username', 'bianju01');
    await p2.fill('#login-password', '123456');
    await p2.click('#login-submit');
    await p2.waitForSelector('#btn-notices', { timeout: 15000 });
    await p2.click('#btn-notices');
    await p2.waitForSelector('.np-manual', { timeout: 8000 });
    await p2.waitForTimeout(300);
    const npTitle = await p2.locator('.np-manual .np-title').first().innerText();
    check('铃铛里显示通知标题', npTitle === '剧本创作规范（对标方案模板）', npTitle);
    const npText = await p2.locator('.np-manual .np-text').first().innerText();
    check('面板预览保留换行', npText.includes('\n'), JSON.stringify(npText.slice(0, 40)));
    await p2.screenshot({ path: path.join(SHOTS, 'manual-notice-writer.png') });

    await p2.click('.np-manual');
    await p2.waitForSelector('.nt-read', { timeout: 8000 });
    const full = await p2.locator('.nt-read').innerText();
    check('全文 8 行不丢', full.trim().split('\n').length === 8, JSON.stringify(full));
    check('全文第一行正确', full.trim().split('\n')[0] === '一、对标方案');
    check('全文第二行正确（冒号/加号原样）', full.trim().split('\n')[1] === '原剧:剧名+故事简述');
    check('全文与发送内容一致', full.trim() === TEMPLATE);
    await p2.waitForTimeout(400);
    await p2.screenshot({ path: path.join(SHOTS, 'manual-notice-full.png') });
    check('编剧端无 JS 报错', errs2.length === 0, errs2.join(' | '));

    console.log('\n【8】发送历史点开看全文');
    await page.locator('#nt-hist tr.nt-hist-row', { hasText: '全站通知' }).first().click();
    await page.waitForSelector('.nt-read', { timeout: 8000 });
    const histFull = await page.locator('.nt-read').innerText();
    check('历史记录能看全文', histFull.includes('本周五前提交策划案。'), JSON.stringify(histFull.slice(0, 30)));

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
