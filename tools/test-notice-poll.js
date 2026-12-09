'use strict';

/**
 * 审核消息通知的轮询策略验收：
 *   1. 登录后会拉一次未读数
 *   2. 定时器间隔是 120 秒（不是更短的间隔）
 *   3. 窗口 focus / 页面重新可见时会立刻补拉一次
 *   4. 点开面板才拉正文并标记已读
 *
 *   node tools/test-notice-poll.js
 *
 * 只读操作，不造业务数据；结束时会把标记已读还原成未读。
 */

const { chromium } = require('playwright-core');
const path = require('path');
const fs = require('fs');

const BASE = process.env.BASE || 'http://localhost:5178';
const DB_FILE = path.join(__dirname, '..', 'data', 'db.json');
const EXPECT_MS = 120000;

let pass = 0;
let fail = 0;
const check = (name, ok, extra) => {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`);
  }
};

(async () => {
  const dbBefore = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  const writer = dbBefore.users.find((u) => u.role === 'writer' && u.active !== false);
  const noticesBefore = (dbBefore.notices || []).filter((n) => n.userId === writer.id);
  const unreadBefore = noticesBefore.filter((n) => !n.readAt).length;

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  const unreadHits = [];
  const noticeHits = [];
  page.on('request', (r) => {
    const u = r.url();
    if (u.includes('/api/notices/unread')) unreadHits.push(Date.now());
    if (/\/api\/notices(\?|$)/.test(u)) noticeHits.push(Date.now());
  });

  console.log(`\n【1】登录后拉取未读数（账号 ${writer.username} / ${writer.name}）`);
  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  if (await page.locator('#login-username').isVisible()) {
    await page.fill('#login-username', writer.username);
    await page.fill('#login-password', '123456');
    await page.click('#login-submit');
  }
  await page.waitForSelector('.stat-card');
  await page.waitForTimeout(800);
  check('登录后拉取了一次未读数', unreadHits.length >= 1, `${unreadHits.length} 次`);

  console.log('\n【2】定时器间隔');
  const intervalOk = await page.evaluate(() => {
    // 从已加载的脚本里读常量（同源可 fetch 源码）
    return fetch('/app.js')
      .then((r) => r.text())
      .then((src) => {
        const m = src.match(/NOTICE_POLL_MS\s*=\s*(\d+)/);
        return m ? Number(m[1]) : 0;
      });
  });
  check(`轮询间隔是 ${EXPECT_MS / 1000} 秒`, intervalOk === EXPECT_MS, `${intervalOk} ms`);

  console.log('\n【3】focus / 重新可见时补拉');
  const before = unreadHits.length;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(700);
  check('focus 会立刻补拉一次', unreadHits.length > before, `${before} → ${unreadHits.length}`);

  const before2 = unreadHits.length;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(700);
  check('visibilitychange 会补拉（页面可见时）', unreadHits.length > before2, `${before2} → ${unreadHits.length}`);

  console.log('\n【4】短窗口内不会重复轰炸');
  const before3 = unreadHits.length;
  await page.waitForTimeout(3000);
  check('3 秒内没有额外请求（不是高频轮询）', unreadHits.length === before3, `+${unreadHits.length - before3} 次`);

  console.log('\n【5】点开面板才拉正文');
  const noticeBefore = noticeHits.length;
  await page.click('#btn-notices');
  await page.waitForTimeout(600);
  check('点开铃铛才请求通知列表', noticeHits.length > noticeBefore, `${noticeBefore} → ${noticeHits.length}`);
  const panelVisible = await page.locator('#notice-pop').isVisible();
  check('面板正常展开', panelVisible);

  if (unreadBefore > 0) {
    const dotHidden = await page.locator('#notice-dot').isHidden();
    check('查看后红点消失', dotHidden);

    const dbAfter = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    const unreadAfter = (dbAfter.notices || []).filter((n) => n.userId === writer.id && !n.readAt).length;
    check('未读数被清零', unreadAfter === 0, `之前 ${unreadBefore} 条 → 现在 ${unreadAfter} 条`);
  } else {
    console.log('  · 该账号当前没有未读通知，跳过红点断言（红点由 test-phase-flow.js 覆盖）');
  }

  check('页面无 JS 报错', errs.length === 0, errs.join(' | '));

  await browser.close();

  // 还原：把刚标记已读的还原成未读，避免影响后续人工演示
  if (unreadBefore > 0) {
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db.notices.forEach((n) => {
      if (n.userId === writer.id) n.readAt = null;
    });
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
    console.log(`\n（已还原：${writer.name} 的通知重新标为未读 ${unreadBefore} 条）`);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})();
