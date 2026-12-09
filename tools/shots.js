'use strict';
/** 视觉验收脚本：登录 → 截图各页面（仅开发使用） */

const { chromium } = require('playwright-core');
const path = require('path');

const OUT = path.join(__dirname, '..', 'shots');
const BASE = 'http://localhost:5178';

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });

  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.message}`));

  // 登录页
  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await page.screenshot({ path: path.join(OUT, '01-login.png') });

  // 管理员登录
  await page.fill('#login-username', 'admin');
  await page.fill('#login-password', 'admin123');
  await page.click('#login-submit');
  await page.waitForSelector('.stat-card');
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, '02-overview.png') });

  await page.click('.tab[data-key="scripts"]');
  await page.waitForSelector('.cell-title');
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, '03-scripts.png') });
  await page.evaluate(() => { document.querySelector('.content').scrollTop = 99999; });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '03c-pager.png') });
  await page.evaluate(() => { document.querySelector('.content').scrollTop = 0; });

  // 详情抽屉
  await page.click('.cell-title');
  await page.waitForSelector('.drawer');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '04-drawer.png') });
  await page.keyboard.press('Escape');

  // 新增剧本弹窗
  await page.click('#btn-new-script');
  await page.waitForSelector('.modal');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '05-modal-new.png') });
  await page.keyboard.press('Escape');

  // 编剧账号
  await page.click('.tab[data-key="writers"]');
  await page.waitForSelector('#w-body tr');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '06-writers.png') });

  // 交稿记录
  await page.click('.tab[data-key="submissions"]');
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, '07-submissions.png') });

  // 编剧视角
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const p2 = await ctx2.newPage();
  p2.on('pageerror', (e) => errors.push(`PAGEERROR(writer): ${e.message}`));
  await p2.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await p2.fill('#login-username', 'bianju01');
  await p2.fill('#login-password', '123456');
  await p2.click('#login-submit');
  await p2.waitForSelector('.stat-card');await p2.waitForTimeout(400);
  await p2.screenshot({ path: path.join(OUT, '08-writer-overview.png') });
  await p2.click('.tab[data-key="hall"]');
  await p2.waitForSelector('.cell-title');
  await p2.waitForTimeout(400);
  await p2.screenshot({ path: path.join(OUT, '09-hall.png') });
  await p2.click('.tab[data-key="mine"]');
  await p2.waitForTimeout(600);
  await p2.screenshot({ path: path.join(OUT, '10-mine.png') });

  console.log('console errors:', errors.length ? errors : 'none');
  await browser.close();
})();
