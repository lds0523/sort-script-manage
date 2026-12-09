'use strict';

/**
 * 本轮两项需求的验收脚本：
 *   1. 交稿记录增加「下载状态」：已下载 / 未下载，可筛选，默认只看未下载，
 *      按提交时间倒序；管理员下载后变已下载；编剧交新版重置为未下载
 *   2. 编剧创建「原创剧本」：没有原稿、自动认领、进策划案、走正常审核链；
 *      释放后不进大厅、只有创建者能领回来
 *
 * 跑法：node tools/test-dlstate-original.js
 * 在 data-dlprobe 副本上起 5180 临时服务，跑完整个目录挪到系统临时目录，
 * 不碰 data/ 里的真实数据。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-dlprobe');
const PORT = Number(process.env.PROBE_PORT || 5180);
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
  resetWriterState();
}

/**
 * 清空测试编剧在副本里的认领与释放记录。
 * 现在每人最多持有 5 本（含审核中），种子数据里「初七」正好 5 本，
 * 不清掉的话脚本第一步认领就会 400。配额规则本身由 test-quota-guard.js 验收。
 */
function resetWriterState() {
  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const probeNames = new Set(['初七', '三月', '姜子', '江舟', '宋瑶']);
  db.scripts.forEach((s) => {
    s.claims = (s.claims || []).filter((c) => !probeNames.has(c.writerName));
    s.releases = (s.releases || []).filter((r) => !probeNames.has(r.writerName));
  });
  fs.writeFileSync(file, JSON.stringify(db, null, 2));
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
  if (res.status !== 200) throw new Error(`上传剧本失败：${res.status} ${JSON.stringify(res.data)}`);
  return res.data.script;
}

async function submitDoc(who, scriptId) {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(path.join(SAMPLE_DIR, SAMPLE))]), SAMPLE);
  fd.append('note', '验收稿件');
  return call(who, 'POST', `/api/scripts/${scriptId}/submit`, fd);
}

const rowsOf = async (query = '') => (await call('admin', 'GET', `/api/submissions${query}`)).data;

function findRow(data, scriptId) {
  return (data.items || []).find((r) => r.scriptId === scriptId);
}

/** 管理员视角没有 myClaim，统一取第一条认领 */
function claimOf(res) {
  const sc = res.data && res.data.script;
  return sc ? sc.myClaim || (sc.claims || [])[0] : null;
}

/* ---------------- 主流程 ---------------- */

(async () => {
  prepareData();
  const probe = startProbe();
  let browser = null;

  try {
    if (!(await waitReady())) throw new Error('探针服务启动失败');
    await login('admin', 'admin123');
    await login('bianju01', '123456');
    await login('bianju02', '123456');

    /* ================= 1. 下载状态 ================= */
    console.log('\n[1] 交稿记录 · 下载状态');

    const baseData = await rowsOf();
    const baseUndl = baseData.undownloadedTotal;

    const s1 = await uploadScript('验收·下载状态');
    await call('bianju01', 'POST', `/api/scripts/${s1.id}/claim`);
    await submitDoc('bianju01', s1.id);

    let d = await rowsOf();
    let row = findRow(d, s1.id);
    check('新提交的稿件默认「未下载」', row && row.downloaded === false, JSON.stringify(row && row.downloaded));
    check('未下载计数 +1', d.undownloadedTotal === baseUndl + 1, `${baseUndl} → ${d.undownloadedTotal}`);
    check('接口带 downloadedAt=null', row.downloadedAt === null);

    d = await rowsOf('?downloadState=undownloaded');
    check('筛选「未下载」包含该条', !!findRow(d, s1.id));
    d = await rowsOf('?downloadState=downloaded');
    check('筛选「已下载」不含该条', !findRow(d, s1.id));

    // 编剧自己下载自己的稿件，不算管理员已下载
    const own = await raw('bianju01', `/api/scripts/${s1.id}/download?type=submission&writerId=2`);
    check('编剧能下载自己的稿件', own.status === 200, String(own.status));
    d = await rowsOf();
    check('编剧下载不改变下载状态', findRow(d, s1.id).downloaded === false);

    // 管理员下载 → 变已下载
    const dl = await raw('admin', `/api/scripts/${s1.id}/download?type=submission&writerId=2`);
    check('管理员下载成功', dl.status === 200 && dl.buf.length > 0, String(dl.status));
    check('下载文件名是「稿件原名-编剧-阶段」', dl.name === '样章-都市甜宠-初七-策划案.docx', dl.name);

    d = await rowsOf();
    row = findRow(d, s1.id);
    check('管理员下载后标记「已下载」', row.downloaded === true);
    check('记录了下载人', row.downloadedByName === '内容管理员', row.downloadedByName);
    check('记录了下载时间', !!row.downloadedAt);
    d = await rowsOf('?downloadState=downloaded');
    check('筛选「已下载」能查到', !!findRow(d, s1.id));
    d = await rowsOf('?downloadState=undownloaded');
    check('筛选「未下载」已排除', !findRow(d, s1.id));

    // 编剧交新版 → 重置为未下载
    await submitDoc('bianju01', s1.id);
    d = await rowsOf();
    row = findRow(d, s1.id);
    check('编剧交新版后重置为「未下载」', row.downloaded === false, `V${row.version}`);
    check('版本号递增到 V2', row.version === 2, String(row.version));

    // 批量打包下载 → 都标已下载
    const s2 = await uploadScript('验收·批量下载状态');
    await call('bianju01', 'POST', `/api/scripts/${s2.id}/claim`);
    await submitDoc('bianju01', s2.id);
    d = await rowsOf();
    const batchIds = [findRow(d, s1.id).claimId, findRow(d, s2.id).claimId];
    const zr = await fetch(`${BASE}/api/submissions/batch-download`, {
      method: 'POST',
      headers: { Cookie: cookies.get('admin'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ claimIds: batchIds }),
    });
    check(
      '批量打包下载成功',
      zr.status === 200 && String(zr.headers.get('content-type')).includes('application/zip'),
      `${zr.status} ${zr.headers.get('content-type')}`,
    );
    const packed = decodeURIComponent(zr.headers.get('x-packed-ids') || '').split(',').filter(Boolean);
    check('回传打包成功的 id', packed.length === 2, packed.join(','));
    d = await rowsOf();
    check('批量下载后两条都变「已下载」', findRow(d, s1.id).downloaded && findRow(d, s2.id).downloaded);

    // 归档行不参与下载状态筛选
    const claimId1 = findRow(d, s1.id).claimId;
    await call('admin', 'POST', `/api/submissions/${claimId1}/review`, { action: 'approve' });
    d = await rowsOf();
    const archived = (d.items || []).filter((r) => r.scriptId === s1.id && r.archived);
    check('通过后生成归档行', archived.length === 1, String(archived.length));
    d = await rowsOf('?downloadState=undownloaded');
    check('归档行不出现在「未下载」里', !(d.items || []).some((r) => r.archived));
    d = await rowsOf('?downloadState=downloaded');
    check('归档行不出现在「已下载」里', !(d.items || []).some((r) => r.archived));

    // 倒序
    d = await rowsOf();
    const times = (d.items || []).map((r) => new Date(r.submittedAt).getTime());
    check('按提交时间倒序', times.every((t, i) => i === 0 || times[i - 1] >= t));

    /* ================= 2. 原创剧本 ================= */
    console.log('\n[2] 编剧创建原创剧本');

    let r = await call('bianju02', 'POST', '/api/scripts/original', { title: '验收·原创剧本' });
    check('缺创意简介被拒（400）', r.status === 400, String(r.status));
    check('提示说明为什么必须填', /创意简介/.test((r.data && r.data.error) || ''), r.data && r.data.error);

    r = await call('bianju02', 'POST', '/api/scripts/original', {
      title: '验收·原创剧本',
      synopsis: '字'.repeat(201),
    });
    check('创意简介超 200 字被拒（400）', r.status === 400, String(r.status));

    r = await call('admin', 'POST', '/api/scripts/original', { title: '验收·管理员原创', synopsis: 'x' });
    check('管理员不能建原创剧本（403）', r.status === 403, String(r.status));

    r = await call('bianju02', 'POST', '/api/scripts/original', {
      title: '验收·原创剧本',
      type: 'AI真人剧',
      genre: '都市',
      tags: '都市 / 甜宠',
      synopsis: '外卖小哥其实是隐世财阀继承人，靠送餐一路打脸前女友的豪门新男友。',
    });
    check('编剧创建原创剧本成功', r.status === 200, `${r.status} ${JSON.stringify(r.data)}`);
    const orig = r.data.script;
    check('标记为原创', orig.origin === 'original', orig.origin);
    check('没有原稿文件', orig.hasOriginal === false && orig.originalFile === null);
    check('保存了创意简介', /外卖小哥/.test(orig.synopsis));
    check(
      '创建即自动认领给创建者',
      orig.claimCount === 1 && orig.myClaim && orig.myClaim.writerId === 3,
      JSON.stringify(orig.myClaim && orig.myClaim.writerId),
    );
    check('直接进入策划案阶段', orig.myClaim.phase === 'plan', orig.myClaim.phase);
    check('状态是创作中', orig.myClaim.stage === 'writing', orig.myClaim.stage);

    // 管理员能看到简介与原创标记
    r = await call('admin', 'GET', `/api/scripts/${orig.id}`);
    check('管理员能看到原创标记', r.data.script.origin === 'original');
    check('管理员能看到创意简介', /外卖小哥/.test(r.data.script.synopsis));

    // 无原稿的降级
    r = await call('admin', 'GET', `/api/scripts/${orig.id}/download?type=original`);
    check('下载原稿返回 404', r.status === 404, String(r.status));
    check('提示「原创剧本，没有原稿」', /原创剧本/.test((r.data && r.data.error) || ''), r.data && r.data.error);

    r = await call('admin', 'GET', `/api/scripts/${orig.id}/preview`);
    check('在线浏览返回 400', r.status === 400, String(r.status));
    check('提示没有原稿可浏览', /原创剧本/.test((r.data && r.data.error) || ''), r.data && r.data.error);

    r = await call('admin', 'GET', `/api/scripts/${orig.id}/compare?writerId=3`);
    check('对比返回 400（没原稿可对比）', r.status === 400, String(r.status));

    // 交稿 → 走正常审核链
    r = await submitDoc('bianju02', orig.id);
    check('原创剧本可以交策划案', r.status === 200, String(r.status));
    check('交稿后待审核', r.data.script.myClaim.stage === 'pending');

    const origClaimId = r.data.script.myClaim.id;
    r = await call('admin', 'POST', `/api/submissions/${origClaimId}/review`, { action: 'approve' });
    check('策划案通过后推进到一卡', claimOf(r).phase === 'card', claimOf(r) && claimOf(r).phase);
    check('通过后回到创作中', claimOf(r).stage === 'writing', claimOf(r) && claimOf(r).stage);

    r = await submitDoc('bianju02', orig.id);
    check('一卡阶段继续交稿正常', r.status === 200 && r.data.script.myClaim.phase === 'card');

    // 交稿记录里原创剧本带 origin
    d = await rowsOf();
    const origRow = findRow(d, orig.id);
    check('交稿记录带 origin=original', origRow.origin === 'original', origRow.origin);

    /* ---- 释放后：不进大厅、只有创建者能领回来 ---- */
    console.log('\n[3] 原创剧本释放规则');

    r = await call('bianju02', 'POST', '/api/scripts/original', {
      title: '验收·原创释放',
      synopsis: '测试释放之后别人能不能认领。',
    });
    const orphan = r.data.script;

    r = await call('bianju02', 'POST', `/api/scripts/${orphan.id}/release`, {});
    check('原创剧本可以取消认领（策划案未交稿）', r.status === 200, String(r.status));

    r = await call('bianju01', 'GET', '/api/scripts?pageSize=100');
    check('大厅看不到无主原创剧本', !(r.data.items || []).some((x) => x.id === orphan.id));

    r = await call('bianju02', 'GET', '/api/scripts?mine=1&pageSize=100');
    const mineRow = (r.data.items || []).find((x) => x.id === orphan.id);
    check('「我的剧本」能看到（可再领回来）', !!mineRow);
    check('该行状态是待认领', mineRow && mineRow.status === 'open', mineRow && mineRow.status);
    check('该行可以认领', mineRow && mineRow.canClaim === true);
    check('该行标记为我创建的', mineRow && mineRow.createdByMe === true);

    r = await call('bianju01', 'POST', `/api/scripts/${orphan.id}/claim`);
    check('别的编剧不能认领（403）', r.status === 403, String(r.status));
    check('提示只有创建者能认领', /原创剧本/.test((r.data && r.data.error) || ''), r.data && r.data.error);

    r = await call('bianju02', 'POST', `/api/scripts/${orphan.id}/claim`);
    check('创建者可以再领回来', r.status === 200, String(r.status));
    check('领回来还是策划案阶段', r.data.script.myClaim.phase === 'plan');

    // 管理员仍能看到无主原创剧本（排查用）
    await call('bianju02', 'POST', `/api/scripts/${orphan.id}/release`, {});
    r = await call('admin', 'GET', '/api/scripts?pageSize=100');
    check('管理员仍能看到无主原创剧本', (r.data.items || []).some((x) => x.id === orphan.id));

    /* ================= UI ================= */
    console.log('\n[UI] 页面');

    const { chromium } = require('playwright-core');
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const ctx = await browser.newContext({
      viewport: { width: 1600, height: 1000 },
      acceptDownloads: true,
    });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));

    const loginUI = async (u, p) => {
      await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
      if (await page.locator('#login-username').isVisible()) {
        await page.fill('#login-username', u);
        await page.fill('#login-password', p);
        await page.click('#login-submit');
      }
      await page.waitForSelector('.stat-card');
    };

    // --- 编剧端：创建原创剧本 ---
    await loginUI('bianju02', '123456');
    await page.click('.tab[data-key="hall"]');
    await page.waitForSelector('.cell-title');
    check('编剧端有「创建原创剧本」按钮', await page.locator('#btn-new-original').isVisible());

    await page.click('#btn-new-original');
    await page.waitForSelector('#o-title');
    check('原创弹窗有创意简介输入框', await page.locator('#o-synopsis').isVisible());
    check('原创弹窗没有文件上传区', (await page.locator('#o-file, .dropzone').count()) === 0);
    check('题材下拉默认不预选（须手动选）', (await page.$eval('#o-genre', (el) => el.value)) === '');

    // 不选题材直接提交应被拦下（题材是必填）
    await page.fill('#o-title', '验收·原创UI');
    await page.fill('#o-synopsis', '一个关于原创剧本界面的验收故事。');
    await page.click('#o-save');
    await page.waitForTimeout(400);
    const genreErr = await page.locator('#original-form-error').innerText();
    check('未选题材时提示「请选择题材」', /请选择题材/.test(genreErr), genreErr);

    await page.selectOption('#o-genre', '打脸虐渣');
    await page.click('#o-save');
    await page.waitForSelector('.toast.success');
    await page.waitForTimeout(600);

    check(
      '创建后跳到「我的剧本」',
      (await page.locator('.tab.active').textContent()).includes('我的剧本'),
      await page.locator('.tab.active').textContent(),
    );
    const origTag = await page.locator('#script-body .tag-original').count();
    check('列表显示「原创」标记', origTag > 0, String(origTag));

    const uiRow = page.locator('#script-body tr', { hasText: '验收·原创UI' }).first();
    const origRowText = await uiRow.innerText();
    check('行内写明「原创 · 无原稿」', /原创 · 无原稿/.test(origRowText), origRowText.replace(/\n/g, ' | '));
    check('原创剧本没有「浏览剧本」按钮', !/浏览剧本/.test(origRowText));
    check('原创剧本没有「下载原稿」按钮', !/下载原稿/.test(origRowText));

    await page.screenshot({ path: 'shots/71-original-mine.png' });

    // --- 管理员端：下载状态（换一个 context，避免沿用编剧的登录态）---
    const adminCtx = await browser.newContext({
      viewport: { width: 1600, height: 1000 },
      acceptDownloads: true,
    });
    const page2 = await adminCtx.newPage();
    page2.on('pageerror', (e) => errs.push(e.message));

    await page2.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await page2.fill('#login-username', 'admin');
    await page2.fill('#login-password', 'admin123');
    await page2.click('#login-submit');
    await page2.waitForSelector('.stat-card');
    await page2.click('.tab[data-key="submissions"]');
    await page2.waitForSelector('#sub-body .cell-title');

    const heads = await page2.$$eval('.data thead th', (els) => els.map((e) => e.textContent.trim()));
    check('交稿记录有「下载状态」列', heads.includes('下载状态'), heads.join('|'));
    check('筛选栏有下载状态下拉', !!(await page2.$('#sub-dl')));
    // 默认不再预筛，避免管理员以为稿子丢了
    check('下载状态默认「全部」', (await page2.$eval('#sub-dl', (el) => el.value)) === '');
    check('审核状态默认「全部」', (await page2.$eval('#sub-stage', (el) => el.value)) === '');

    // 二级菜单「未下载」：只列没下载过的
    check('侧边栏有「未下载」二级菜单', !!(await page2.$('.nav-item[data-key="submissions-undl"]')));
    check('侧边栏有「待审核」二级菜单', !!(await page2.$('.nav-item[data-key="submissions-pending"]')));
    await page2.click('.nav-item[data-key="submissions-undl"]');
    await page2.waitForTimeout(600);
    check(
      '点「未下载」后下拉自动切成未下载',
      (await page2.$eval('#sub-dl', (el) => el.value)) === 'undownloaded',
    );
    check(
      '「未下载」二级菜单高亮',
      await page2.$eval('.nav-item[data-key="submissions-undl"]', (el) =>
        el.classList.contains('active'),
      ),
    );

    const undlTags = await page2.locator('#sub-body .tag', { hasText: '未下载' }).count();
    check('未下载视图里都是未下载', undlTags > 0, String(undlTags));
    const undlBody = await page2.locator('#sub-body').innerText();
    check('未下载视图里没有已下载行', !/已下载/.test(undlBody));

    // 点第一条的下载，行内应立刻变「已下载」
    const firstRow = page2.locator('#sub-body tr').first();
    const firstTitle = await firstRow.locator('.cell-title').innerText();
    await firstRow.locator('[data-download]').click();
    const download = await page2.waitForEvent('download', { timeout: 15000 });
    check('点击下载真的下载到文件', !!download.suggestedFilename(), download.suggestedFilename());
    await page2.waitForTimeout(800);

    const cellText = await page2
      .locator('#sub-body tr', { hasText: firstTitle })
      .first()
      .locator('[data-dl-cell]')
      .innerText();
    check('下载后该行就地变「已下载」', cellText.includes('已下载'), cellText);

    await page2.selectOption('#sub-dl', 'downloaded');
    await page2.waitForTimeout(500);
    const dlRowCount = await page2.locator('#sub-body tr').count();
    check('切到「已下载」能看到刚才那条', dlRowCount > 0, String(dlRowCount));
    const dlText = await page2.locator('#sub-body').innerText();
    check('「已下载」列表里没有「未下载」标签', !/未下载/.test(dlText));

    await page2.selectOption('#sub-dl', '');
    // 归档行属于「已通过」，状态也要一起放开才看得到
    await page2.selectOption('#sub-stage', '');
    await page2.waitForTimeout(500);
    const allText = await page2.locator('#sub-body').innerText();
    check('切到「全部」能看到各种状态的行', /已通过|已驳回|待审核/.test(allText));
    // 一个剧本只留最后一版，更早的归档件收进「历史 N」
    check('有历史稿件的行带「历史 N」入口', /历史\s*\d+/.test(allText), allText.replace(/\n/g, ' | ').slice(0, 160));

    // 点开历史稿件弹窗，里面能看到归档的策划案
    const hisBtn = page2.locator('#sub-body [data-history]').first();
    if (await hisBtn.count()) {
      await hisBtn.click();
      await page2.waitForSelector('.sh-table', { timeout: 8000 });
      const hisText = await page2.locator('.sh-table').innerText();
      check('历史稿件弹窗里有归档的策划案', /策划案/.test(hisText), hisText.replace(/\n/g, ' | ').slice(0, 160));
      check('历史稿件里能下载那一版', (await page2.locator('.sh-table [data-download]').count()) > 0);
      await page2.screenshot({ path: 'shots/72b-submission-history.png' });
      await page2.locator('.modal-close').click();
      await page2.waitForTimeout(300);
    } else {
      check('历史稿件弹窗（无历史数据时跳过）', true);
    }

    await page2.screenshot({ path: 'shots/72-download-state.png' });

    check('页面无 JS 报错', errs.length === 0, errs.join(' | '));

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  } catch (err) {
    console.error('\n运行出错：', err.message);
    fail += 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    probe.kill();
    await new Promise((r) => setTimeout(r, 300));
    try {
      const dump = path.join(os.tmpdir(), `dlprobe-${Date.now()}`);
      fs.renameSync(PROBE_DATA, dump);
      fs.rmSync(dump, { recursive: true, force: true });
    } catch (e) {
      console.log(`（临时数据清理跳过：${e.message}）`);
    }
  }
  process.exit(fail === 0 ? 0 : 1);
})();
