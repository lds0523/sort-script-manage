'use strict';
/** 端到端验收：上传剧本 → 发放账号 → 编剧认领/交稿 → 管理员下载 */

const { chromium } = require('playwright-core');
const path = require('path');
const fs = require('fs');

const BASE = 'http://localhost:5178';
const SAMPLE = path.join(__dirname, '..', 'data', 'samples', '样章-都市甜宠.docx');
const DL_DIR = path.join(__dirname, '..', 'shots', 'downloads');
fs.mkdirSync(DL_DIR, { recursive: true });

const log = (s) => console.log('✓ ' + s);

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const login = async (u, p) => {
    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    if (await page.locator('#login-username').isVisible()) {
      await page.fill('#login-username', u);
      await page.fill('#login-password', p);
      await page.click('#login-submit');
    }
    await page.waitForSelector('.stat-card');
  };

  /* 1. 管理员登录并上传剧本 */
  await login('admin', 'admin123');
  await page.click('.tab[data-key="scripts"]');
  await page.waitForSelector('.cell-title');
  await page.click('#btn-new-script');
  await page.waitForSelector('#s-title');

  const title = '测试项目·总裁的替身新娘' + (Date.now() % 10000);
  await page.fill('#s-title', title);
  await page.selectOption('#s-type', 'AI真人剧');
  await page.selectOption('#s-genre', '甜宠');
  await page.fill('#s-tags', '都市 / 甜宠');
  await page.fill('#s-limit', '2');
  await page.fill('#s-remark', 'E2E 自动化测试创建');
  await page.setInputFiles('#s-file', SAMPLE);
  await page.waitForSelector('#s-file-preview .file-chip');
  await page.click('#s-save');
  await page.waitForSelector('.toast.success');
  await page.waitForTimeout(400);
  await page.fill('#f-keyword', title);
  await page.click('#f-search');
  await page.waitForTimeout(600);
  const rowText = await page.locator('#script-body tr').first().innerText();
  if (!rowText.includes(title)) throw new Error('新剧本未出现在列表中');
  log('管理员上传剧本成功：' + title);

  /* 2. 搜索功能：题材 + 认领人 */
  await page.fill('#f-keyword', '');
  await page.selectOption('#f-genre', '古装');
  await page.click('#f-search');
  await page.waitForTimeout(500);
  const genres = await page.locator('#script-body tr td:nth-child(3)').allInnerTexts();
  if (!genres.length || genres.some((g) => g.trim() !== '古装')) throw new Error('题材筛选异常：' + genres);
  log(`题材筛选正常（${genres.length} 条，全部为古装）`);

  await page.selectOption('#f-genre', '');
  await page.selectOption('#f-writer', { label: '初七' });
  await page.waitForTimeout(800);
  const claimers = await page.locator('#script-body tr td:nth-child(5)').allInnerTexts();
  if (!claimers.length || claimers.some((c) => !c.includes('初七'))) throw new Error('编剧筛选异常');
  log(`按编剧筛选正常（初七 ${claimers.length} 条）`);

  /* 3. 新增编剧账号 */
  await page.click('#f-reset');
  await page.click('.tab[data-key="writers"]');
  await page.waitForSelector('#w-body tr');
  await page.click('#w-new');
  await page.waitForSelector('#nw-name');
  const uname = 'e2e_writer';
  await page.fill('#nw-name', '测试编剧');
  await page.fill('#nw-username', uname);
  await page.fill('#nw-password', 'test123456');
  await page.fill('#nw-phone', '13900009999');
  await page.click('#nw-save');
  await page.waitForSelector('.toast.success');
  await page.waitForTimeout(500);
  const writersText = await page.locator('#w-body').innerText();
  if (!writersText.includes('测试编剧')) throw new Error('新编剧账号未创建');
  log('管理员发放编剧账号成功：' + uname + ' / test123456');
  await page.click('.modal-close');

  /* 4. 编剧登录 → 认领 → 交稿 */
  await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST' }));
  await login(uname, 'test123456');
  await page.click('.tab[data-key="hall"]');
  await page.waitForSelector('.cell-title');
  await page.fill('#f-keyword', title);
  await page.click('#f-search');
  await page.waitForTimeout(500);
  await page.locator('#script-body tr', { hasText: title }).first().locator('[data-act="claim"]').click();
  await page.waitForSelector('.toast.success');
  await page.waitForTimeout(500);
  const afterClaim = await page.locator('#script-body tr').first().innerText();
  if (!afterClaim.includes('1/2')) throw new Error('认领后计数异常：' + afterClaim);
  log('编剧认领成功，认领数 1/2');

  await page.click('.tab[data-key="mine"]');
  await page.waitForTimeout(600);
  await page.locator('#script-body tr', { hasText: title }).first().locator('[data-act="submit"]').click();
  await page.waitForSelector('#sub-note');
  await page.setInputFiles('#sub-file', SAMPLE);
  await page.waitForSelector('#sub-file-preview .file-chip');
  await page.fill('#sub-note', '第二版已按意见修改');
  await page.click('#sub-save');
  await page.waitForSelector('.toast.success');
  await page.waitForTimeout(600);
  const mineText = await page.locator('#script-body tr').first().innerText();
  if (!mineText.includes('待审核')) throw new Error('交稿后状态未变为待审核');
  log('编剧交稿成功，状态变为待审核');

  /* 5. 管理员查看交稿并下载 */
  await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST' }));
  await login('admin', 'admin123');
  await page.click('.tab[data-key="submissions"]');
  await page.waitForSelector('#sub-body .cell-title');
  const subs = await page.locator('#sub-body').innerText();
  if (!subs.includes(title) || !subs.includes('测试编剧')) throw new Error('交稿记录缺失');
  log('管理员在交稿记录中看到该稿件');

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#sub-body tr', { hasText: title }).locator('[data-download]').click(),
  ]);
  const file = path.join(DL_DIR, download.suggestedFilename());
  await download.saveAs(file);
  const size = fs.statSync(file).size;
  if (size < 500) throw new Error('下载文件异常');
  log(`管理员下载稿件成功：${download.suggestedFilename()}（${size} 字节）`);

  /* 6. 下载原始剧本 */
  await page.click('.tab[data-key="scripts"]');
  await page.waitForSelector('.cell-title');
  await page.fill('#f-keyword', title);
  await page.click('#f-search');
  await page.waitForTimeout(600);
  const [dl2] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#script-body tr', { hasText: title }).locator('[data-act="download"]').click(),
  ]);
  await dl2.saveAs(path.join(DL_DIR, dl2.suggestedFilename()));
  log('原始剧本下载成功：' + dl2.suggestedFilename());

  console.log('页面脚本错误:', errors.length ? errors : '无');

  /* 7. 清理本次测试产生的数据，避免污染演示库 */
  // 注意：剧本一旦被认领过就不允许删除（业务规则），这里只是尽力清理，
  // 删不掉的会在末尾提示用 tools/purge-test-data.js 离线清。
  const cleanup = await page.evaluate(async (t) => {
    const find = await api(`/api/scripts?keyword=${encodeURIComponent(t)}&pageSize=100`);
    let deleted = 0;
    let kept = 0;
    for (const s of find.items) {
      try {
        await api(`/api/scripts/${s.id}`, { method: 'DELETE' });
        deleted += 1;
      } catch {
        kept += 1;
      }
    }
    const ws = await api('/api/writers');
    const list = ws.items || ws;
    let writers = 0;
    for (const w of list) {
      if (String(w.username).startsWith('e2e_writer')) {
        await api(`/api/writers/${w.id}`, { method: 'DELETE' });
        writers += 1;
      }
    }
    return { total: find.items.length, deleted, kept, writers };
  }, title);
  log(
    `已清理测试数据：剧本 ${cleanup.deleted}/${cleanup.total} 条${
      cleanup.kept ? `（${cleanup.kept} 条因已认领按规则保留）` : ''
    } / 编剧账号 ${cleanup.writers} 个`,
  );

  await browser.close();
})().catch(async (e) => {
  console.error('✗ 测试失败:', e.message);
  process.exit(1);
});
