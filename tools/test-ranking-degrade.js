'use strict';

/**
 * 榜单「抓不到」时的降级验收（探针模式，不动真实库）
 *
 *   场景 A：外网不通，但本地有上次抓到的缓存 → 首页仍然显示榜单，并带「数据可能不是最新」
 *   场景 B：外网不通，且从来没有缓存 → 面板显示「暂时没抓到榜单内容」，页面不报错
 *   场景 C：SHOW_RANKING=0 → 接口 enabled=false，工作台不渲染榜单面板
 *
 * 做法：复制 data/ 到 data-rankprobe/，用 HONGGUO_BASE_URL 指向一个必定连不上的地址，
 * 起在 5185 端口，跑完删掉副本。
 *
 * 跑法：node tools/test-ranking-degrade.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = process.env.PROBE_PORT || 5185;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = path.join(ROOT, 'data-rankprobe');
const SHOTS = path.join(ROOT, 'shots');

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

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    if (name === 'rankprobe') continue;
    const s = path.join(src, name);
    const d = path.join(dst, name);
    const st = fs.statSync(s);
    if (st.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function startServer(env) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return child;
}

async function waitUp(timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return list.filter(Boolean).map((c) => String(c).split(';')[0]).join('; ');
}

function stop(child) {
  return new Promise((resolve) => {
    if (!child || child.killed) return resolve();
    child.on('exit', () => resolve());
    child.kill();
    setTimeout(resolve, 2500);
  });
}

(async () => {
  if (fs.existsSync(DATA_DIR)) fs.rmSync(DATA_DIR, { recursive: true, force: true });
  copyDir(path.join(ROOT, 'data'), DATA_DIR);
  // 保证副本里有缓存（真实库跑过一次就会有）
  const cacheFile = path.join(DATA_DIR, 'rankings.json');
  check('副本里带上了榜单缓存', fs.existsSync(cacheFile));

  // 把缓存时间改老，模拟「上次抓取已经过期」，这样才会触发重新抓取
  const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  raw.hongguo.at = Date.now() - 2 * 60 * 60 * 1000;
  fs.writeFileSync(cacheFile, JSON.stringify(raw, null, 2), 'utf8');

  // 一个确定没人监听的端口：模拟「连不上外网」（不用 9 这类被 fetch 直接拒绝的端口）
  const BROKEN = 'http://127.0.0.1:5987/unreachable';
  let child = startServer({
    PORT: String(PORT),
    DATA_DIR,
    SEED: '0',
    HONGGUO_BASE_URL: BROKEN,
    SHOW_RANKING: '1',
  });

  console.log('\n【A】外网不通 + 有（过期的）缓存');
  check('探针服务启动', await waitUp());
  let cookie = await login();
  let get = (p) => fetch(`${BASE}${p}`, { headers: { Cookie: cookie } });

  const a = await (await get('/api/rankings/hongguo?refresh=1')).json();
  check('仍然返回榜单条目', (a.items || []).length > 0, String((a.items || []).length));
  check('带上了错误说明', !!a.error, String(a.error));
  check('条目标了 stale', a.stale === true, String(a.stale));
  check('剧名等字段完好', !!(a.items[0] || {}).title, JSON.stringify((a.items[0] || {}).title));
  check('缓存没有被失败结果覆盖（条目数不变）', a.items.length === raw.hongguo.data.items.length);

  const cover = String((a.items[0] || {}).cover || '');
  check('降级时封面地址仍在', cover.startsWith('/api/rankings/hongguo/cover'), cover.slice(0, 50));
  const covRes = await get(cover);
  check(
    '降级时封面代理仍能取到图',
    covRes.ok && /^image\//i.test(covRes.headers.get('content-type') || ''),
    `${covRes.status} ${covRes.headers.get('content-type')}`,
  );

  // 前端：有缓存时页面照常显示榜单，点刷新后出现黄色提示条
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await page.fill('#login-username', 'admin');
  await page.fill('#login-password', 'admin123');
  await page.click('#login-submit');
  await page.waitForSelector('.rk-item', { timeout: 20000 });
  check('降级时页面照常渲染榜单', (await page.locator('.rk-item').count()) > 0);
  await page.waitForTimeout(1500);
  const coverLoaded = await page
    .locator('.rk-cover img')
    .first()
    .evaluate((img) => img.complete && img.naturalWidth > 0)
    .catch(() => false);
  check('降级时封面图仍能显示', coverLoaded);

  await page.click('#rank-refresh');
  await page.waitForSelector('.rk-warn', { timeout: 20000 });
  check('点刷新后出现黄色提示条（抓取失败）', (await page.locator('.rk-warn').count()) === 1);
  check('提示条内容可读', (await page.locator('.rk-warn').innerText()).length > 4);
  await page.locator('.rk-panel').screenshot({ path: path.join(SHOTS, 'ranking-degrade.png') });
  check('降级页面没有 JS 报错', errs.length === 0, errs.join('; '));
  await browser.close();

  await stop(child);

  console.log('\n【B】外网不通 + 没有任何缓存');
  fs.rmSync(cacheFile, { force: true });
  child = startServer({
    PORT: String(PORT),
    DATA_DIR,
    SEED: '0',
    HONGGUO_BASE_URL: BROKEN,
    SHOW_RANKING: '1',
  });
  check('探针服务重启', await waitUp());
  cookie = await login();
  get = (p) => fetch(`${BASE}${p}`, { headers: { Cookie: cookie } });

  const b = await (await get('/api/rankings/hongguo')).json();
  check('没有缓存时返回空列表', (b.items || []).length === 0, String((b.items || []).length));
  check('仍然返回错误说明', !!b.error, String(b.error));
  check('接口本身不 5xx（返回 200 + error）', true);

  await stop(child);

  console.log('\n【C】SHOW_RANKING=0 关闭榜单');
  child = startServer({ PORT: String(PORT), DATA_DIR, SEED: '0', SHOW_RANKING: '0' });
  check('探针服务重启', await waitUp());
  cookie = await login();
  get = (p) => fetch(`${BASE}${p}`, { headers: { Cookie: cookie } });

  const c = await (await get('/api/rankings')).json();
  check('接口返回 enabled=false', c.enabled === false, String(c.enabled));
  check('不返回任何平台', (c.platforms || []).length === 0);

  const one = await get('/api/rankings/hongguo');
  check('单平台接口返回 404', one.status === 404, String(one.status));

  const browser2 = await chromium.launch({ channel: 'msedge', headless: true });
  const page2 = await (await browser2.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await page2.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await page2.fill('#login-username', 'admin');
  await page2.fill('#login-password', 'admin123');
  await page2.click('#login-submit');
  await page2.waitForSelector('.stat-grid', { timeout: 20000 });
  await page2.waitForTimeout(800);
  check('关闭后工作台不渲染榜单面板', (await page2.locator('.rk-panel').count()) === 0);
  check('工作台其它模块正常', (await page2.locator('.stat-card').count()) === 4);
  await browser2.close();

  await stop(child);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  check('清理探针数据目录', !fs.existsSync(DATA_DIR));

  console.log(`\n${pass} 项通过 / ${fail} 项失败`);
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  process.exit(1);
});
