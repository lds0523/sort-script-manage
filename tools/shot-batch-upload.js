'use strict';

/**
 * 批量上传弹窗的界面验收：
 *  - 提示文案是「一次最多 200 个」
 *  - 选择文件后显示「已选 N / 200 个 · 合计大小」，超过 20 个提示将分批
 *  - 超过 200 个只保留 200 个并提示忽略数量
 *  - 按钮文案随数量变化
 *
 *   node tools/shot-batch-upload.js
 */

const { chromium } = require('playwright-core');

const BASE = process.env.BASE || 'http://localhost:5178';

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

/** 往 file input 里塞 N 个伪造的 docx（不落盘，只走前端逻辑） */
async function injectFiles(page, count, prefix = '验收剧本') {
  await page.evaluate(
    ({ count, prefix }) => {
      const input = document.querySelector('#b-file');
      const dt = new DataTransfer();
      for (let i = 0; i < count; i += 1) {
        const buf = new Uint8Array(2048);
        dt.items.add(new File([buf], `${prefix}-${String(i + 1).padStart(3, '0')}.docx`));
      }
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    },
    { count, prefix },
  );
  await page.waitForTimeout(250);
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1560, height: 940 }, deviceScaleFactor: 2 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await page.fill('#login-username', 'admin');
  await page.fill('#login-password', 'admin123');
  await page.click('#login-submit');
  await page.waitForSelector('.stat-card', { timeout: 15000 });

  await page.click('.nav-item[data-key="scripts"]');
  await page.waitForSelector('#script-body .cell-title', { timeout: 15000 });
  await page.click('#btn-batch-upload');
  await page.waitForSelector('#b-zone');
  await page.waitForTimeout(300);

  const hint = await page.$eval('#b-zone .dz-sub', (e) => e.textContent.trim());
  check('提示文案是 200 个上限', hint.includes('200') && hint.includes('60MB'), hint);

  // 少量文件：不分批
  await injectFiles(page, 3);
  const sum3 = await page.$eval('#b-sum', (e) => e.textContent.trim());
  const btn3 = await page.$eval('#b-save', (e) => e.textContent.trim());
  check('显示已选数量与总量', sum3.includes('3') && sum3.includes('200'), sum3);
  check('3 个文件不分批', !sum3.includes('分批'), sum3);
  check('按钮显示「上传 3 个剧本」', btn3 === '上传 3 个剧本', btn3);
  await page.screenshot({ path: 'shots/50-batch-upload-small.png' });

  // 超过 20 个：提示分批
  await page.click('#b-list [data-del]'); // 先移掉一个，避免与下一轮重名
  await injectFiles(page, 25, '分批剧本');
  const sumMore = await page.$eval('#b-sum', (e) => e.textContent.trim());
  check('超过 20 个提示将分批', /将分 \d+ 批上传/.test(sumMore), sumMore);

  // 超过 200 个：截断 + 提示
  await injectFiles(page, 210, '超额剧本');
  const sumMax = await page.$eval('#b-sum', (e) => e.textContent.trim());
  const items = await page.$$eval('#b-list .batch-item', (els) => els.length);
  const errText = await page.$eval('#batch-error', (e) => (e.hidden ? '' : e.textContent.trim()));
  check('列表最多 200 项', items === 200, `${items} 项`);
  check('汇总显示 200 / 200', sumMax.includes('200 / 200'), sumMax);
  check('提示忽略了多出的文件', /已忽略多出的 \d+ 个/.test(errText), errText);
  const btnMax = await page.$eval('#b-save', (e) => e.textContent.trim());
  check('按钮显示「上传 200 个剧本」', btnMax === '上传 200 个剧本', btnMax);
  await page.screenshot({ path: 'shots/51-batch-upload-200.png' });

  // 列表可滚动，不撑破弹窗
  const scrollable = await page.$eval('#b-list', (e) => ({
    h: e.clientHeight,
    sh: e.scrollHeight,
    overflow: getComputedStyle(e).overflowY,
  }));
  check('列表固定高度可滚动', scrollable.overflow === 'auto' && scrollable.h < scrollable.sh, JSON.stringify(scrollable));

  check('页面无 JS 报错', errs.length === 0, errs.join(' | '));

  await browser.close();
  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('执行出错：', e);
  process.exit(1);
});
