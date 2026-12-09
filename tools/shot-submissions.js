'use strict';

/**
 * 交稿记录新增能力的界面验收：
 *  - 剧本管理去掉「平台标准」列
 *  - 交稿记录支持编剧下拉、日期区间（今天 / 近 7 天 / 本月 / 全部）、只看待复核
 *  - 多选 + 全选 + 批量打包下载
 *
 *   node tools/shot-submissions.js
 */

const { chromium } = require('playwright-core');

const BASE = process.env.BASE || 'http://localhost:5178';

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({
    viewport: { width: 1560, height: 940 },
    deviceScaleFactor: 2,
    acceptDownloads: true,
  });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  const login = async (u, p) => {
    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await page.fill('#login-username', u);
    await page.fill('#login-password', p);
    await page.click('#login-submit');
    await page.waitForSelector('.stat-card', { timeout: 15000 });
  };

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

  // ---------- 剧本管理：平台标准列已移除 ----------
  await login('admin', 'admin123');
  await page.click('.nav-item[data-key="scripts"]');
  await page.waitForSelector('#script-body tr .cell-title', { timeout: 15000 });
  await page.waitForTimeout(400);

  const heads = await page.$$eval('.data thead th', (els) => els.map((e) => e.textContent.trim()));
  check('剧本管理不再有「平台标准」列', !heads.includes('平台标准'), heads.join(' | '));
  const colCount = await page.$eval('#script-body tr', (tr) => tr.children.length);
  check('表头与数据列数一致', colCount === heads.length, `${colCount} / ${heads.length}`);
  await page.screenshot({ path: 'shots/40-scripts-no-platform.png' });

  // 新增弹窗里也不再有平台标准
  await page.click('#btn-new-script');
  await page.waitForSelector('#s-title');
  const modalLabels = await page.$$eval('.modal label', (els) => els.map((e) => e.textContent.trim()));
  check('新增表单不再有「平台标准」', !modalLabels.some((l) => l.includes('平台标准')), modalLabels.join(' | '));
  await page.click('.modal [data-close]');
  await page.waitForTimeout(200);

  // ---------- 交稿记录 ----------
  await page.click('.nav-item[data-key="submissions"]');
  await page.waitForSelector('#sub-body tr', { timeout: 15000 });
  // 默认只看「待审核 + 未下载」，这个脚本要看全量，先切到全部
  await page.selectOption('#sub-stage', '');
  await page.selectOption('#sub-dl', '');
  await page.waitForSelector('#sub-body .row-actions', { timeout: 15000 });
  await page.waitForTimeout(400);

  const totalRows = await page.$$eval('#sub-body tr', (els) => els.length);
  check('交稿记录有数据', totalRows > 0, `${totalRows} 行`);
  check('有编剧筛选下拉', (await page.$('#sub-writer')) !== null);
  check('有日期区间输入', (await page.$('#sub-from')) !== null && (await page.$('#sub-to')) !== null);
  check('有批量下载按钮（默认禁用）', await page.$eval('#sub-batch', (b) => b.disabled));
  await page.screenshot({ path: 'shots/41-submissions-filters.png' });

  // 快捷：今天
  await page.click('.quick-range .chip[data-range="today"]');
  await page.waitForTimeout(300);
  const todayFrom = await page.$eval('#sub-from', (e) => e.value);
  const todayTo = await page.$eval('#sub-to', (e) => e.value);
  check('点「今天」自动填好日期区间', !!todayFrom && todayFrom === todayTo, `${todayFrom} ~ ${todayTo}`);
  const todayRows = await page.$$eval('#sub-body tr', (els) => els.length);
  const dayKeys = await page.$$eval('#sub-body tr td:nth-child(9)', (els) =>
    els.map((e) => e.textContent.trim().slice(0, 10)),
  );
  check(
    '「今天」只显示当天提交的稿件',
    todayRows > 0 && dayKeys.every((d) => d === todayFrom),
    `${todayRows} 行`,
  );
  await page.screenshot({ path: 'shots/42-submissions-today.png' });

  // 近 7 天
  await page.click('.quick-range .chip[data-range="7"]');
  await page.waitForTimeout(300);
  const weekRows = await page.$$eval('#sub-body tr', (els) => els.length);
  check('「近 7 天」行数不少于「今天」', weekRows >= todayRows, `${weekRows} >= ${todayRows}`);

  // 全部
  await page.click('.quick-range .chip[data-range="all"]');
  await page.waitForTimeout(300);
  const allRows = await page.$$eval('#sub-body tr', (els) => els.length);
  check('「全部」恢复完整列表', allRows === totalRows, `${allRows} / ${totalRows}`);

  // 按编剧筛选
  const writerOpts = await page.$$eval('#sub-writer option', (els) =>
    els.map((e) => ({ v: e.value, t: e.textContent.trim() })),
  );
  check('编剧下拉有编剧账号', writerOpts.length > 1, writerOpts.map((o) => o.t).join('、'));
  const pick = writerOpts[1];
  await page.selectOption('#sub-writer', pick.v);
  await page.waitForTimeout(300);
  const wRows = await page.$$eval('#sub-body tr td:nth-child(4)', (els) =>
    els.map((e) => e.textContent.trim()),
  );
  check(
    `按编剧「${pick.t}」筛选生效`,
    wRows.length > 0 && wRows.every((n) => n === pick.t),
    `${wRows.length} 行`,
  );
  await page.screenshot({ path: 'shots/43-submissions-by-writer.png' });

  // 多选 + 批量下载
  await page.selectOption('#sub-writer', '');
  await page.waitForTimeout(300);
  const boxes = await page.$$('#sub-body .sub-pick');
  check('每行都有勾选框', boxes.length === allRows, `${boxes.length} / ${allRows}`);
  await boxes[0].check();
  await boxes[1].check();
  await page.waitForTimeout(150);
  check('勾选后批量按钮可用', !(await page.$eval('#sub-batch', (b) => b.disabled)));
  check(
    '按钮显示已选数量',
    (await page.$eval('#sub-batch', (b) => b.textContent)).includes('2'),
    await page.$eval('#sub-batch', (b) => b.textContent.trim()),
  );

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 15000 }),
    page.click('#sub-batch'),
  ]);
  const fname = download.suggestedFilename();
  const savePath = require('path').join(require('os').tmpdir(), fname);
  await download.saveAs(savePath);
  const size = require('fs').statSync(savePath).size;
  check('批量下载得到 zip 文件', /\.zip$/i.test(fname) && size > 200, `${fname} · ${size} bytes`);

  // 全选
  await page.check('#sub-all');
  await page.waitForTimeout(200);
  // 注意：默认筛选是「未下载」，刚批量下载过的 2 条已变成「已下载」，
  // 重绘后会离开当前列表，所以这里按「当前渲染出的行数」比，而不是最初的 allRows
  const curRows = await page.$$eval('#sub-body tr', (els) => els.length);
  const checkedCount = await page.$$eval('#sub-body .sub-pick', (els) => els.filter((e) => e.checked).length);
  check('全选勾上当前全部结果', checkedCount === curRows, `${checkedCount} / ${curRows}`);
  await page.screenshot({ path: 'shots/44-submissions-batch.png' });
  await page.uncheck('#sub-all');
  await page.waitForTimeout(150);
  const unchecked = await page.$$eval('#sub-body .sub-pick', (els) => els.filter((e) => e.checked).length);
  check('取消全选清空勾选', unchecked === 0);

  // ---------- 编剧端：初审通过后可继续上传 ----------
  await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST' }));
  await login('bianju01', '123456');
  await page.click('.nav-item[data-key="mine"]');
  await page.waitForSelector('#script-body tr', { timeout: 15000 });
  await page.waitForTimeout(400);
  const mineTexts = await page.$$eval('#script-body tr', (trs) =>
    trs.map((tr) => ({
      stage: tr.querySelector('.tag[class*="tag-"]:not(.tag-outline)')?.textContent.trim(),
      acts: [...tr.querySelectorAll('.row-actions .btn-link')].map((b) => b.textContent.trim()),
    })),
  );
  const approvedRow = mineTexts.find((r) => r.stage === '已通过');
  check(
    '已通过的剧本显示「继续上传」',
    !approvedRow || approvedRow.acts.includes('继续上传'),
    approvedRow ? approvedRow.acts.join('/') : '无已通过剧本',
  );
  await page.screenshot({ path: 'shots/45-writer-continue-upload.png' });

  check('页面无 JS 报错', errs.length === 0, errs.join(' | '));

  await browser.close();
  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('执行出错：', e);
  process.exit(1);
});
