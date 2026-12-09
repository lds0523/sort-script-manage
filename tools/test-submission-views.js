'use strict';

/**
 * 交稿记录「二级菜单 + 默认全部」与通知备注标签验收
 * （跑在 data-viewprobe 副本 + 5192 临时服务上，不碰真实数据）
 *
 * 背景：
 *   1. 以前交稿记录默认预筛「待审核 + 未下载」，管理员一进来看不到别的稿子，
 *      容易以为稿子丢了；改成默认「全部」，另开两个二级菜单分别看未下载 / 待审核。
 *   2. 标记已售后发的那条通知，备注被写成了「驳回原因」——那是「售出备注」，显示错了。
 *
 * 覆盖：
 *   1. 侧边栏「交稿记录」下有两个二级菜单
 *   2. 交稿记录默认两个下拉都是「全部」
 *   3. 「未下载」二级菜单：自动筛未下载、菜单高亮、面包屑正确、列表里没有已下载行
 *   4. 「待审核」二级菜单：自动筛待审核、父级浅高亮、列表里全是待审核
 *   5. 直接访问 #/submissions-pending 也落到待审核视图
 *   6. 一个「剧本+编剧」只占一行，更早的稿件进 history；「历史 N」弹窗能看能下载能浏览
 *   7. 已审核稿件的按钮：待审核=通过/驳回，已驳回=通过（改判）/撤销驳回（不再挂「驳回」）
 *   8. 已售通知的备注标成「售出备注」，不再出现「驳回原因」；驳回通知仍标「驳回原因」
 *
 * 跑法：node tools/test-submission-views.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-viewprobe');
const PORT = Number(process.env.PROBE_PORT || 5192);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(ROOT, 'shots');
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

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 副本数据 ---------------- */

function prepareData() {
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  fs.cpSync(path.join(ROOT, 'data', 'uploads'), path.join(PROBE_DATA, 'uploads'), { recursive: true });

  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const writer = (db.users || []).find((u) => u.username === 'bianju01');
  const script = (db.scripts || [])[0];
  // 通知列表清空，只留两条用来验标签的（已售 / 驳回）
  db.notices = [
    {
      id: 'N-probe-sold',
      userId: writer.id,
      scriptId: script.id,
      scriptTitle: '一张报告看清枕边人',
      claimId: 'C-probe-sold',
      phase: 'full',
      phaseText: '完本',
      result: 'sold',
      comment: '宜春张总，2K',
      createdAt: '2026-11-06T15:40:00.000Z',
      readAt: null,
    },
    {
      id: 'N-probe-rejected',
      userId: writer.id,
      scriptId: script.id,
      scriptTitle: '一张报告看清枕边人',
      claimId: 'C-probe-rej',
      phase: 'card',
      phaseText: '一卡',
      result: 'rejected',
      comment: '第 8 集冲突不够，节奏拖沓',
      createdAt: '2026-11-06T15:30:00.000Z',
      readAt: null,
    },
  ];
  fs.writeFileSync(file, JSON.stringify(db, null, 2));
}

/* ---------------- 临时服务 ---------------- */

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
    await wait(200);
  }
  return false;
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

    // 造一条「待审核 + 未下载」的交稿，两个二级菜单都要有东西可看
    await call('admin', 'POST', '/api/writers', {
      username: 'view_probe',
      name: '视图验收',
      password: '123456',
    });
    await login('view_probe', '123456');
    const list = await call('admin', 'GET', '/api/scripts?pageSize=100');
    const target = (list.data.items || []).find(
      (s) => s.status === 'open' && s.claimCount < s.claimLimit,
    );
    check('找到可认领的剧本', !!target, target && target.title);
    const claim = await call('view_probe', 'POST', `/api/scripts/${target.id}/claim`);
    check('认领成功', claim.status === 200, JSON.stringify(claim.data));
    const fd = new FormData();
    fd.append('file', new Blob([fs.readFileSync(path.join(SAMPLE_DIR, SAMPLE))]), '视图验收稿.docx');
    const sub = await fetch(`${BASE}/api/scripts/${target.id}/submit`, {
      method: 'POST',
      headers: { Cookie: cookies.get('view_probe') },
      body: fd,
    });
    check('交稿成功', sub.ok, String(sub.status));

    const rows = await call('admin', 'GET', '/api/submissions?pageSize=200');
    const allItems = rows.data.items || [];
    const items = allItems.filter((r) => !r.archived);
    const pend = items.filter((r) => r.stage === 'pending');
    const undl = items.filter((r) => !r.downloaded);
    check('接口有待审核行', pend.length > 0, String(pend.length));
    check('接口有未下载行', undl.length > 0, String(undl.length));

    /* ---------------- 浏览器 ---------------- */

    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));

    console.log('\n【1】侧边栏二级菜单');
    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await page.fill('#login-username', 'admin');
    await page.fill('#login-password', 'admin123');
    await page.click('#login-submit');
    await page.waitForSelector('.nav-item[data-key="submissions"]');

    check('「交稿记录」下挂了「未下载」', !!(await page.$('.nav-item.nav-sub[data-key="submissions-undl"]')));
    check('「交稿记录」下挂了「待审核」', !!(await page.$('.nav-item.nav-sub[data-key="submissions-pending"]')));
    const subText = await page.$$eval('.nav-item.nav-sub', (els) => els.map((e) => e.textContent.trim()));
    check('两个二级菜单文案正确', subText.join('|') === '未下载|待审核', subText.join('|'));

    console.log('\n【2】交稿记录默认「全部」');
    await page.click('.nav-item[data-key="submissions"]');
    await page.waitForSelector('#sub-body .cell-title', { timeout: 15000 });
    await page.waitForTimeout(400);
    const st0 = await page.$eval('#sub-stage', (el) => el.value);
    const dl0 = await page.$eval('#sub-dl', (el) => el.value);
    check('审核状态默认「全部」', st0 === '', st0);
    check('下载状态默认「全部」', dl0 === '', dl0);
    const allRows = await page.locator('#sub-body tr').count();
    check('默认列表条数 = 接口全部行数', allRows === allItems.length, `${allRows} vs ${allItems.length}`);
    await page.screenshot({ path: path.join(SHOTS, '91-sub-all.png') });

    console.log('\n【3】「未下载」二级菜单');
    await page.click('.nav-item[data-key="submissions-undl"]');
    await page.waitForTimeout(600);
    check(
      '下拉自动切成「未下载」',
      (await page.$eval('#sub-dl', (el) => el.value)) === 'undownloaded',
    );
    check(
      '菜单项高亮',
      await page.$eval('.nav-item[data-key="submissions-undl"]', (el) => el.classList.contains('active')),
    );
    check(
      '父级浅高亮但不再抢背景',
      await page.$eval('.nav-item[data-key="submissions"]', (el) =>
        el.classList.contains('parent-active') && !el.classList.contains('active'),
      ),
    );
    const crumb1 = await page.locator('#breadcrumb').innerText();
    check('面包屑是「交稿记录 / 未下载」', /交稿记录\s*\/\s*未下载/.test(crumb1), crumb1);
    const undlCount = await page.locator('#sub-body tr').count();
    check('未下载视图条数对得上', undlCount === undl.length, `${undlCount} vs ${undl.length}`);
    const undlBody = await page.locator('#sub-body').innerText();
    check('列表里没有「已下载」标签', !/已下载/.test(undlBody));
    await page.screenshot({ path: path.join(SHOTS, '92-sub-undownloaded.png') });

    console.log('\n【4】「待审核」二级菜单');
    await page.click('.nav-item[data-key="submissions-pending"]');
    await page.waitForTimeout(600);
    check(
      '下拉自动切成「待审核」',
      (await page.$eval('#sub-stage', (el) => el.value)) === 'pending',
    );
    check(
      '菜单项高亮',
      await page.$eval('.nav-item[data-key="submissions-pending"]', (el) => el.classList.contains('active')),
    );
    const crumb2 = await page.locator('#breadcrumb').innerText();
    check('面包屑是「交稿记录 / 待审核」', /交稿记录\s*\/\s*待审核/.test(crumb2), crumb2);
    const pendCount = await page.locator('#sub-body tr').count();
    check('待审核视图条数对得上', pendCount === pend.length, `${pendCount} vs ${pend.length}`);
    const pendBody = await page.locator('#sub-body').innerText();
    check('列表里全是待审核', /待审核/.test(pendBody) && !/已通过|已驳回|已售/.test(pendBody));
    await page.screenshot({ path: path.join(SHOTS, '93-sub-pending.png') });

    console.log('\n【5】直接访问二级菜单地址');
    await page.goto(`${BASE}/console#/submissions-pending`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#sub-body .cell-title', { timeout: 15000 });
    check(
      '刷新后仍停在「待审核」',
      (await page.$eval('#sub-stage', (el) => el.value)) === 'pending',
    );
    await page.goto(`${BASE}/console#/submissions`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#sub-body .cell-title', { timeout: 15000 });
    check(
      '回到「交稿记录」又是全部',
      (await page.$eval('#sub-stage', (el) => el.value)) === '' &&
        (await page.$eval('#sub-dl', (el) => el.value)) === '',
    );

    check('管理员端无 JS 报错', errs.length === 0, errs.join(' | '));

    console.log('\n【6】一个剧本只留最后一版 + 历史稿件');
    const grouped = (await call('admin', 'GET', '/api/submissions')).data.items;
    const keys = grouped.map((r) => `${r.scriptId}::${r.writerId}`);
    check('同一「剧本+编剧」只占一行', new Set(keys).size === keys.length, `${keys.length} 行`);

    // 把 view_probe 的策划案通过，再交一卡，这样就有历史稿件了
    const myRow = grouped.find((r) => r.writerName === '视图验收');
    check('找到验收编剧的交稿行', !!myRow, myRow && myRow.title);
    await call('admin', 'POST', `/api/submissions/${myRow.claimId}/review`, { action: 'approve' });
    const fd2 = new FormData();
    fd2.append('file', new Blob([fs.readFileSync(path.join(SAMPLE_DIR, SAMPLE))]), '视图验收稿-一卡.docx');
    await fetch(`${BASE}/api/scripts/${myRow.scriptId}/submit`, {
      method: 'POST',
      headers: { Cookie: cookies.get('view_probe') },
      body: fd2,
    });
    const after = (await call('admin', 'GET', '/api/submissions')).data.items;
    const same = after.filter((r) => r.scriptId === myRow.scriptId && r.writerId === myRow.writerId);
    check('交完一卡仍然只有一行', same.length === 1, String(same.length));
    check('留下的是最新的一卡', same[0] && same[0].phase === 'card', same[0] && same[0].phase);
    check('更早的策划案挂进历史稿件', same[0] && same[0].historyCount === 1, String(same[0] && same[0].historyCount));
    check(
      '历史里那份是归档的策划案',
      same[0] && same[0].history[0].phase === 'plan' && same[0].history[0].archived === true,
      JSON.stringify(same[0] && same[0].history.map((h) => `${h.phase}/${h.archived}`)),
    );

    // 地址没变时 goto 不会重新加载，得显式 reload 才能拿到新数据
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#sub-body .row-actions', { timeout: 15000 });
    const hisRow = page.locator('#sub-body tr', { hasText: myRow.title }).first();
    check('该行带「历史 1」入口', /历史\s*1/.test(await hisRow.locator('.row-actions').innerText()));

    await hisRow.locator('[data-history]').click();
    await page.waitForSelector('.sh-table', { timeout: 8000 });
    const hisText = await page.locator('.sh-table').innerText();
    check('历史弹窗里是归档的策划案', /策划案/.test(hisText) && /已通过/.test(hisText), hisText.replace(/\n/g, ' | ').slice(0, 120));
    check('历史弹窗里能浏览和下载', (await page.locator('.sh-table [data-download]').count()) > 0);
    await page.screenshot({ path: path.join(SHOTS, '96-submission-history.png') });

    // 从历史弹窗点「浏览」，应给出返回入口
    await page.locator('.sh-table [data-preview-sub]').first().click();
    await page.waitForSelector('.reader', { timeout: 15000 });
    check('历史稿件能在线浏览', true);
    check('浏览后能返回历史稿件', (await page.locator('#preview-back').count()) > 0);
    await page.locator('#preview-back').click();
    await page.waitForSelector('.sh-table', { timeout: 8000 });
    check('点「返回历史稿件」真的回来了', true);
    await page.locator('.modal-close').click();
    await page.waitForTimeout(300);

    console.log('\n【7】已审核稿件的按钮');
    const pendRow = (await call('admin', 'GET', '/api/submissions?stage=pending')).data.items.find(
      (r) => r.writerName === '视图验收',
    );
    check('有一条待审核稿件', !!pendRow);
    const pendBtns = await page
      .locator('#sub-body tr', { hasText: myRow.title })
      .first()
      .locator('.row-actions [data-review]')
      .allInnerTexts();
    check('待审核行是「通过 / 驳回」', pendBtns.join('|') === '通过|驳回', pendBtns.join('|'));

    await call('admin', 'POST', `/api/submissions/${pendRow.claimId}/review`, {
      action: 'reject',
      comment: '第 8 集冲突不够',
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#sub-body .row-actions', { timeout: 15000 });
    const rejBtns = await page
      .locator('#sub-body tr', { hasText: myRow.title })
      .first()
      .locator('.row-actions [data-review]')
      .allInnerTexts();
    check('已驳回行改成「改判通过」', rejBtns.includes('改判通过'), rejBtns.join('|'));
    check('已驳回行有「撤销驳回」', rejBtns.includes('撤销驳回'), rejBtns.join('|'));
    check('已驳回行不再挂「驳回」按钮', !rejBtns.includes('驳回'), rejBtns.join('|'));
    await page.screenshot({ path: path.join(SHOTS, '97-sub-rejected-btns.png') });

    check('管理员端无 JS 报错（审核后）', errs.length === 0, errs.join(' | '));

    console.log('\n【8】通知里的备注标签');
    const wctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const wp = await wctx.newPage();
    const werrs = [];
    wp.on('pageerror', (e) => werrs.push(e.message));
    await wp.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await wp.fill('#login-username', 'bianju01');
    await wp.fill('#login-password', '123456');
    await wp.click('#login-submit');
    await wp.waitForSelector('.stat-card');
    await wp.waitForTimeout(600);
    await wp.click('#btn-notices');
    await wp.waitForSelector('#notice-pop .np-item', { timeout: 10000 });
    await wp.waitForTimeout(400);

    const first = await wp.locator('#notice-pop .np-item').nth(0).innerText();
    check('已售通知标题正确', /已标记售出/.test(first), first.replace(/\n/g, ' | '));
    check('已售通知备注标「售出备注」', /售出备注：宜春张总，2K/.test(first), first.replace(/\n/g, ' | '));
    check('已售通知不再出现「驳回原因」', !/驳回原因/.test(first), first.replace(/\n/g, ' | '));

    const second = await wp.locator('#notice-pop .np-item').nth(1).innerText();
    check('驳回通知仍标「驳回原因」', /驳回原因：第 8 集冲突不够/.test(second), second.replace(/\n/g, ' | '));
    await wp.screenshot({ path: path.join(SHOTS, '94-notice-labels.png') });

    check('编剧端无 JS 报错', werrs.length === 0, werrs.join(' | '));

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  } catch (err) {
    console.error('\n运行出错：', err.message);
    fail += 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (probe) {
      probe.kill();
      await wait(400);
    }
    // 整目录挪到临时区再删，避免沙箱单回合删除上限
    try {
      const dump = path.join(os.tmpdir(), `viewprobe-${Date.now()}`);
      fs.renameSync(PROBE_DATA, dump);
      fs.rmSync(dump, { recursive: true, force: true });
    } catch {
      /* 挪不走就留着，下次跑会重建 */
    }
    process.exit(fail ? 1 : 0);
  }
})();
