'use strict';

/**
 * 界面验收：工作台「行业榜单」（红果官网榜单页 + 抖音短剧榜）
 *
 *   1. 工作台出现榜单面板，标题 + 三个平台标签（红果/抖音/微信）
 *   2. 红果榜单渲染 20 条，有排名、封面、剧名、热度、评分/收藏、简介
 *   3. 前三名有金/银/铜排名样式
 *   4. 封面走本地代理且能加载出来（naturalWidth > 0）
 *   5. 右上角榜单类型下拉有 4 个子榜，切「真人剧」能换一批内容
 *   6. 点一条能打开详情弹窗（题材、简介、热度/评分/收藏/点赞、在红果打开）
 *   7. 抖音 tab：新剧榜 20 条、没有子榜下拉、出品方·集数、播放/收藏、详情有播放量/出品方
 *   8. 微信 tab 仍是「即将上线」占位
 *   9. 1440 宽下不横向溢出，面板顺序不乱
 *
 * 跑法：node tools/shot-ranking.js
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
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await page.fill('#login-username', 'admin');
  await page.fill('#login-password', 'admin123');
  await page.click('#login-submit');
  await page.waitForSelector('.nav-item', { timeout: 15000 });
  await page.waitForSelector('.rk-panel', { timeout: 20000 });

  check('工作台出现「行业榜单」面板', (await page.locator('.rk-panel').count()) === 1);
  check(
    '标题是「行业榜单」',
    (await page.locator('.rk-panel .panel-head h3').innerText()).trim() === '行业榜单',
  );

  const tabs = await page.locator('.rk-tab').allInnerTexts();
  check(
    '三个平台标签：红果 / 抖音 / 微信',
    tabs.length === 3 && tabs[0].includes('红果') && tabs[1].includes('抖音') && tabs[2].includes('微信'),
    tabs.join(','),
  );

  // 分享链接方案已废弃，面板上不该再有「更新链接」按钮
  check('不再有「更新链接」按钮', (await page.locator('#rank-source').count()) === 0);

  const listOpts = await page.locator('#rank-list option').allInnerTexts();
  check(
    '榜单类型下拉有 热播榜/真人剧/AI剧/漫剧',
    listOpts.length === 4 && listOpts[0] === '热播榜' && listOpts[1] === '真人剧' && listOpts[2] === 'AI剧' && listOpts[3] === '漫剧',
    listOpts.join(','),
  );
  check('默认选中热播榜', (await page.locator('#rank-list').inputValue()) === 'hot');

  await page.waitForSelector('.rk-item', { timeout: 25000 });
  await page.waitForTimeout(1200);

  const count = await page.locator('.rk-item').count();
  check('红果榜单渲染 20 条', count === 20, String(count));

  const first = page.locator('.rk-item').first();
  const firstTitle = (await first.locator('.rk-title').innerText()).trim();
  check('第 1 条有剧名', firstTitle.length > 2, firstTitle);
  check('第 1 条有热度文案', /热度/.test(await first.locator('.rk-heat').innerText()), await first.locator('.rk-heat').innerText());
  // 副信息可能是「新剧 · 9.5分」这种（改版后评分不带「评分」二字），也可能是收藏/点赞，别写死
  check('第 1 条有评分/收藏等副信息', /评分|收藏|点赞|\d+(?:\.\d+)?分/.test(await first.locator('.rk-extra').innerText()), await first.locator('.rk-extra').innerText());
  check('第 1 条有简介', (await first.locator('.rk-desc').innerText()).trim().length > 10);

  check('第 1 名是金色样式', (await first.locator('.rank-no').getAttribute('class')).includes('top1'));
  check(
    '第 3 名是铜色样式',
    (await page.locator('.rk-item').nth(2).locator('.rank-no').getAttribute('class')).includes('top3'),
  );

  const coverOk = await page.locator('.rk-cover img').first().evaluate((img) => img.complete && img.naturalWidth > 0);
  check('封面图能加载（走本地代理）', coverOk);
  const coverSrc = await page.locator('.rk-cover img').first().getAttribute('src');
  check('封面地址是本地代理', String(coverSrc).startsWith('/api/rankings/hongguo/cover'), String(coverSrc).slice(0, 40));

  const note = (await page.locator('#rank-note').innerText()).trim();
  check('右上角有更新说明（X月X日已更新…）', /已更新/.test(note), note);
  await page.screenshot({ path: path.join(SHOTS, 'ranking-overview.png'), fullPage: false });
  await page.locator('.rk-panel').screenshot({ path: path.join(SHOTS, 'ranking-panel.png') });

  // 详情弹窗
  await first.click();
  await page.waitForSelector('.rk-detail', { timeout: 8000 });
  await page.waitForTimeout(400);
  const modalTitle = (await page.locator('.modal-head h3').innerText()).trim();
  check('点条目打开详情弹窗，标题是剧名', modalTitle === firstTitle, `${modalTitle} / ${firstTitle}`);
  check('弹窗里有题材标签', (await page.locator('.rk-chip').count()) > 0);
  check('弹窗里有完整简介', (await page.locator('.rk-detail-desc').innerText()).length > 20);
  const metaKeys = await page.locator('.rk-detail-meta div span').allInnerTexts();
  // 热度一定有；评分/收藏/点赞源站会缺（有的剧就是不写评分），所以只要求至少出现一项
  check(
    '弹窗里有热度，且评分/收藏/点赞至少一项',
    metaKeys.includes('热度') && ['评分', '收藏', '点赞'].some((k) => metaKeys.includes(k)),
    metaKeys.join(','),
  );
  const openLink = page.locator('.modal-foot a', { hasText: '在红果打开' });
  check('弹窗底部有「在红果打开」外链', (await openLink.count()) === 1);
  check(
    '外链指向官网剧集页',
    /hongguoduanju\.com\/detail\?series_id=\d+/.test((await openLink.getAttribute('href')) || ''),
    await openLink.getAttribute('href'),
  );
  await page.screenshot({ path: path.join(SHOTS, 'ranking-detail.png'), fullPage: false });
  await page.click('.modal-close');
  await page.waitForTimeout(300);

  // 切子榜：真人剧
  await page.selectOption('#rank-list', 'real');
  await page.waitForTimeout(3500);
  const realCount = await page.locator('.rk-item').count();
  check('切到「真人剧」后仍有 20 条', realCount === 20, String(realCount));
  const realFirst = (await page.locator('.rk-item').first().locator('.rk-title').innerText()).trim();
  check('真人剧榜单内容与热播榜不同', realFirst !== firstTitle, `${realFirst} / ${firstTitle}`);
  await page.locator('.rk-panel').screenshot({ path: path.join(SHOTS, 'ranking-real.png') });

  // 切回热播榜
  await page.selectOption('#rank-list', 'hot');
  await page.waitForTimeout(1200);
  check('切回热播榜内容还原', (await page.locator('.rk-item').count()) === 20);

  // 抖音短剧（只做新剧榜，没有子榜下拉）
  await page.click('.rk-tab[data-platform="douyin"]');
  await page.waitForSelector('.rk-item', { timeout: 25000 });
  await page.waitForTimeout(1500);
  check('抖音标签下隐藏榜单类型下拉', !(await page.locator('#rank-list').isVisible()));
  const dyCount = await page.locator('.rk-item').count();
  check('抖音新剧榜渲染 20 条', dyCount === 20, String(dyCount));
  const dyFirst = (await page.locator('.rk-item').first().locator('.rk-title').innerText()).trim();
  check('抖音第 1 条有剧名', dyFirst.length > 2, dyFirst);
  check(
    '抖音副标题是「出品方 · N集全」',
    /·\s*\d+集(全|完结)?/.test(await page.locator('.rk-item').first().locator('.rk-sub').innerText()),
    await page.locator('.rk-item').first().locator('.rk-sub').innerText(),
  );
  check(
    '抖音副信息是「播放X · 收藏Y」',
    /播放/.test(await page.locator('.rk-item').first().locator('.rk-extra').innerText()),
    await page.locator('.rk-item').first().locator('.rk-extra').innerText(),
  );
  const dyCoverOk = await page.locator('.rk-cover img').first().evaluate((img) => img.complete && img.naturalWidth > 0);
  check('抖音封面能加载（走本地代理）', dyCoverOk);
  const dyCoverSrc = await page.locator('.rk-cover img').first().getAttribute('src');
  check('抖音封面地址是本地代理', String(dyCoverSrc).startsWith('/api/rankings/douyin/cover'), String(dyCoverSrc).slice(0, 40));
  await page.locator('.rk-panel').screenshot({ path: path.join(SHOTS, 'ranking-douyin.png') });

  // 抖音详情：有播放量/集数/出品方，没有评分
  await page.locator('.rk-item').first().click();
  await page.waitForSelector('.rk-detail', { timeout: 8000 });
  await page.waitForTimeout(400);
  const dyMetaKeys = await page.locator('.rk-detail-meta div span').allInnerTexts();
  check(
    '抖音弹窗有 热度/播放量/收藏/集数/出品方',
    ['热度', '播放量', '收藏', '集数', '出品方'].every((k) => dyMetaKeys.includes(k)),
    dyMetaKeys.join(','),
  );
  check('抖音弹窗没有评分（接口不提供）', !dyMetaKeys.includes('评分'), dyMetaKeys.join(','));
  const dyLink = page.locator('.modal-foot a', { hasText: '在抖音打开' });
  check('抖音弹窗底部是「在抖音打开」', (await dyLink.count()) === 1);
  check(
    '外链指向抖音短剧详情页',
    /iesdouyin\.com\/share\/playlet\/detail\/\d+/.test((await dyLink.getAttribute('href')) || ''),
    await dyLink.getAttribute('href'),
  );
  await page.screenshot({ path: path.join(SHOTS, 'ranking-douyin-detail.png'), fullPage: false });
  await page.click('.modal-close');
  await page.waitForTimeout(300);

  // 微信还没接，仍是占位
  await page.click('.rk-tab[data-platform="weixin"]');
  await page.waitForTimeout(300);
  const emptyText = await page.locator('.rk-empty').innerText();
  check('微信标签显示「即将上线」占位', emptyText.includes('即将上线'), emptyText.slice(0, 40));

  // 切回红果还在
  await page.click('.rk-tab[data-platform="hongguo"]');
  await page.waitForTimeout(500);
  check('切回红果榜单仍正常', (await page.locator('.rk-item').count()) === 20);
  check('切回红果下拉恢复显示', await page.locator('#rank-list').isVisible());

  // 不横向溢出
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('1440 宽下页面不横向溢出', overflow <= 1, `${overflow}px`);

  // 面板顺序：统计卡 → 榜单 → 编剧排行
  const order = await page.evaluate(() => {
    const panels = Array.from(document.querySelectorAll('#content > *')).map((el) => el.className);
    return panels;
  });
  check('榜单排在统计卡之后、编剧排行之前', order.findIndex((c) => c.includes('rk-panel')) === 1, order.join(' | '));

  check('没有 JS 报错', errs.length === 0, errs.join('; '));

  await browser.close();
  console.log(`\n${pass} 项通过 / ${fail} 项失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
