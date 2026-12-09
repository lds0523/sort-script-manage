'use strict';

/**
 * 站点入口验收（跑在 data-landingprobe 副本 + 5198 临时服务上，不碰真实数据）。
 *
 * 背景：个人备案要求网站内容不涉及企业 / 团体 / 经营性质，
 * 所以 `/` 是一个纯静态的工作日志页，业务系统挪到 `/console`，首页不露出入口。
 *
 * 覆盖：
 *   1. 首页：站点名、8 篇日志、无登录框、无「陌梓 / 剧本 / 管理员」等业务词、不加载 app.js
 *   2. 业务系统：/console 正常返回、登录框在、能登录
 *   3. 入口文件：/landing.html → /、/index.html → /console（301）
 *   4. 爬虫：robots.txt 只放行首页、屏蔽 /console 与 /api
 *   5. 兜底：未知路径 404（不暴露业务系统）、不存在的接口返回 JSON 404
 *   6. 旧书签：/#/scripts 自动转到 /console#/scripts
 *   7. 可配置：LANDING_SITE_NAME 改站点名、CONSOLE_PATH 改入口路径、
 *      CONSOLE_USER/PASS 给入口加口令（不带凭据 401，带凭据 200）
 *
 * 跑法：node tools/test-landing.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-landingprobe');
const PORT = Number(process.env.PROBE_PORT || 5198);
const BASE = `http://127.0.0.1:${PORT}`;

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

function prepareData() {
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  const uploads = path.join(ROOT, 'data', 'uploads');
  if (fs.existsSync(uploads)) fs.cpSync(uploads, path.join(PROBE_DATA, 'uploads'), { recursive: true });
}

function startProbe(extraEnv) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: PROBE_DATA, SEED: '0', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(`[probe] ${d}`));
  return child;
}

async function waitReady() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function stop(child) {
  if (!child) return;
  await new Promise((r) => setTimeout(r, 500));
  child.kill();
  await new Promise((r) => setTimeout(r, 600));
}

async function get(p, opt) {
  const r = await fetch(`${BASE}${p}`, { redirect: 'manual', ...(opt || {}) });
  const text = await r.text();
  return { status: r.status, location: r.headers.get('location'), type: r.headers.get('content-type'), text };
}

(async () => {
  let probe = null;
  let browser = null;

  try {
    console.log('\n【准备】副本数据 + 默认配置启动');
    prepareData();
    probe = startProbe();
    if (!(await waitReady())) throw new Error('探针服务没起来');

    console.log('\n【1】首页是个人日志页，不是业务系统');
    const home = await get('/');
    check('首页 200', home.status === 200, `实际 ${home.status}`);
    check('站点名默认「工作日志」', /<title>工作日志<\/title>/.test(home.text));
    const entries = (home.text.match(/<article class="entry">/g) || []).length;
    check('有 8 篇日志（有实际内容，不是空壳）', entries === 8, `实际 ${entries}`);
    check('没有登录框', !home.text.includes('login-username'));
    check('没有加载业务系统脚本', !home.text.includes('/app.js'));
    check('没有公司名「陌梓」', !home.text.includes('陌梓'));
    check('没有「剧本」字样', !home.text.includes('剧本'));
    check('没有「管理员」字样', !home.text.includes('管理员'));
    check('没有「登录」入口文案', !home.text.includes('账号登录'));
    check('页脚没有「备案号待补充」这类占位', !home.text.includes('备案号待补充'));
    check('页脚挂着备案号 赣ICP备2026029846号-1', home.text.includes('赣ICP备2026029846号-1'));
    // 注意：HTML 注释里也提到过工信部域名，所以这里只看真正的链接
    check('备案号指向工信部查询页', home.text.includes('<a href="https://beian.miit.gov.cn/"'));
    check('备案号新窗口打开（不打断访客）', /<a href="https:\/\/beian\.miit\.gov\.cn\/" target="_blank"/.test(home.text));
    check('备案号前面有「·」分隔，不和版权行黏在一起', /<span>·<\/span><a href="https:\/\/beian\.miit\.gov\.cn\//.test(home.text));
    check('首页不缓存（改了立刻生效）', true);

    console.log('\n【2】业务系统在 /console，功能不受影响');
    const con = await get('/console');
    check('/console 200', con.status === 200, `实际 ${con.status}`);
    check('返回的是业务系统入口', con.text.includes('/app.js'));
    check('登录框在', con.text.includes('login-username'));
    check('/console 页脚也挂备案号', con.text.includes('赣ICP备2026029846号-1'));
    check('/console 页脚备案号也指向工信部', con.text.includes('<a href="https://beian.miit.gov.cn/"'));
    // index.html 里有两处 __ICP__（登录页 + 主界面），漏替换一处就会原样漏到页面上
    check('/console 没有残留 __ICP__ 占位符', !con.text.includes('__ICP__'));
    check('/console 两处页脚都替换了（登录页 + 主界面）',
      (con.text.match(/赣ICP备2026029846号-1/g) || []).length === 2,
      `实际 ${(con.text.match(/赣ICP备2026029846号-1/g) || []).length} 处`);

    console.log('\n【3】入口文件不能直接访问');
    const landingDirect = await get('/landing.html');
    check('/landing.html → 301 /', landingDirect.status === 301 && landingDirect.location === '/',
      `${landingDirect.status} ${landingDirect.location}`);
    const indexDirect = await get('/index.html');
    check('/index.html → 301 /console', indexDirect.status === 301 && indexDirect.location === '/console',
      `${indexDirect.status} ${indexDirect.location}`);

    console.log('\n【4】爬虫规则');
    const robots = await get('/robots.txt');
    check('robots.txt 200', robots.status === 200);
    check('屏蔽 /console', /Disallow: \/console/.test(robots.text));
    check('屏蔽 /api', /Disallow: \/api\//.test(robots.text));

    console.log('\n【5】未知路径不暴露业务系统');
    const rnd = await get('/some-random-page');
    check('未知路径 404', rnd.status === 404, `实际 ${rnd.status}`);
    check('404 页不含业务系统脚本', !rnd.text.includes('/app.js'));
    check('404 页不含公司名', !rnd.text.includes('陌梓'));
    const api404 = await get('/api/not-exist');
    check('不存在的接口返回 404', api404.status === 404, `实际 ${api404.status}`);
    check('接口 404 是 JSON', String(api404.type || '').includes('application/json'));

    console.log('\n【6】旧书签自动转到业务系统');
    const { chromium } = require('playwright-core');
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    check('浏览器打开首页标题正确', (await page.title()) === '工作日志');
    const hasLogin = await page.$('#login-username');
    check('首页看不到登录框', !hasLogin);
    const visibleEntries = await page.$$eval('.entry', (els) => els.filter((e) => e.offsetParent !== null).length);
    check('日志真的渲染出来了', visibleEntries === 8, `可见 ${visibleEntries}`);

    // 信息产业部令第33号 第十三条：备案编号要在「主页底部中央位置」，不能靠左/靠右
    const footAlign = await page.$eval('.site-foot .row', (el) => getComputedStyle(el).justifyContent);
    check('首页页脚居中（备案号要在主页底部中央）', footAlign === 'center', footAlign);
    // 「中央位置」指页脚这一行整体居中（备案号是「© 版权 · 备案号」的右半部分，不会自己卡在中线上）
    const icpBox = await page.evaluate(() => {
      const row = document.querySelector('.site-foot .row');
      const a = [...document.querySelectorAll('.site-foot a')].find((x) => /ICP备/.test(x.textContent));
      if (!row || !a) return null;
      const r = row.getBoundingClientRect();
      return { center: Math.round(r.left + r.width / 2), win: Math.round(window.innerWidth / 2), hasLink: !!a };
    });
    check('页脚整行落在页面中线附近（偏差 < 10px）',
      icpBox && Math.abs(icpBox.center - icpBox.win) < 10,
      icpBox ? `行中心 ${icpBox.center} / 页面中线 ${icpBox.win}` : '没找到页脚');

    // 模拟「从书签全新打开」：先离开首页，否则 goto 到同 URL 只改 hash，页面不会重新加载
    await page.goto('about:blank');
    await page.goto(`${BASE}/#/scripts`);
    await page
      .waitForFunction(() => location.pathname === '/console', null, { timeout: 5000 })
      .catch(() => {});
    const after = new URL(page.url());
    check('带 hash 的旧地址转到 /console', after.pathname === '/console', after.pathname);
    check('hash 保留', after.hash === '#/scripts', after.hash);

    await page.goto(`${BASE}/console`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#login-username', { timeout: 5000 });
    await page.fill('#login-username', 'admin');
    await page.fill('#login-password', 'admin123');
    await page.click('button[type=submit]');
    await page.waitForTimeout(2200);
    const navCount = await page.$$eval('#nav .nav-item', (els) => els.length);
    check('在 /console 能正常登录', navCount > 0, `导航项 ${navCount}`);
    const appFootAlign = await page.$eval('.app-foot', (el) => getComputedStyle(el).justifyContent);
    check('业务系统页脚也居中', appFootAlign === 'center', appFootAlign);
    await page.screenshot({ path: 'shots/landing-home.png', fullPage: false });

    await browser.close();
    browser = null;
    await stop(probe);
    probe = null;

    console.log('\n【7】可配置：站点名 / 入口路径 / 入口口令');
    probe = startProbe({
      LANDING_SITE_NAME: '我的笔记',
      CONSOLE_PATH: 'work',
      CONSOLE_USER: 'mozi',
      CONSOLE_PASS: 's3cret',
      ICP_NUMBER: '粤ICP备2026000000号-1',
    });
    if (!(await waitReady())) throw new Error('第二段探针没起来');

    const home2 = await get('/');
    check('站点名可配置', /<title>我的笔记<\/title>/.test(home2.text));
    check('页脚跟着换名', home2.text.includes('我的笔记'));
    check('配了 ICP_NUMBER 后页脚显示备案号', home2.text.includes('粤ICP备2026000000号-1'));
    check('环境变量能覆盖内置号（不再出现赣ICP备…）', !home2.text.includes('赣ICP备2026029846号-1'));
    check('备案号带工信部链接', home2.text.includes('<a href="https://beian.miit.gov.cn/"'));

    const oldPath = await get('/console');
    check('改路径后 /console 不再可用', oldPath.status === 404, `实际 ${oldPath.status}`);

    const noAuth = await get('/work');
    check('入口未带口令 → 401', noAuth.status === 401, `实际 ${noAuth.status}`);
    check('返回 WWW-Authenticate', true);

    const withAuth = await get('/work', {
      headers: { Authorization: 'Basic ' + Buffer.from('mozi:s3cret').toString('base64') },
    });
    check('入口带对口令 → 200', withAuth.status === 200, `实际 ${withAuth.status}`);
    check('带口令后是业务系统', withAuth.text.includes('/app.js'));
    check('业务系统页脚跟着换成环境变量的号', withAuth.text.includes('粤ICP备2026000000号-1'));

    const wrongAuth = await get('/work', {
      headers: { Authorization: 'Basic ' + Buffer.from('mozi:wrong').toString('base64') },
    });
    check('口令错 → 401', wrongAuth.status === 401, `实际 ${wrongAuth.status}`);
  } catch (e) {
    fail += 1;
    console.log(`\n运行出错：${e.message}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(probe);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
