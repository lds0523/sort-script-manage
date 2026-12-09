'use strict';

/**
 * 审稿流程界面验收：完本待审核 → 通过 → 标记已售 → 撤销售出 → 撤销审核
 *
 * 阶段流转上线后，「标记已售」只在**完本通过**之后才出现，
 * 所以脚本自己用接口造一条「完本 / 待审核」的稿件当靶子（标题带「验收·」，
 * 跑完可以 node tools/purge-test-data.js --apply 清掉）。
 *
 *   node tools/test-review-flow.js
 */

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const BASE = process.env.BASE || 'http://localhost:5178';
const API = BASE.replace('localhost', '127.0.0.1');
const SAMPLE = path.join(__dirname, '..', 'data', 'samples', '样章-都市甜宠.docx');
const TITLE = process.env.TITLE || `验收·审稿流程-${Date.now() % 100000}`;

/* ---------------- 接口小工具（造靶子 / 收尾恢复） ---------------- */

const jar = {};

async function loginApi(user, pass) {
  const r = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: user, password: pass }),
  });
  if (!r.ok) throw new Error(`登录失败 ${user}: ${r.status}`);
  jar[user] = r.headers.getSetCookie()[0].split(';')[0];
}

async function apiCall(user, method, url, body) {
  const init = { method, headers: { Cookie: jar[user] } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const r = await fetch(`${API}${url}`, init);
  let data = null;
  try {
    data = await r.json();
  } catch {
    data = null;
  }
  return { status: r.status, data };
}

async function submitOnce(writer, scriptId) {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(SAMPLE)]), '样章-都市甜宠.docx');
  fd.append('note', '验收稿件');
  return apiCall(writer, 'POST', `/api/scripts/${scriptId}/submit`, fd);
}

const WRITER_CANDIDATES = (process.env.WRITERS || 'bianju02,bianju01,bianju03,bianju04,bianju05,bianju06').split(
  ',',
);

/**
 * 认领时会校验「手头最多 5 本」，库跑久了 bianju02（三月）经常已经满额，
 * 硬写死账号就会在造靶子这一步 400。按候选顺序挑一个还有名额的编剧。
 */
async function claimWithAnyWriter(scriptId) {
  const errors = [];
  for (const w of WRITER_CANDIDATES) {
    try {
      await loginApi(w, '123456');
    } catch {
      errors.push(`${w}: 登录失败`);
      continue;
    }
    const r = await apiCall(w, 'POST', `/api/scripts/${scriptId}/claim`);
    if (r.status === 200) return w;
    errors.push(`${w}: ${r.status} ${(r.data && r.data.error) || ''}`.trim());
  }
  throw new Error(`没有可用编剧认领（${errors.join(' / ')}）`);
}

/**
 * 造一条「完本 / 待审核」的稿件：
 * 上传 → 认领 → 交策划案 → 通过 → 交一卡 → 通过 → 交二卡 → 通过 → 交完本（停在待审核）
 */
async function makeFullPendingFixture() {
  const fd = new FormData();
  fd.append('title', TITLE);
  fd.append('type', 'AI真人剧');
  fd.append('genre', '都市');
  fd.append('tags', '验收');
  fd.append('claimLimit', '1');
  fd.append('file', new Blob([fs.readFileSync(SAMPLE)]), `${TITLE}.docx`);
  const up = await apiCall('admin', 'POST', '/api/scripts', fd);
  if (up.status !== 200) throw new Error(`上传失败 ${up.status} ${JSON.stringify(up.data)}`);
  const id = up.data.script.id;

  const writer = await claimWithAnyWriter(id);
  console.log(`认领编剧：${writer}`);

  for (const phase of ['策划案', '一卡', '二卡']) {
    const sub = await submitOnce(writer, id);
    if (sub.status !== 200) throw new Error(`交${phase}失败 ${sub.status}`);
    const claimId = sub.data.script.myClaim.id;
    const rv = await apiCall('admin', 'POST', `/api/submissions/${claimId}/review`, {
      action: 'approve',
    });
    if (rv.status !== 200) throw new Error(`通过${phase}失败 ${rv.status}`);
  }

  const last = await submitOnce(writer, id);
  if (last.status !== 200) throw new Error(`交完本失败 ${last.status}`);
  return { id, claimId: last.data.script.myClaim.id, writer };
}

/* ---------------- 主流程 ---------------- */

(async () => {
  await loginApi('admin', 'admin123');
  const fixture = await makeFullPendingFixture();
  console.log(`靶子已就绪：${TITLE}（完本 / 待审核）`);

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1560, height: 940 }, deviceScaleFactor: 2 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  const login = async (u, p) => {
    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    if (await page.locator('#login-username').isVisible()) {
      await page.fill('#login-username', u);
      await page.fill('#login-password', p);
      await page.click('#login-submit');
    }
    await page.waitForSelector('.stat-card', { timeout: 15000 });
  };
  const rowOf = () => page.locator('#sub-body tr', { hasText: TITLE }).first();
  const stageOf = async () =>
    (await rowOf().locator('.tag[class*="tag-"]:not(.tag-outline)').first().textContent())?.trim();
  const actionsOf = async () =>
    (await rowOf().locator('.row-actions .btn-link').allTextContents()).map((t) => t.trim());
  const isSoldRow = async () => (await rowOf().getAttribute('class'))?.includes('row-sold');

  await login('admin', 'admin123');
  await page.click('.nav-item[data-key="submissions"]');
  await page.waitForSelector('#sub-body .row-actions', { timeout: 15000 });
  // 交稿记录默认是「待审核 + 未下载」，这里要审的是刚造出来的那条，两个筛选都切成全部，
  // 否则审核通过后状态一变，行就被筛掉了
  await page.selectOption('#sub-stage', '');
  await page.selectOption('#sub-dl', '');
  await page.waitForTimeout(400);

  console.log('初始状态:', await stageOf(), '| 操作:', (await actionsOf()).join('/'));

  // ---- 1. 审核通过（完本通过 = 整本已通过）----
  await rowOf().locator('[data-review="approve"]').click();
  await page.waitForSelector('#rv-comment');
  await page.fill('#rv-comment', '节奏和冲突都到位，可以进入售出流程');
  await page.click('#rv-ok');
  await page.waitForTimeout(900);
  console.log('审核通过后:', await stageOf(), '| 操作:', (await actionsOf()).join('/'));

  // ---- 2. 标记已售 ----
  await rowOf().locator('[data-review="sold"]').click();
  await page.waitForSelector('#rv-comment');
  await page.fill('#rv-comment', '已售予红果短剧，保底 0.3 万');
  await page.click('#rv-ok');
  await page.waitForTimeout(900);
  console.log('标记已售后:', await stageOf(), '| 已售行红底:', await isSoldRow(), '| 操作:', (await actionsOf()).join('/'));
  await page.screenshot({ path: 'shots/37-flow-sold.png' });

  // ---- 3. 已售不能重新交稿（编剧端）----
  await page.click('#sidebar-user');
  await page.waitForSelector('#btn-logout');
  await page.click('#btn-logout');
  await page.waitForTimeout(800);
  await login(fixture.writer, '123456');
  await page.click('.nav-item[data-key="mine"]');
  await page.waitForSelector('#script-body .row-actions', { timeout: 15000 });
  await page.waitForTimeout(600);
  const writerRow = page.locator('#script-body tr', { hasText: TITLE }).first();
  const writerStage = (await writerRow.locator('.tag[class*="tag-"]:not(.tag-outline)').first().textContent())?.trim();
  const writerActions = (await writerRow.locator('.row-actions .btn-link').allTextContents()).map((t) => t.trim());
  const soldDisabled = await writerRow.locator('.btn-link.muted', { hasText: '已售出' }).count();
  console.log('编剧端看到:', writerStage, '| 操作:', writerActions.join('/'), '| 已售出禁用按钮:', soldDisabled > 0);
  await page.screenshot({ path: 'shots/38-writer-sold.png' });

  // ---- 4. 恢复数据：撤销售出 → 撤销审核，回到「待审核」 ----
  for (let i = 0; i < 3; i += 1) {
    const r = await apiCall('admin', 'POST', `/api/submissions/${fixture.claimId}/review`, {
      action: 'reset',
    });
    if (r.status !== 200) break;
    const now = await apiCall('admin', 'GET', '/api/submissions');
    const row = (now.data.items || []).find((x) => x.claimId === fixture.claimId);
    if (row && row.stage === 'pending') break;
  }
  const final = await apiCall('admin', 'GET', '/api/submissions');
  const row = (final.data.items || []).find((x) => x.claimId === fixture.claimId);
  console.log('恢复后（接口）:', row ? `${row.stage} ${row.stageText}` : '找不到记录');

  console.log('页面错误:', errs.length ? errs.join(' | ') : '无');
  await browser.close();
})();
