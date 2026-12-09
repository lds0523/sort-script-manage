'use strict';

/**
 * 删除编剧账号验收（跑在 data-delprobe 副本 + 5188 临时服务上，不碰真实数据）。
 *
 * 规则（2026-11 调整）：
 *   - 没写完的认领（创作中 / 待审核 / 已驳回，含已推进到完本阶段的）→ 退回「待领取」，
 *     该编剧在这些剧本上提交的稿件文件一并删除；
 *   - 已完成的（完本已通过 / 已售）→ 原样保留，归属、稿件、审核结论都不动；
 *   - 释放痕迹归档进 releases（accountDeleted=true），历史释放记录补「账号已注销」；
 *   - 创建者已注销的原创剧本没人能再认领，标记 orphaned 并允许管理员删除。
 *
 * 覆盖：
 *   1. 四类未完成状态都退回待领取（A 未交稿 / B 待审核 / C 一卡创作中 / D 完本创作中）
 *   2. 完本阶段也能退（绕过「完本不能取消认领」的限制）
 *   3. 稿件文件真的删掉了：当前版本 + 各阶段归档版本
 *   4. 已完成（E 已售 / F 完本已通过）保持不动：认领、稿件、文件都在
 *   5. 返回的统计数字对得上（released / kept / filesDeleted）
 *   6. 账号删掉后登录失败、账号列表里没有、编剧排行里没有、交稿记录里没有
 *   7. 原创剧本：创建者注销后标记 orphaned，管理员可以删掉
 *
 * 跑法：node tools/test-writer-delete.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-delprobe');
const UPLOADS = path.join(PROBE_DATA, 'uploads');
const PORT = Number(process.env.PROBE_PORT || 5188);
const BASE = `http://127.0.0.1:${PORT}`;
const SAMPLE = path.join(ROOT, 'data', 'samples', '样章-都市甜宠.docx');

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

/* ---------------- 副本数据 ---------------- */

function prepareData() {
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  fs.cpSync(path.join(ROOT, 'data', 'uploads'), UPLOADS, { recursive: true });

  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.claimLogs = [];
  db.notices = [];
  (db.scripts || []).forEach((s) => {
    s.claims = [];
    s.releases = [];
    delete s.orphanedAt;
    delete s.orphanedReason;
  });
  fs.writeFileSync(file, JSON.stringify(db, null, 2));
}

function readDB() {
  return JSON.parse(fs.readFileSync(path.join(PROBE_DATA, 'db.json'), 'utf8'));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 临时服务 ---------------- */

let log = '';
function startProbe() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: PROBE_DATA, SEED: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => {
    log += String(d);
  });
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
    await wait(200);
  }
  return false;
}

async function stop(child) {
  if (!child) return;
  await wait(1200);
  child.kill();
  await wait(700);
}

/* ---------------- HTTP 工具 ---------------- */

const cookies = new Map();

async function login(username, password) {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const setCookie = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')];
  const raw = (setCookie || []).filter(Boolean).map((c) => c.split(';')[0]).join('; ');
  if (!r.ok) throw new Error(`登录失败 ${username}：${r.status}`);
  cookies.set(username, raw);
  return raw;
}

async function call(who, method, url, body) {
  const headers = { Cookie: cookies.get(who) || '' };
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await fetch(`${BASE}${url}`, { method, headers, body: payload });
  let data = null;
  try {
    data = await r.json();
  } catch {
    /* 非 JSON */
  }
  return { status: r.status, data };
}

async function createWriter(username, name, password) {
  const res = await call('admin', 'POST', '/api/writers', { username, name, password });
  if (res.status !== 200) throw new Error(`创建编剧失败：${res.status} ${JSON.stringify(res.data)}`);
  return res.data.user;
}

async function uploadScript(title) {
  const fd = new FormData();
  fd.append('title', title);
  fd.append('type', 'AI真人剧');
  fd.append('genre', '都市');
  fd.append('tags', '注销验收');
  fd.append('claimLimit', '1');
  fd.append('file', new Blob([fs.readFileSync(SAMPLE)]), `${title}.docx`);
  const res = await call('admin', 'POST', '/api/scripts', fd);
  if (res.status !== 200) throw new Error(`上传剧本失败：${res.status} ${JSON.stringify(res.data)}`);
  return res.data.script;
}

async function claim(who, scriptId) {
  const res = await call(who, 'POST', `/api/scripts/${scriptId}/claim`, {});
  if (res.status !== 200) throw new Error(`认领失败：${res.status} ${JSON.stringify(res.data)}`);
  return res.data.script;
}

async function submit(who, scriptId, fileName) {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(SAMPLE)]), fileName);
  fd.append('note', '注销验收稿');
  const res = await call(who, 'POST', `/api/scripts/${scriptId}/submit`, fd);
  if (res.status !== 200) throw new Error(`交稿失败：${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

async function review(claimId, action, comment = '验收通过') {
  const res = await call('admin', 'POST', `/api/submissions/${claimId}/review`, { action, comment });
  if (res.status !== 200) throw new Error(`审核失败 ${action}：${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

function scriptIn(db, id) {
  return (db.scripts || []).find((s) => s.id === id) || null;
}

function fileExists(storedName) {
  return !!storedName && fs.existsSync(path.join(UPLOADS, storedName));
}

/* ---------------- 主流程 ---------------- */

(async () => {
  let probe = null;
  try {
    console.log('\n【准备】副本数据 + 建账号 + 上传 6 个剧本');
    prepareData();
    probe = startProbe();
    if (!(await waitReady())) throw new Error('探针服务没起来');

    await login('admin', 'admin123');
    const writer = await createWriter('delwriter', '注销测试', 'pw123456');
    await login('delwriter', 'pw123456');

    const titles = {
      A: '注销验收-未交稿A',
      B: '注销验收-待审核B',
      C: '注销验收-一卡C',
      D: '注销验收-完本D',
      E: '注销验收-已售E',
      F: '注销验收-已通过F',
    };
    const ids = {};
    for (const [k, t] of Object.entries(titles)) {
      const s = await uploadScript(t);
      ids[k] = s.id;
    }
    check('6 个剧本上传成功', Object.keys(ids).length === 6);

    console.log('\n【造场景】四类未完成 + 两类已完成');
    // A：只认领，不交稿
    await claim('delwriter', ids.A);
    // B：策划案待审核
    await claim('delwriter', ids.B);
    await submit('delwriter', ids.B, 'B-策划案.docx');
    // C：策划案通过 → 一卡创作中（历史里留一份稿件）
    await claim('delwriter', ids.C);
    await submit('delwriter', ids.C, 'C-策划案.docx');
    let detail = await call('admin', 'GET', `/api/scripts/${ids.C}`);
    await review(detail.data.script.claims[0].id, 'approve');
    // D：策划案 + 一卡通过 → 完本阶段（当前有稿），完本也要能退
    await claim('delwriter', ids.D);
    await submit('delwriter', ids.D, 'D-策划案.docx');
    detail = await call('admin', 'GET', `/api/scripts/${ids.D}`);
    const dClaimId = detail.data.script.claims[0].id;
    await review(dClaimId, 'approve');
    await submit('delwriter', ids.D, 'D-一卡.docx');
    await review(dClaimId, 'approve');
    await submit('delwriter', ids.D, 'D-二卡.docx');
    await review(dClaimId, 'approve');
    await submit('delwriter', ids.D, 'D-完本.docx');
    // E：完本通过 → 标记已售（完成后不动）
    await claim('delwriter', ids.E);
    await submit('delwriter', ids.E, 'E-策划案.docx');
    detail = await call('admin', 'GET', `/api/scripts/${ids.E}`);
    const eClaimId = detail.data.script.claims[0].id;
    await review(eClaimId, 'approve');
    await submit('delwriter', ids.E, 'E-一卡.docx');
    await review(eClaimId, 'approve');
    await submit('delwriter', ids.E, 'E-二卡.docx');
    await review(eClaimId, 'approve');
    await submit('delwriter', ids.E, 'E-完本.docx');
    await review(eClaimId, 'approve');
    await review(eClaimId, 'sold');
    // 已售不占持有名额，可以再领 F
    await claim('delwriter', ids.F);
    await submit('delwriter', ids.F, 'F-策划案.docx');
    detail = await call('admin', 'GET', `/api/scripts/${ids.F}`);
    const fClaimId = detail.data.script.claims[0].id;
    await review(fClaimId, 'approve');
    await submit('delwriter', ids.F, 'F-一卡.docx');
    await review(fClaimId, 'approve');
    await submit('delwriter', ids.F, 'F-二卡.docx');
    await review(fClaimId, 'approve');
    await submit('delwriter', ids.F, 'F-完本.docx');
    await review(fClaimId, 'approve');

    await wait(1200);
    const before = readDB();
    const sBefore = {};
    ['A', 'B', 'C', 'D', 'E', 'F'].forEach((k) => {
      sBefore[k] = scriptIn(before, ids[k]);
    });
    const bFile = sBefore.B.claims[0].submission.storedName;
    const cHistoryFile = sBefore.C.claims[0].history[0].submission.storedName;
    const dHistoryFiles = sBefore.D.claims[0].history.map((h) => h.submission.storedName);
    const dFile = sBefore.D.claims[0].submission.storedName;
    const eFile = sBefore.E.claims[0].submission.storedName;
    const fFile = sBefore.F.claims[0].submission.storedName;

    check('B 待审核（有稿）', sBefore.B.claims[0].submission && !sBefore.B.claims[0].review);
    check('C 已进一卡（策划案稿归档）', sBefore.C.claims[0].phase === 'card' && sBefore.C.claims[0].history.length === 1);
    check('D 已到完本（有当前稿 + 三份归档）', sBefore.D.claims[0].phase === 'full' && sBefore.D.claims[0].history.length === 3);
    check('E 已售', sBefore.E.claims[0].review.status === 'sold');
    check('F 完本已通过', sBefore.F.claims[0].review.status === 'approved');
    check(
      '删除前稿件文件都在',
      [bFile, cHistoryFile, dFile, ...dHistoryFiles, eFile, fFile].every(fileExists),
      [bFile, cHistoryFile, dFile, ...dHistoryFiles, eFile, fFile].join(','),
    );

    console.log('\n【执行】删除编剧账号');
    const del = await call('admin', 'DELETE', `/api/writers/${writer.id}`);
    check('删除接口返回 200', del.status === 200, JSON.stringify(del.data));
    check('退回 4 个剧本', del.data.released === 4, String(del.data.released));
    check('保留 2 个已完成剧本', del.data.kept === 2, String(del.data.kept));
    check('删除 6 份稿件（B1 + C1 + D4）', del.data.filesDeleted === 6, String(del.data.filesDeleted));
    check('提示文案包含「退回待领取」', /退回待领取/.test(del.data.message || ''), del.data.message);

    await wait(500);
    const after = readDB();
    const sAfter = {};
    ['A', 'B', 'C', 'D', 'E', 'F'].forEach((k) => {
      sAfter[k] = scriptIn(after, ids[k]);
    });

    console.log('\n【校验】未完成的都回到待领取');
    ['A', 'B', 'C', 'D'].forEach((k) => {
      const s = sAfter[k];
      const r = (s.releases || [])[0] || {};
      check(`${k} 已无认领`, s.claims.length === 0);
      check(`${k} 归档了释放记录`, (s.releases || []).length === 1);
      check(`${k} 记录标记账号注销`, r.accountDeleted === true && r.filesDeleted === true);
      check(`${k} 归档保留原编剧名`, String(r.writerName || '').includes('注销测试') && String(r.writerName).includes('（账号已注销）'));
      check(`${k} 归档里不再留物理文件名`, !r.submission || r.submission.storedName === null);
    });
    check('D 完本阶段的稿子也退掉了', sAfter.D.claims.length === 0 && sAfter.D.releases[0].phase === 'full');

    console.log('\n【校验】稿件文件真的删了');
    check('B 当前稿文件已删除', !fileExists(bFile));
    check('C 归档稿文件已删除', !fileExists(cHistoryFile));
    check('D 当前稿文件已删除', !fileExists(dFile));
    check('D 三份归档稿文件已删除', dHistoryFiles.every((f) => !fileExists(f)));

    console.log('\n【校验】已完成的原样保留');
    check('E 认领还在', sAfter.E.claims.length === 1);
    check('E 仍记为已售', sAfter.E.claims[0].review.status === 'sold');
    check('E 归属仍是原编剧', String(sAfter.E.claims[0].writerId) === String(writer.id));
    check('E 编剧名保留', sAfter.E.claims[0].writerName === '注销测试');
    check('E 稿件文件还在', fileExists(eFile));
    check('F 认领还在且已通过', sAfter.F.claims.length === 1 && sAfter.F.claims[0].review.status === 'approved');
    check('F 稿件文件还在', fileExists(fFile));

    console.log('\n【校验】账号与关联数据');
    check('账号已从用户表移除', !after.users.some((u) => String(u.id) === String(writer.id)));
    const relogin = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'delwriter', password: 'pw123456' }),
    });
    check('原账号登录失败', !relogin.ok);
    const writers = await call('admin', 'GET', '/api/writers');
    check('账号列表里没有该编剧', !(writers.data.items || []).some((u) => u.username === 'delwriter'));
    const stats = await call('admin', 'GET', '/api/stats');
    check('编剧排行里没有该编剧', !(stats.data.byWriter || []).some((r) => r.name === '注销测试'));
    const subs = await call('admin', 'GET', '/api/submissions?pageSize=100');
    const mineSubs = (subs.data.items || []).filter((r) => String(r.writerId) === String(writer.id));
    check(
      '未完成剧本的交稿记录已清空（B/C/D）',
      !mineSubs.some((r) => [ids.B, ids.C, ids.D].includes(r.scriptId)),
      JSON.stringify(mineSubs.map((r) => r.scriptId)),
    );
    check(
      '已完成剧本的交稿记录保留（E/F）',
      mineSubs.length > 0 && mineSubs.every((r) => r.scriptId === ids.E || r.scriptId === ids.F),
      JSON.stringify(mineSubs.map((r) => `${r.scriptId}/${r.phase}`)),
    );
    const listA = await call('admin', 'GET', `/api/scripts?keyword=${encodeURIComponent(titles.A)}`);
    const rowA = (listA.data.items || [])[0];
    check('剧本 A 回到待认领', rowA && rowA.status === 'open' && rowA.claimCount === 0, JSON.stringify(rowA && rowA.status));
    check('剧本 A 释放记录数 1', rowA && rowA.releaseCount === 1);

    console.log('\n【校验】原创剧本：创建者注销后标记 orphaned，可删');
    const w2 = await createWriter('delwriter2', '注销原创', 'pw123456');
    await login('delwriter2', 'pw123456');
    const orig = await call('delwriter2', 'POST', '/api/scripts/original', {
      title: '注销验收-原创G',
      type: 'AI真人剧',
      genre: '都市',
      tags: '注销验收',
      synopsis: '一个关于注销验收的原创故事',
    });
    check('原创剧本创建成功（自动认领）', orig.status === 200 && orig.data.script.claims.length === 1);
    const origId = orig.data.script.id;
    // 交一份策划案：注销后归档里 storedName 会被置空，删剧本时不能再按文件名去删
    await submit('delwriter2', origId, 'G-策划案.docx');
    const del2 = await call('admin', 'DELETE', `/api/writers/${w2.id}`);
    check('删除原创作者：退回 1 个', del2.data.released === 1, JSON.stringify(del2.data));
    check('删除原创作者：删掉 1 份稿', del2.data.filesDeleted === 1, JSON.stringify(del2.data));
    check('删除原创作者：标记 1 个孤儿原创', del2.data.orphaned === 1, JSON.stringify(del2.data));
    const origAfter = await call('admin', 'GET', `/api/scripts/${origId}`);
    check('孤儿原创已无认领', origAfter.data.script.claims.length === 0);
    check('孤儿原创带 orphaned 标记', origAfter.data.script.orphaned === true);
    check('孤儿原创允许管理员删除', origAfter.data.script.canDelete === true);
    check('上传人转给管理员', origAfter.data.script.uploader.role === 'admin');
    const delScript = await call('admin', 'DELETE', `/api/scripts/${origId}`);
    check('管理员可以删掉孤儿原创', delScript.status === 200, JSON.stringify(delScript.data));

    await wait(1200);
    const finalDB = readDB();
    check('最终库里没有孤儿原创', !finalDB.scripts.some((s) => s.id === origId));
    check('探针日志无未捕获异常', !/Unhandled|TypeError|ReferenceError/.test(log), log.slice(-400));
  } catch (err) {
    fail += 1;
    console.log(`\n  ✗ 测试中断：${err.message}`);
    console.error(err);
  } finally {
    await stop(probe);
    console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
    process.exit(fail ? 1 : 0);
  }
})();
