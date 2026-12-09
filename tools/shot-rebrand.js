'use strict';

/** 陌梓改版验收：品牌名、编剧排行、编剧筛选、上传人列、批量上传 */

const { chromium } = require('playwright-core');

const BASE = process.env.BASE || 'http://localhost:5178';

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1560, height: 940 }, deviceScaleFactor: 2 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  // ---------- 登录页 ----------
  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await page.waitForSelector('#login-username');
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'shots/40-login.png' });
  console.log('登录页标题:', await page.locator('.login-brand h1').textContent());

  await page.fill('#login-username', 'admin');
  await page.fill('#login-password', 'admin123');
  await page.click('#login-submit');
  await page.waitForSelector('.stat-card');
  await page.waitForTimeout(700);

  // ---------- 工作台 ----------
  console.log('侧栏品牌:', (await page.locator('.brand-text strong').textContent()).trim());
  await page.screenshot({ path: 'shots/41-overview-rank.png' });
  const rank = await page.evaluate(() =>
    [...document.querySelectorAll('.rank-row')].map((r) => ({
      no: r.querySelector('.rank-no').textContent,
      name: r.querySelector('.rank-name').textContent,
      num: r.querySelector('.rank-num').textContent,
      sub: r.querySelector('.rank-sub').textContent,
    })),
  );
  console.log('编剧排行:', JSON.stringify(rank));

  // ---------- 剧本管理 ----------
  await page.click('.nav-item[data-key="scripts"]');
  await page.waitForSelector('#script-body .row-actions', { timeout: 15000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'shots/42-scripts-new.png' });

  const head = await page.evaluate(() => ({
    filters: [...document.querySelectorAll('.filter-bar select, .filter-bar input')].map(
      (el) => el.id || el.className,
    ),
    cols: [...document.querySelectorAll('thead th')].map((th) => th.textContent.trim()),
    order: [...document.querySelectorAll('#script-body tr')].map((tr) => ({
      stage: tr.querySelector('.tag[class*="tag-"]:not(.tag-outline)')?.textContent,
      uploader: tr.children[5]?.innerText.trim(),
    })),
    overflowX: (() => {
      const sc = document.querySelector('.table-scroll');
      return sc.scrollWidth > sc.clientWidth;
    })(),
    clip: [...document.querySelectorAll('#script-body tr')]
      .map((tr) => {
        const ra = tr.querySelector('.row-actions');
        return ra && ra.scrollWidth > ra.clientWidth;
      })
      .filter(Boolean).length,
  }));
  console.log('筛选栏:', JSON.stringify(head.filters));
  console.log('列:', head.cols.join(' | '));
  console.log('排序:', head.order.map((o) => o.stage).join(' > '));
  console.log('横向溢出:', head.overflowX, '| 操作列裁切行数:', head.clip);

  // ---------- 按编剧筛选 ----------
  await page.selectOption('#f-writer', { label: '初七' });
  await page.waitForTimeout(900);
  const filtered = await page.evaluate(() =>
    [...document.querySelectorAll('#script-body tr')].map((tr) => ({
      title: tr.querySelector('.cell-title')?.textContent.slice(0, 14),
      stage: tr.querySelector('.tag[class*="tag-"]:not(.tag-outline)')?.textContent,
    })),
  );
  console.log('筛选「初七」:', filtered.length, '条 →', filtered.map((f) => f.title).join(' / '));
  await page.screenshot({ path: 'shots/43-scripts-filtered.png' });

  // ---------- 批量上传弹窗 ----------
  await page.selectOption('#f-writer', '');
  await page.waitForTimeout(700);
  await page.click('#btn-batch-upload');
  await page.waitForSelector('#b-zone');
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'shots/44-batch-modal.png' });
  const modal = await page.evaluate(() => ({
    title: document.querySelector('.modal-head h3')?.textContent,
    multiple: document.querySelector('#b-file')?.multiple,
    accept: document.querySelector('#b-file')?.accept,
    btn: document.querySelector('#b-save')?.textContent,
    disabled: document.querySelector('#b-save')?.disabled,
  }));
  console.log('批量弹窗:', JSON.stringify(modal));
  await page.click('[data-close]');
  await page.waitForTimeout(300);

  // ---------- 编剧端 ----------
  await page.click('#sidebar-user');
  await page.waitForSelector('#btn-logout');
  await page.click('#btn-logout');
  await page.waitForTimeout(900);
  await page.fill('#login-username', 'bianju01');
  await page.fill('#login-password', '123456');
  await page.click('#login-submit');
  await page.waitForSelector('.stat-card');
  await page.click('.nav-item[data-key="mine"]');
  await page.waitForSelector('#script-body .row-actions', { timeout: 15000 });
  await page.waitForTimeout(600);
  await page.screenshot({ path: 'shots/45-writer-upload.png' });
  const writerBtns = await page.evaluate(() =>
    [...document.querySelectorAll('.filter-bar .btn')].map((b) => b.textContent.trim()),
  );
  console.log('编剧端按钮:', writerBtns.join(' | '));

  console.log('页面错误:', errs.length ? errs.join(' | ') : '无');
  await browser.close();
})();
