'use strict';

/**
 * 验收「原稿下载」权限：
 *  - 登录页不出现演示账号（默认开关关）
 *  - 编剧端：**认领了这本才能下原稿**
 *      · 剧本大厅里只有自己认领的那几行有「下载原稿」
 *      · 未认领的抽屉里没有入口，并提示「未认领，只能在线浏览」
 *      · 接口：未认领 403 / 已认领 200
 *  - 管理员端始终可下（行内 + 抽屉 + 接口）
 *  - WRITER_ORIGINAL_DOWNLOAD=0 时整体关掉，已认领也 403
 *
 *   node tools/test-original-download.js
 */

const { chromium } = require('playwright-core');
const fsx = require('fs');
const osx = require('os');
const pathx = require('path');
const { spawn } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:5178';

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({
    viewport: { width: 1560, height: 940 },
    deviceScaleFactor: 2,
    acceptDownloads: true,
  });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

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

  const login = async (u, p) => {
    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await page.fill('#login-username', u);
    await page.fill('#login-password', p);
    await page.click('#login-submit');
    await page.waitForSelector('.stat-card', { timeout: 15000 });
    await page.waitForTimeout(400);
  };

  // ---------- 1. 登录页没有演示账号 ----------
  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  const hintState = await page.evaluate(() => {
    const el = document.getElementById('login-hint');
    if (!el) return { exists: false };
    const box = el.getBoundingClientRect();
    return {
      exists: true,
      hidden: el.hidden,
      visible: box.width > 0 && box.height > 0 && getComputedStyle(el).display !== 'none',
    };
  });
  check('登录页有演示账号块（结构保留，便于以后恢复）', hintState.exists === true);
  check('演示账号块默认隐藏', hintState.hidden === true && hintState.visible === false);
  const visibleText = await page.$eval('#login-view', (e) => e.innerText);
  check('登录页可见文字不含「演示账号」', !visibleText.includes('演示账号'), visibleText.replace(/\n/g, ' / ').slice(0, 80));
  check('登录页可见文字不泄露密码', !visibleText.includes('admin123') && !visibleText.includes('bianju01'));
  await page.screenshot({ path: 'shots/50-login-clean.png' });

  // ---------- 2. 编剧端 ----------
  await login('bianju01', '123456');
  const roleTag = await page
    .$eval('#sidebar-user .meta span', (e) => e.textContent.trim())
    .catch(() => '');
  console.log(`  · 当前身份标记：${roleTag || '(未取到)'}`);

  await page.click('.nav-item[data-key="hall"]');
  await page.waitForSelector('#script-body tr', { timeout: 15000 });
  await page.waitForTimeout(400);

  const writerRowDl = await page.$$eval('#script-body tr', (trs) =>
    trs.map((tr) => ({
      title: (tr.querySelector('.cell-title') || {}).textContent || '',
      hasDl: !!tr.querySelector('[data-act="download"]'),
    })),
  );
  // 大厅里既有自己认领的、也有别人 / 待认领的：按钮只应该出现在自己那几行
  const hallWithDl = writerRowDl.filter((r) => r.hasDl).length;
  check(
    '剧本大厅里只有已认领的行有「下载原稿」',
    writerRowDl.length > 0 && hallWithDl > 0 && hallWithDl < writerRowDl.length,
    `${hallWithDl} / ${writerRowDl.length} 行有按钮`,
  );

  // 我的剧本
  await page.click('.nav-item[data-key="mine"]');
  await page.waitForTimeout(900);
  const mineRows = await page.$$('#script-body tr');
  const mineHasDl = await page.$$eval('#script-body tr', (trs) =>
    trs.filter((tr) => tr.querySelector('[data-act="download"]')).length,
  );
  // 规则：认领了才能下原稿 —— 「我的剧本」里全是已认领的，所以每行都该有按钮
  check('编剧端「我的剧本」行内有「下载原稿」按钮', mineHasDl > 0 && mineHasDl === mineRows.length, `${mineHasDl} / ${mineRows.length} 行`);

  // 抽屉：未认领的没有按钮，已认领的有
  await page.click('.nav-item[data-key="hall"]');
  await page.waitForSelector('#script-body tr .cell-title', { timeout: 15000 });
  await page.waitForTimeout(400);

  const ids = await page.evaluate(async () => {
    const r = await fetch('/api/scripts?pageSize=100');
    const d = await r.json();
    const items = d.items || [];
    const other = items.find((x) => x.originalFile && !x.myClaim);
    const mineS = items.find((x) => x.originalFile && x.myClaim);
    return { other: other && other.id, mine: mineS && mineS.id };
  });

  // 未认领的剧本 → 抽屉里没有下载入口
  await page.click(`[data-act="view"][data-id="${ids.other}"]`);
  await page.waitForSelector('.drawer', { timeout: 10000 });
  await page.waitForTimeout(400);
  const drawerText = await page.$eval('.drawer', (e) => e.textContent);
  check('未认领剧本的抽屉里没有「下载原稿」', !drawerText.includes('下载原稿'));
  const drawerDl = await page.$$('.drawer [data-dl-original]');
  check('未认领剧本的抽屉没有下载原稿 DOM 节点', drawerDl.length === 0);
  check('未认领剧本的抽屉提示「只能在线浏览」', drawerText.includes('未认领，只能在线浏览'));
  await page.screenshot({ path: 'shots/51-writer-drawer-no-download.png' });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // 已认领的剧本 → 抽屉里有下载入口
  await page.click(`[data-act="view"][data-id="${ids.mine}"]`);
  await page.waitForSelector('.drawer', { timeout: 10000 });
  await page.waitForTimeout(400);
  const drawerDlMine = await page.$$('.drawer [data-dl-original]');
  check('已认领剧本的抽屉里有「下载原稿」', drawerDlMine.length === 1);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // 编剧直接打接口：未认领 403、已认领 200
  const apiRes = await page.evaluate(async (id) => {
    const r = await fetch('/api/scripts?pageSize=100');
    const list = await r.json();
    const items = list.items || [];
    const other = items.find((x) => x.originalFile && !x.myClaim);
    const mineS = items.find((x) => x.originalFile && x.myClaim);
    const d1 = other ? await fetch(`/api/scripts/${other.id}/download?type=original`) : { status: 0 };
    const d2 = mineS ? await fetch(`/api/scripts/${mineS.id}/download?type=original`) : { status: 0 };
    return {
      other: d1.status,
      mine: d2.status,
      otherTitle: other ? other.title : '',
      mineTitle: mineS ? mineS.title : '',
    };
  }, ids.other);
  check('未认领的剧本下载原稿被拒（403）', apiRes.other === 403, `${apiRes.other} · ${apiRes.otherTitle}`);
  check('已认领的剧本可以下载原稿（200）', apiRes.mine === 200, `${apiRes.mine} · ${apiRes.mineTitle}`);

  // 交稿下载（自己的稿子）应仍然可用
  const subRes = await page.evaluate(async () => {
    const r = await fetch('/api/scripts?mine=1&pageSize=100');
    const list = await r.json();
    const s = (list.items || []).find((x) => x.myClaim && x.myClaim.submission);
    if (!s) return { code: 0, note: 'no-submission' };
    const d = await fetch(`/api/scripts/${s.id}/download?type=submission&writerId=${s.myClaim.writerId}`);
    return { code: d.status, note: s.title };
  });
  check('编剧仍可下载自己的交稿', subRes.code === 200, `${subRes.code} · ${subRes.note || ''}`);

  await page.click('#sidebar-user');
  await page.waitForSelector('#btn-logout', { timeout: 8000 });
  await page.click('#btn-logout');
  await page.waitForTimeout(800);

  // ---------- 3. 管理员端不受影响 ----------
  await login('admin', 'admin123');
  await page.click('.nav-item[data-key="scripts"]');
  await page.waitForSelector('#script-body tr .cell-title', { timeout: 15000 });
  await page.waitForTimeout(400);

  const adminRowDl = await page.$$eval('#script-body tr', (trs) =>
    trs.filter((tr) => tr.querySelector('[data-act="download"]')).length,
  );
  check('管理员端行内仍有「下载」按钮', adminRowDl > 0, `${adminRowDl} 行`);

  await page.locator('#script-body tr .cell-title').first().click();
  await page.waitForSelector('.drawer', { timeout: 10000 });
  await page.waitForTimeout(400);
  const adminDrawerDl = await page.$$('.drawer [data-dl-original]');
  check('管理员端抽屉仍有「下载原稿」按钮', adminDrawerDl.length === 1);
  await page.screenshot({ path: 'shots/52-admin-drawer-download.png' });

  // 管理员真的能下到文件
  const dl = await page.evaluate(async () => {
    const r = await fetch('/api/scripts?pageSize=100');
    const list = await r.json();
    const s = (list.items || []).find((x) => x.originalFile);
    const d = await fetch(`/api/scripts/${s.id}/download?type=original`);
    return { code: d.status, note: s.title, len: (await d.blob()).size };
  });
  check('管理员接口下载原稿成功', dl.code === 200 && dl.len > 0, `${dl.code} · ${dl.len}B · ${dl.note}`);

  check('页面无 JS 报错', errs.length === 0, errs.join(' | '));

  // ---------- 4. 开关能整体关掉（临时去掉 ≠ 永久删除） ----------
  // 用独立数据目录 + 环境变量起一个探针服务：SHOW_DEMO_ACCOUNTS 打开、WRITER_ORIGINAL_DOWNLOAD 关掉
  const probe = await startProbe();
  if (!probe.ok) {
    check('探针服务启动', false, probe.err);
  } else {
    try {
      const page2 = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
      await page2.goto(probe.base + '/console', { waitUntil: 'networkidle' });
      const flagPayload = await page2.evaluate(() => window.__FEATURE__ || null);
      check(
        '开关按环境变量生效（演示账号开、编剧下载关）',
        flagPayload && flagPayload.showDemoAccounts === true && flagPayload.writerOriginalDownload === false,
        JSON.stringify(flagPayload),
      );

      const hintVisible = await page2.evaluate(() => {
        const el = document.getElementById('login-hint');
        if (!el) return false;
        const box = el.getBoundingClientRect();
        return !el.hidden && box.width > 0 && box.height > 0;
      });
      check('开关打开后登录页重新显示演示账号', hintVisible === true);

      await page2.fill('#login-username', 'bianju01');
      await page2.fill('#login-password', '123456');
      await page2.click('#login-submit');
      await page2.waitForSelector('.stat-card', { timeout: 15000 });
      await page2.click('.nav-item[data-key="hall"]');
      await page2.waitForSelector('#script-body tr', { timeout: 15000 });
      await page2.waitForTimeout(400);
      const backDl = await page2.$$eval('#script-body tr', (trs) =>
        trs.filter((tr) => tr.querySelector('[data-act="download"]')).length,
      );
      check('关掉开关后编剧端「下载原稿」入口全部消失', backDl === 0, `${backDl} 行仍有`);

      // 即使这本是他自己认领的，也必须 403
      const backApi = await page2.evaluate(async () => {
        const r = await fetch('/api/scripts?pageSize=100');
        const list = await r.json();
        const items = list.items || [];
        const mineS = items.find((x) => x.originalFile && x.myClaim);
        if (!mineS) return { code: 0, note: 'no-mine-script' };
        const d = await fetch(`/api/scripts/${mineS.id}/download?type=original`);
        return { code: d.status, note: mineS.title };
      });
      check('关掉开关后已认领也下载不了（403）', backApi.code === 403, `${backApi.code} · ${backApi.note || ''}`);
      await page2.screenshot({ path: 'shots/53-restored-with-flags.png' });
      await page2.close();
    } finally {
      await stopProbe(probe);
    }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  await browser.close();
  process.exit(fail === 0 ? 0 : 1);
})();

/* ---------------- 探针服务：用环境变量打开两个开关 ---------------- */

const ROOTX = pathx.join(__dirname, '..');
const PROBE_PORT = 5179;
const PROBE_DIR = pathx.join(ROOTX, 'data-flagprobe');

function startProbe() {
  // 复制一份数据目录，避免探针服务写 lastLoginAt 影响主库
  if (fsx.existsSync(PROBE_DIR)) fsx.renameSync(PROBE_DIR, pathx.join(osx.tmpdir(), `flagprobe-old-${Date.now()}`));
  fsx.cpSync(pathx.join(ROOTX, 'data'), PROBE_DIR, { recursive: true });

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOTX,
    env: {
      ...process.env,
      PORT: String(PROBE_PORT),
      DATA_DIR: PROBE_DIR,
      SHOW_DEMO_ACCOUNTS: '1',
      WRITER_ORIGINAL_DOWNLOAD: '0',
    },
    stdio: 'ignore',
  });

  const base = `http://localhost:${PROBE_PORT}`;
  return (async () => {
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const r = await fetch(`${base}/healthz`);
        if (r.ok) return { ok: true, base, child };
      } catch {
        /* 还没起来 */
      }
    }
    child.kill();
    return { ok: false, err: '10s 内未监听端口' };
  })();
}

async function stopProbe(probe) {
  if (probe && probe.child) probe.child.kill();
  await new Promise((r) => setTimeout(r, 400));
  if (fsx.existsSync(PROBE_DIR)) {
    // 整体移走而不是逐个删：几百个小文件逐个删会拖慢（也可能被沙箱限流）
    fsx.renameSync(PROBE_DIR, pathx.join(osx.tmpdir(), `flagprobe-${Date.now()}`));
  }
}
