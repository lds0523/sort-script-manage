'use strict';

/**
 * 验收「编剧可以自己修改账号名称」：
 *  - 账号设置里姓名可编辑，登录账号只读
 *  - 改完侧栏 / 顶栏 / 编剧下拉 / 剧本列表里的名字全部跟着变（冗余字段同步）
 *  - 空名、超长、重名被拦
 *  - 改完还能用原密码登录（改名不动账号密码）
 *  - 收尾把名字改回去
 *
 *   node tools/test-rename-self.js
 */

const { chromium } = require('playwright-core');

const BASE = process.env.BASE || 'http://localhost:5178';
const USER = { username: 'bianju02', password: '123456' };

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

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const errs = [];

  const newPage = async (u, p) => {
    const ctx = await browser.newContext({ viewport: { width: 1560, height: 940 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errs.push(e.message));
    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await page.fill('#login-username', u);
    await page.fill('#login-password', p);
    await page.click('#login-submit');
    await page.waitForSelector('.stat-card', { timeout: 15000 });
    await page.waitForTimeout(400);
    return page;
  };

  const w = await newPage(USER.username, USER.password);
  const admin = await newPage('admin', 'admin123');

  const me0 = await w.evaluate(async () => (await (await fetch('/api/auth/me')).json()).user);
  const ORIGINAL = me0.name;
  console.log(`\n原始姓名：${ORIGINAL}（${me0.username}）`);
  const NEWNAME = `三月改名${Date.now() % 1000}`;

  // ---------- 1. 弹窗里姓名可编辑 ----------
  console.log('\n【1】账号设置弹窗');
  await w.click('#sidebar-user');
  await w.waitForSelector('#acc-name', { timeout: 8000 });
  const modalText = await w.$eval('.modal', (e) => e.textContent);
  check('有姓名输入框', (await w.$('#acc-name')) !== null);
  check('姓名输入框带当前名字', (await w.inputValue('#acc-name')) === ORIGINAL);
  check('提示登录账号不可修改', modalText.includes(me0.username) && modalText.includes('不可修改'));
  check('不再把姓名做成只读展示', !modalText.includes('角色'));
  await w.screenshot({ path: 'shots/57-account-modal.png' });

  // ---------- 2. 校验 ----------
  console.log('\n【2】输入校验');
  await w.fill('#acc-name', '   ');
  await w.click('#acc-save');
  await w.waitForTimeout(300);
  let errText = await w.$eval('#acc-error', (e) => (e.hidden ? '' : e.textContent));
  check('空名字被拦', errText.includes('请输入姓名'), errText);

  await w.fill('#acc-name', '初七'); // 已存在的编剧名
  await w.click('#acc-save');
  await w.waitForTimeout(600);
  errText = await w.$eval('#acc-error', (e) => (e.hidden ? '' : e.textContent));
  check('重名被拦', errText.includes('已被占用'), errText);

  const maxlen = await w.getAttribute('#acc-name', 'maxlength');
  check('输入框限制 20 字', maxlen === '20', `maxlength=${maxlen}`);
  const longRes = await w.evaluate(async () => {
    const r = await fetch('/api/auth/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '这个名字特别特别特别特别特别特别特别长超过二十个字了' }),
    });
    return { code: r.status, body: await r.json() };
  });
  check('超长名字被服务端拦下（400）', longRes.code === 400, `${longRes.code} ${longRes.body.error || ''}`);

  // ---------- 3. 正常改名 ----------
  console.log('\n【3】改名生效');
  await w.fill('#acc-name', NEWNAME);
  await w.click('#acc-save');
  await w.waitForSelector('.toast', { timeout: 10000 });
  await w.waitForTimeout(1200);
  const toastText = await w.$eval('.toast', (e) => e.textContent);
  check('提示改名成功', toastText.includes(NEWNAME), toastText);

  const sideName = await w.$eval('#sidebar-user .meta strong', (e) => e.textContent.trim());
  const topName = await w.$eval('#topbar-name', (e) => e.textContent.trim());
  const avatar = await w.$eval('#sidebar-user .avatar', (e) => e.textContent.trim());
  check('侧栏名字已更新', sideName === NEWNAME, sideName);
  check('顶栏名字已更新', topName === NEWNAME, topName);
  check('头像首字已更新', avatar === NEWNAME.slice(0, 1), avatar);

  const me1 = await w.evaluate(async () => (await (await fetch('/api/auth/me')).json()).user);
  check('接口返回新名字', me1.name === NEWNAME, me1.name);
  check('登录账号未变', me1.username === me0.username, me1.username);
  check('角色未变', me1.role === me0.role, me1.role);

  // ---------- 4. 冗余字段同步 ----------
  console.log('\n【4】认领记录 / 上传人 同步');
  const sync = await admin.evaluate(async ({ oldName, newName }) => {
    const meta = await (await fetch('/api/meta')).json();
    const list = await (await fetch('/api/scripts?pageSize=100')).json();
    const rows = list.items || [];
    const claimNames = [];
    const uploaderNames = [];
    for (const s of rows) {
      for (const c of s.claims || []) claimNames.push(c.writerName);
      if (s.uploader) uploaderNames.push(s.uploader.name);
    }
    return {
      metaWriters: meta.writers.map((x) => x.name),
      claimHasOld: claimNames.filter((n) => n === oldName).length,
      claimHasNew: claimNames.filter((n) => n === newName).length,
      uploadHasOld: uploaderNames.filter((n) => n === oldName).length,
      uploadHasNew: uploaderNames.filter((n) => n === newName).length,
    };
  }, { oldName: ORIGINAL, newName: NEWNAME });

  check('筛选下拉里出现新名字', sync.metaWriters.includes(NEWNAME), sync.metaWriters.join('、'));
  check('筛选下拉里没有旧名字', !sync.metaWriters.includes(ORIGINAL));
  check('认领记录里没有旧名字', sync.claimHasOld === 0, `旧=${sync.claimHasOld}`);
  check('认领记录里已是新名字', sync.claimHasNew > 0, `新=${sync.claimHasNew} 条`);
  if (sync.uploadHasOld || sync.uploadHasNew) {
    check('上传人字段没有旧名字', sync.uploadHasOld === 0, `旧=${sync.uploadHasOld}`);
    check('上传人字段已是新名字', sync.uploadHasNew > 0, `新=${sync.uploadHasNew} 条`);
  } else {
    console.log('  · 该编剧没有上传过剧本，跳过「上传人」同步断言');
  }

  // 管理员端剧本列表里「编剧」列也是新名字（管理员页面是改名之前打开的，先刷新拿新下拉）
  await admin.reload({ waitUntil: 'networkidle' });
  await admin.waitForSelector('.stat-card', { timeout: 15000 });
  await admin.click('.nav-item[data-key="scripts"]');
  await admin.waitForSelector('#script-body tr', { timeout: 15000 });
  await admin.waitForTimeout(400);
  await admin.selectOption('#f-writer', { label: NEWNAME });
  await admin.waitForTimeout(800);
  const filtered = await admin.$$eval('#script-body tr td:nth-child(5)', (els) =>
    els.map((e) => e.textContent.trim()),
  );
  check(
    `管理员按「${NEWNAME}」筛选正常`,
    filtered.length > 0 && filtered.every((t) => t.includes(NEWNAME)),
    `${filtered.length} 条`,
  );

  // ---------- 4b. 上传人也跟着改名（用有上传记录的编剧验证） ----------
  console.log('\n【4b】上传人字段同步');
  const mel = await newPage('bianju06', '123456');
  const melName = (await mel.evaluate(async () => (await (await fetch('/api/auth/me')).json()).user.name));
  const melNew = `${melName}改名${Date.now() % 1000}`;
  const upBefore = await admin.evaluate(async (n) => {
    const list = await (await fetch('/api/scripts?pageSize=100')).json();
    return (list.items || []).filter((s) => s.uploader && s.uploader.name === n).length;
  }, melName);
  if (!upBefore) {
    console.log('  · 该编剧没有上传过剧本，跳过');
  } else {
    await mel.evaluate(async (n) => {
      await fetch('/api/auth/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: n }),
      });
    }, melNew);
    const upAfter = await admin.evaluate(async ({ o, n }) => {
      const list = await (await fetch('/api/scripts?pageSize=100')).json();
      const rows = list.items || [];
      return {
        old: rows.filter((s) => s.uploader && s.uploader.name === o).length,
        new: rows.filter((s) => s.uploader && s.uploader.name === n).length,
      };
    }, { o: melName, n: melNew });
    check('上传人字段没有旧名字', upAfter.old === 0, `旧=${upAfter.old}`);
    check('上传人字段已换成新名字', upAfter.new === upBefore, `新=${upAfter.new} / 原 ${upBefore}`);
    await mel.evaluate(async (n) => {
      await fetch('/api/auth/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: n }),
      });
    }, melName);
  }

  // ---------- 5. 改名不影响登录 ----------
  console.log('\n【5】改名不影响登录');
  const ctx2 = await browser.newContext();
  const p2 = await ctx2.newPage();
  await p2.goto(BASE + '/console', { waitUntil: 'networkidle' });
  await p2.fill('#login-username', USER.username);
  await p2.fill('#login-password', USER.password);
  await p2.click('#login-submit');
  const relogin = await p2
    .waitForSelector('.stat-card', { timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  check('原账号密码仍可登录', relogin === true);
  if (relogin) {
    const n = await p2.$eval('#sidebar-user .meta strong', (e) => e.textContent.trim());
    check('重新登录后显示新名字', n === NEWNAME, n);
  }
  await ctx2.close();

  // ---------- 6. 改回去 ----------
  console.log('\n【6】改回原名');
  const back = await w.evaluate(async (n) => {
    const r = await fetch('/api/auth/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: n }),
    });
    return { code: r.status, body: await r.json() };
  }, ORIGINAL);
  check('改回原名成功', back.code === 200 && back.body.user.name === ORIGINAL, back.body.user && back.body.user.name);

  const restore = await admin.evaluate(async ({ oldName, newName }) => {
    const list = await (await fetch('/api/scripts?pageSize=100')).json();
    const names = [];
    for (const s of list.items || []) for (const c of s.claims || []) names.push(c.writerName);
    return {
      oldCount: names.filter((n) => n === oldName).length,
      newCount: names.filter((n) => n === newName).length,
    };
  }, { oldName: ORIGINAL, newName: NEWNAME });
  check('改回后认领记录恢复旧名字', restore.oldCount > 0 && restore.newCount === 0, `旧=${restore.oldCount} 新=${restore.newCount}`);

  check('页面无 JS 报错', errs.length === 0, errs.join(' | '));

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  await browser.close();
  process.exit(fail === 0 ? 0 : 1);
})();
