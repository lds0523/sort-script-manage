'use strict';

/**
 * 界面截图 + 断言：认领次数口径的两处界面
 *   1. 编剧端剧本大厅顶部的配额提示条：手头剧本 X/5 · 今天已认领 N/10
 *   2. 管理员编剧管理列表：新增「今日认领」列，自动停用的账号标橙并带原因
 *
 * 跑法：node tools/shot-claim-guard.js（需要 5178 服务在跑）
 */

const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:5178';
const SHOTS = path.join(__dirname, '..', 'shots');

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

(async () => {
  if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS, { recursive: true });
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  /* -------- 管理员：编剧管理 -------- */
  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await page.fill('#login-username', 'admin');
  await page.fill('#login-password', 'admin123');
  await page.click('#login-submit');
  await page.waitForSelector('.nav-item', { timeout: 15000 });
  await page.click('.nav-item[data-key="writers"]');
  await page.waitForSelector('#w-body tr', { timeout: 15000 });
  await page.waitForTimeout(500);

  const heads = await page.$$eval('#w-body', () => {
    const table = document.querySelector('#w-body').closest('table');
    return [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim());
  });
  check('编剧管理有「今日认领」列', heads.includes('今日认领'), heads.join(' / '));

  const firstRow = await page.locator('#w-body tr').first().innerText();
  check('今日认领单元格是 N/10 口径', /\d+\/10/.test(firstRow.replace(/\n/g, ' ')), firstRow.replace(/\n/g, ' '));
  check('状态列文案正常', /正常|已停用|自动停用/.test(firstRow), firstRow.replace(/\n/g, ' '));

  const overflow = await page.evaluate(() => {
    const box = document.querySelector('.table-scroll');
    return box ? box.scrollWidth - box.clientWidth : 0;
  });
  check('1440 宽下表格不横向溢出', overflow <= 0, `溢出 ${overflow}px`);
  await page.screenshot({ path: path.join(SHOTS, '79-writers-claim-today.png') });

  /* -------- 编剧：配额提示条 -------- */
  const wctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const wp = await wctx.newPage();
  wp.on('pageerror', (e) => errs.push(e.message));
  await wp.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await wp.fill('#login-username', 'bianju02');
  await wp.fill('#login-password', '123456');
  await wp.click('#login-submit');
  await wp.waitForSelector('.nav-item', { timeout: 15000 });
  await wp.click('.nav-item[data-key="hall"]').catch(() => {});
  await wp.waitForSelector('#limit-bar', { timeout: 15000 });
  await wp.waitForTimeout(600);

  const bar = (await wp.locator('#limit-bar').innerText()).replace(/\s+/g, ' ');
  check('提示条显示手头剧本', /手头剧本\s*\d+\/5/.test(bar), bar);
  check('提示条显示今日认领 N/10', /今天已认领\s*\d+\/10/.test(bar), bar);
  check('提示条不再提取消次数', !/还可取消/.test(bar), bar);
  await wp.screenshot({ path: path.join(SHOTS, '80-writer-claim-bar.png') });

  // 取消确认框的文案（不真的取消：点开再关掉）
  const hasUnclaim = await wp.locator('[data-act="unclaim"]').count();
  if (hasUnclaim > 0) {
    await wp.locator('[data-act="unclaim"]').first().click();
    await wp.waitForSelector('.modal', { timeout: 8000 });
    await wp.waitForTimeout(400);
    const boxText = (await wp.locator('.modal').last().innerText()).replace(/\s+/g, ' ');
    check('取消确认框写明取消不限次数', /取消不限次数/.test(boxText), boxText.slice(0, 120));
    check('取消确认框提醒 10 次上限', /10 次/.test(boxText), boxText.slice(0, 120));
    await wp.screenshot({ path: path.join(SHOTS, '81-unclaim-confirm.png') });
    await wp.keyboard.press('Escape');
  } else {
    check('当前账号没有可取消的认领，跳过确认框断言', true, '');
  }

  check('页面无 JS 报错', errs.length === 0, errs.join(' | '));
  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n运行出错：', e.message);
  process.exit(2);
});
