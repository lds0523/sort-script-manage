'use strict';

/** 状态流转（创作中 → 待审核 → 驳回/通过 → 已售）的界面验收截图 */

const { chromium } = require('playwright-core');

const BASE = process.env.BASE || 'http://localhost:5178';

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1560, height: 940 }, deviceScaleFactor: 2 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  const login = async (u, p) => {
    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await page.fill('#login-username', u);
    await page.fill('#login-password', p);
    await page.click('#login-submit');
    await page.waitForSelector('.stat-card', { timeout: 15000 });
  };

  // ---------- 管理员：工作台 ----------
  await login('admin', 'admin123');
  await page.waitForTimeout(600);
  await page.screenshot({ path: 'shots/30-overview.png' });

  // ---------- 交稿记录 ----------
  await page.click('.nav-item[data-key="submissions"]');
  await page.waitForSelector('#sub-body tr');
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'shots/31-submissions.png' });

  const subInfo = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#sub-body tr')];
    const sc = document.querySelector('.table-scroll');
    return {
      rows: rows.map((tr) => ({
        stage: tr.querySelector('.tag[class*="tag-"]:not(.tag-outline)')?.textContent,
        sold: tr.classList.contains('row-sold'),
        actions: [...tr.querySelectorAll('.row-actions .btn-link')].map((b) => b.textContent.trim()),
        clip: (() => {
          const ra = tr.querySelector('.row-actions');
          return ra ? ra.scrollWidth > ra.clientWidth : false;
        })(),
      })),
      overflowX: sc.scrollWidth > sc.clientWidth,
    };
  });
  console.log('交稿记录:', JSON.stringify(subInfo, null, 1));

  // ---------- 驳回弹窗（只截图，不提交，避免改动演示数据）----------
  const rejectBtn = page.locator('#sub-body tr', { hasText: '七零娇妻' }).locator('[data-review="reject"]').first();
  await rejectBtn.click();
  await page.waitForSelector('#rv-comment');
  await page.fill('#rv-comment', '第 8 集冲突不够，节奏拖沓，请重写前 10 集');
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'shots/32-reject-modal.png' });
  await page.click('[data-close]');
  await page.waitForTimeout(300);

  // ---------- 剧本管理：已售红色 ----------
  await page.click('.nav-item[data-key="scripts"]');
  await page.waitForSelector('#script-body tr');
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'shots/34-scripts-sold.png' });

  const scriptInfo = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#script-body tr')];
    const sold = rows.filter((tr) => tr.classList.contains('row-sold'));
    return {
      total: rows.length,
      soldCount: sold.length,
      soldTag: sold[0]?.querySelector('.tag[class*="tag-"]:not(.tag-outline)')?.textContent,
      soldTagBg: sold[0] ? getComputedStyle(sold[0].querySelector('.tag-sold')).backgroundColor : null,
      soldTagColor: sold[0] ? getComputedStyle(sold[0].querySelector('.tag-sold')).color : null,
      statuses: [...new Set(rows.map((tr) => tr.querySelector('.tag[class*="tag-"]:not(.tag-outline)')?.textContent))],
      overflowX: (() => {
        const sc = document.querySelector('.table-scroll');
        return sc.scrollWidth > sc.clientWidth;
      })(),
    };
  });
  console.log('剧本管理:', JSON.stringify(scriptInfo, null, 1));

  // ---------- 编剧端：我的剧本 ----------
  await page.click('#sidebar-user');
  await page.waitForSelector('#btn-logout');
  await page.click('#btn-logout');
  await page.waitForTimeout(800);

  await login('bianju01', '123456');
  await page.click('.nav-item[data-key="mine"]');
  await page.waitForSelector('#script-body tr');
  await page.waitForTimeout(600);
  await page.screenshot({ path: 'shots/35-writer-mine.png' });

  const mineInfo = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#script-body tr')];
    return rows.map((tr) => ({
      title: tr.querySelector('.cell-title')?.textContent.slice(0, 16),
      stage: tr.querySelector('.tag[class*="tag-"]:not(.tag-outline)')?.textContent,
      note: tr.querySelector('.row-note')?.textContent.slice(0, 30) || '',
      actions: [...tr.querySelectorAll('.row-actions .btn-link')].map((b) => b.textContent.trim()),
    }));
  });
  console.log('编剧我的剧本:', JSON.stringify(mineInfo, null, 1));

  console.log('页面错误:', errs.length ? errs.join(' | ') : '无');
  await browser.close();
})();
