'use strict';
/** 调色板对比功能验收：截图 + 同步滚动检查（仅开发使用） */

const { chromium } = require('playwright-core');
const path = require('path');

const OUT = path.join(__dirname, '..', 'shots');
const BASE = 'http://localhost:5178';
const TITLE = process.argv[2] || '长篇测试稿（对比演示）';

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });

  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.message}`));
  page.on('response', (r) => { if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${r.url()}`); });

  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await page.fill('#login-username', 'admin');
  await page.fill('#login-password', 'admin123');
  await page.click('#login-submit');
  await page.waitForSelector('.stat-card');

  await page.click('.nav-item[data-key="submissions"]');
  await page.waitForSelector('tbody tr');
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, '10-submissions.png') });

  const row = page.locator('tr', { hasText: TITLE }).first();
  await row.waitFor();
  await row.locator('[data-compare]').first().click();

  await page.waitForSelector('.cmp-scroll[data-side="left"]', { timeout: 8000 });
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(OUT, '11-compare-top.png') });

  const info = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const cnt = (s) => document.querySelectorAll(s).length;
    const eq = q('.cmp-row[data-kind="equal"] .cmp-para');
    return {
      headText: q('.cmp-head')?.innerText.replace(/\s+/g, ' ').slice(0, 130) || '',
      equalRows: cnt('.cmp-row[data-kind="equal"]'),
      modRows: cnt('.cmp-row[data-kind="mod"]'),
      addRows: cnt('.cmp-row[data-kind="add"]'),
      delRows: cnt('.cmp-row[data-kind="del"]'),
      placeholderCells: cnt('.cmp-para.placeholder'),
      equalBg: eq ? getComputedStyle(eq).backgroundColor : null,
      equalColor: eq ? getComputedStyle(eq).color : null,
      leftTag: q('.cmp-pane:nth-of-type(1) .cmp-side-tag')?.innerText || '',
      rightTag: q('.cmp-pane:nth-of-type(2) .cmp-side-tag')?.innerText || '',
      leftFile: q('.cmp-scroll[data-side="left"]')?.closest('.cmp-pane')?.querySelector('.cmp-file')?.innerText || '',
      rightFile: q('.cmp-scroll[data-side="right"]')?.closest('.cmp-pane')?.querySelector('.cmp-file')?.innerText || '',
      segAdd: cnt('.seg-add'),
      segDel: cnt('.seg-del'),
      segSame: cnt('.seg-same'),
      leftScrollable: (() => { const s = q('.cmp-scroll[data-side="left"]'); return s ? s.scrollHeight > s.clientHeight : null; })(),
      leftScrollH: q('.cmp-scroll[data-side="left"]')?.scrollHeight,
      leftClientH: q('.cmp-scroll[data-side="left"]')?.clientHeight,
    };
  });
  console.log('结构：', JSON.stringify(info, null, 1));

  const sync = await page.evaluate(async () => {
    const a = document.querySelector('.cmp-scroll[data-side="left"]');
    const b = document.querySelector('.cmp-scroll[data-side="right"]');
    if (!a || !b) return null;
    const before = { left: a.scrollTop, right: b.scrollTop };
    a.scrollTop = Math.round((a.scrollHeight - a.clientHeight) * 0.6);
    a.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 600));
    const mid = { left: a.scrollTop, right: b.scrollTop };
    b.scrollTop = Math.round((b.scrollHeight - b.clientHeight) * 0.15);
    b.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 600));
    return {
      before, mid,
      afterRightUp: { left: a.scrollTop, right: b.scrollTop },
      maxLeft: a.scrollHeight - a.clientHeight,
      maxRight: b.scrollHeight - b.clientHeight,
    };
  });
  console.log('同步滚动：', JSON.stringify(sync));
  await page.screenshot({ path: path.join(OUT, '12-compare-scrolled.png') });

  const onlyDiff = page.locator('[data-cmp-act="onlydiff"]').first();
  if (await onlyDiff.count()) {
    await onlyDiff.click();
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      document.querySelector('.cmp-scroll[data-side="left"]').scrollTop = 0;
      document.querySelector('.cmp-scroll[data-side="left"]').dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, '13-compare-onlydiff.png') });
    const after = await page.evaluate(() => ({
      visibleRows: [...document.querySelectorAll('.cmp-row')].filter((r) => r.offsetParent !== null || getComputedStyle(r).display !== 'none').length,
      onlyDiffOn: document.querySelector('.cmp-overlay')?.classList.contains('only-diff'),
    }));
    console.log('只看差异：', JSON.stringify(after));
  }

  // 编剧视角：确认「原剧本在右侧」
  console.log('控制台/网络错误：', errors.length ? errors.join(' | ') : '无');
  await browser.close();
})().catch((e) => { console.error('失败：', e); process.exit(1); });
