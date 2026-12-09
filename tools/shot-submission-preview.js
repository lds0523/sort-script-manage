'use strict';

/**
 * 界面断言：交稿记录里「浏览稿件」入口 + 阅读弹窗（需要 5178 服务在跑）
 *
 *   1. 每行操作列有「浏览」，稿件文件名的也能点（点击即浏览）
 *   2. 点开是只读阅读弹窗：有段落、有编剧/阶段/版本标签、带水印、拦复制
 *   3. 弹窗底部有「下载这份稿件」
 *   4. 1440 宽下操作列不被裁切、表格不横向溢出
 *
 * 跑法：node tools/shot-submission-preview.js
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

  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await page.fill('#login-username', 'admin');
  await page.fill('#login-password', 'admin123');
  await page.click('#login-submit');
  await page.waitForSelector('.nav-item', { timeout: 15000 });
  await page.click('.nav-item[data-key="submissions"]');
  await page.waitForSelector('#sub-body tr', { timeout: 15000 });
  await page.waitForTimeout(600);

  // 先切到全部状态，保证有行可点
  await page.selectOption('#sub-stage', '');
  await page.selectOption('#sub-dl', '');
  await page.waitForTimeout(500);

  const rowCount = await page.locator('#sub-body tr').count();
  check('交稿记录有数据行', rowCount > 0, String(rowCount));

  const browseBtns = await page.locator('#sub-body [data-preview-sub]').count();
  check('每行都有「浏览」入口（按钮 + 文件名）', browseBtns >= rowCount * 2, `${browseBtns} 个入口 / ${rowCount} 行`);

  const actionText = await page.locator('#sub-body tr').first().locator('.row-actions').innerText();
  check('操作列里有「浏览」', /浏览/.test(actionText), actionText.replace(/\n/g, ' '));

  // 13 列表格的设计宽度是 min-width:1302px，1440 视口（去掉 208 侧栏 + 内边距）只有 1200，
  // 所以横向滚动是预期行为，不是 bug。真正要保证两件事：
  //   ① 内容没把表格撑破设计宽度（单元格内不溢出）
  //   ② 滚到最右时操作列按钮完整可见、不被裁
  const fit = await page.evaluate(() => {
    const t = document.querySelector('.table-scroll table');
    const box = document.querySelector('.table-scroll');
    if (!t || !box) return null;
    return {
      tableW: Math.round(t.getBoundingClientRect().width),
      minW: Math.round(parseFloat(getComputedStyle(t).minWidth)),
      overflow: box.scrollWidth - box.clientWidth,
    };
  });
  check(
    '表格宽度没被内容撑破设计值',
    !!fit && fit.tableW <= fit.minW + 1,
    fit ? `实际 ${fit.tableW} / 设计 ${fit.minW}` : '量不到',
  );
  check(
    '横向滚动量在设计范围内（min-width - 可视宽）',
    !!fit && fit.overflow > 0 && fit.overflow <= 110,
    fit ? `溢出 ${fit.overflow}px` : '量不到',
  );

  // 滚到最右，操作列必须完整可见
  await page.evaluate(() => {
    const box = document.querySelector('.table-scroll');
    if (box) box.scrollLeft = box.scrollWidth;
  });
  await page.waitForTimeout(250);

  const clipped = await page.evaluate(() => {
    const wrap = document.querySelector('.table-scroll');
    if (!wrap) return null;
    const box = wrap.getBoundingClientRect();
    const btn = document.querySelector('#sub-body tr .row-actions');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { right: Math.round(r.right), limit: Math.round(box.right) };
  });
  check(
    '滚到最右后操作列按钮完整可见',
    !!clipped && clipped.right <= clipped.limit + 1,
    clipped ? `${clipped.right} > ${clipped.limit}` : '量不到',
  );
  await page.evaluate(() => {
    const box = document.querySelector('.table-scroll');
    if (box) box.scrollLeft = 0;
  });
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(SHOTS, '82-submissions-browse.png') });

  // 点「浏览」打开阅读弹窗
  await page.locator('#sub-body .row-actions [data-preview-sub]').first().click();
  await page.waitForSelector('.reader', { timeout: 15000 });
  await page.waitForTimeout(500);

  const modal = page.locator('.modal').last();
  const modalText = (await modal.innerText()).replace(/\s+/g, ' ');
  check('弹窗标题是「浏览稿件」', /浏览稿件/.test(modalText), modalText.slice(0, 80));
  check('弹窗里有「下载这份稿件」', /下载这份稿件/.test(modalText), modalText.slice(0, 120));

  const info = await page.evaluate(() => {
    const el = document.querySelector('.reader');
    const ps = el ? el.querySelectorAll('p') : [];
    const cs = el ? getComputedStyle(el) : null;
    const statEl = document.querySelector('.reader-stat');
    const numEl = document.querySelector('.reader-stat-num');
    return {
      paras: ps.length,
      userSelect: cs ? cs.userSelect || cs.webkitUserSelect : '',
      hasWm: el ? el.classList.contains('has-watermark') : false,
      meta: (document.querySelector('.reader-meta') || {}).innerText || '',
      stat: statEl ? statEl.innerText.replace(/\n/g, ' ') : '',
      statCount: document.querySelectorAll('.reader-stat').length,
      statNum: numEl ? numEl.innerText : '',
      // 统计条必须在正文上方
      statAbove: !!(statEl && el && statEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING),
      statBg: statEl ? getComputedStyle(statEl).backgroundColor : '',
      bodyChars: ps.length
        ? [...ps].map((p) => p.innerText).join('').replace(/\s/g, '').length
        : 0,
    };
  });
  check('渲染出正文段落', info.paras > 0, String(info.paras));
  check('阅读器禁止选中', info.userSelect === 'none', info.userSelect);
  check('阅读器带水印', info.hasWm === true, String(info.hasWm));
  check('顶部标签带编剧/阶段/版本', /V\d/.test(info.meta), info.meta.replace(/\n/g, ' '));
  // 字数统计条
  check('正文上方有字数统计条', info.statCount === 1, `找到 ${info.statCount} 条`);
  check('统计条在正文之前', info.statAbove === true, '');
  check('统计条显示「N 字」', /[\d,]+ 字/.test(info.statNum), info.statNum);
  check('统计条同时显示段数', /\d+ 段/.test(info.stat), info.stat);
  // 十万以内显示精确值（1,234 字），十万以上折成「12.3 万字」，两种都要能对上
  const shownNum = Number(String(info.statNum).replace(/[^\d.]/g, ''));
  const charsMatch =
    info.bodyChars >= 100000
      ? Math.abs(shownNum * 10000 - info.bodyChars) < 1000
      : shownNum === info.bodyChars;
  check(
    '字数与正文实际字符数一致（不计空白）',
    charsMatch,
    `${info.statNum} vs 正文 ${info.bodyChars}`,
  );
  check('统计条有浅蓝底，视觉上区分于正文', info.statBg !== 'rgba(0, 0, 0, 0)' && info.statBg !== 'transparent', info.statBg);

  const copyBlocked = await page.evaluate(() => {
    const el = document.querySelector('.reader p');
    if (!el) return false;
    const ev = new ClipboardEvent('copy', { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  check('复制事件被拦截', copyBlocked === true, String(copyBlocked));
  await page.screenshot({ path: path.join(SHOTS, '83-submission-preview-modal.png') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // 点文件名也能打开（同一入口）
  await page.locator('#sub-body td .link-cell[data-preview-sub]').first().click();
  await page.waitForSelector('.reader', { timeout: 15000 });
  const openedByCell = await page.locator('.reader').count();
  check('点文件名同样能浏览', openedByCell > 0, String(openedByCell));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  // 抽屉里的「浏览稿件」
  await page.locator('#sub-body .col-title .cell-title').first().click();
  await page.waitForSelector('.drawer', { timeout: 15000 });
  await page.waitForTimeout(600);
  const drawerText = await page.locator('.drawer').innerText();
  check('抽屉里稿件区有「浏览稿件」', /浏览稿件/.test(drawerText), drawerText.replace(/\n/g, ' ').slice(0, 160));
  await page.screenshot({ path: path.join(SHOTS, '84-drawer-browse-submission.png') });

  const drawerBrowse = page.locator('.drawer [data-preview-sub]').first();
  if (await drawerBrowse.count()) {
    await drawerBrowse.click();
    await page.waitForSelector('.reader', { timeout: 15000 });
    check('抽屉里点「浏览稿件」能打开阅读弹窗', (await page.locator('.reader').count()) > 0, '');
    await page.keyboard.press('Escape');
  } else {
    check('抽屉里没有可浏览的稿件（该剧本未交稿），跳过', true, '');
  }

  check('页面无 JS 报错', errs.length === 0, errs.join(' | '));
  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n运行出错：', e.message);
  process.exit(2);
});
