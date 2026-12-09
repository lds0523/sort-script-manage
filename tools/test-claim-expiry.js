'use strict';

/**
 * 认领超时自动取消验收（跑在 data-expiryprobe 副本 + 5186 临时服务上，不碰真实数据）。
 *
 * 两条规则：
 *   A. 认领满 5 天还没提交策划案 → 自动取消认领，剧本回到「待认领」。
 *      只卡策划案这一关，交过稿的（在审 / 被驳回 / 已推进到一卡）一律不动。
 *   B. 稿件被驳回后满 5 天没重新提交 → 自动取消认领。**完本阶段除外**
 *      （完本一律不能释放，稿子写到最后一关了，收走等于丢成果）。
 *
 * 覆盖：
 *   1. 谁该被清：6 天前认领没交稿的 → 清；5 天整（边界）→ 清
 *   2. 谁不该被清：3 天前 / 策划案在审 / 策划案被驳回 / 已推进到一卡 / 已售
 *   3. 释放痕迹：归档进 releases（auto=true、releasedBy=null、原因可读），不删任何文件
 *   4. 通知：编剧收到「超时未交，已自动取消认领」
 *   5. 幂等：重复扫描不会重复归档
 *   6. 预览接口 / dryRun 不动数据；非管理员 403、未登录 401
 *   7. 驳回超时：策划案驳回 6 天 / 一卡驳回 6 天 → 清；完本驳回 6 天 → 不清；
 *      驳回 2 天 → 不清；通知是 rejected-expired，剩 3 天，完本不显示剩余天数
 *   8. 每日任务：启动日志打印下次检查时间（凌晨 3 点），启动后补跑一次会真的释放
 *
 * 跑法：node tools/test-claim-expiry.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-expiryprobe');
const PORT = Number(process.env.PROBE_PORT || 5186);
const BASE = `http://127.0.0.1:${PORT}`;
const SAMPLE = path.join(ROOT, 'data', 'samples', '样章-都市甜宠.docx');
const DAY = 24 * 3600 * 1000;
const DEADLINE = 5;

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
  fs.cpSync(path.join(ROOT, 'data', 'uploads'), path.join(PROBE_DATA, 'uploads'), { recursive: true });

  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  // 认领流水归零，免得撞上「一天 10 次」；顺手把已有认领清空，让编剧有 5 个名额可用
  db.claimLogs = [];
  // 通知也清空：真实库里可能已经有历史超时通知，会干扰「收到几条」的计数
  db.notices = [];
  (db.scripts || []).forEach((s) => {
    s.claims = [];
    s.releases = [];
  });
  fs.writeFileSync(file, JSON.stringify(db, null, 2));
}

function readProbeDB(expectIds) {
  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (expectIds && expectIds.length) {
    const missing = expectIds.filter((id) => !(db.scripts || []).some((s) => s.id === id));
    if (missing.length) throw new Error(`停服后这些剧本没落盘：${missing.join(',')}`);
  }
  return db;
}

function writeProbeDB(db) {
  fs.writeFileSync(path.join(PROBE_DATA, 'db.json'), JSON.stringify(db, null, 2));
}

/* ---------------- 临时服务 ---------------- */

let log = '';
function startProbe(extraEnv) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: PROBE_DATA,
      SEED: '0',
      ...extraEnv,
    },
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
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function stop(child) {
  if (!child) return;
  // saveDB 是 60ms 防抖写盘，停服前先等一拍，别把最后几次改动丢掉
  await new Promise((r) => setTimeout(r, 1200));
  child.kill();
  await new Promise((r) => setTimeout(r, 700));
}

/** 停服后读副本数据：确认目标剧本都落盘了再返回，避免读到半途的旧快照 */
function readProbeDB(expectIds) {
  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (expectIds && expectIds.length) {
    const missing = expectIds.filter((id) => !(db.scripts || []).some((s) => s.id === id));
    if (missing.length) throw new Error(`停服后这些剧本没落盘：${missing.join(',')}`);
  }
  return db;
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
  cookies.set(username, raw);
  if (!r.ok) throw new Error(`登录失败 ${username}：${r.status}`);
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

async function uploadScript(title) {
  const fd = new FormData();
  fd.append('title', title);
  fd.append('type', 'AI真人剧');
  fd.append('genre', '都市');
  fd.append('tags', '超时验收');
  fd.append('claimLimit', '1');
  fd.append('file', new Blob([fs.readFileSync(SAMPLE)]), `${title}.docx`);
  const res = await call('admin', 'POST', '/api/scripts', fd);
  if (res.status !== 200) throw new Error(`上传剧本失败：${res.status} ${JSON.stringify(res.data)}`);
  return res.data.script;
}

async function claim(who, scriptId) {
  const res = await call(who, 'POST', `/api/scripts/${scriptId}/claim`, {});
  if (res.status !== 200) throw new Error(`认领失败：${res.status} ${JSON.stringify(res.data)}`);
  const mine = (res.data.script.claims || []).find((c) => c.writerName) || null;
  return { script: res.data.script, claim: mine };
}

async function submit(who, scriptId, fileName) {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(SAMPLE)]), fileName);
  fd.append('note', '超时验收稿');
  const res = await call(who, 'POST', `/api/scripts/${scriptId}/submit`, fd);
  if (res.status !== 200) throw new Error(`交稿失败：${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

async function findClaim(scriptId) {
  const res = await call('admin', 'GET', '/api/scripts?pageSize=50');
  const s = (res.data.items || []).find((x) => x.id === scriptId);
  if (!s) throw new Error(`列表里找不到剧本 ${scriptId}`);
  return s;
}

/* ---------------- 主流程 ---------------- */

(async () => {
  let probe = null;

  try {
    console.log('\n【准备】副本数据 + 上传 7 个剧本');
    prepareData();
    probe = startProbe({ CLAIM_AUTO_RELEASE: '0' });
    if (!(await waitReady())) throw new Error('探针服务没起来');

    await login('admin', 'admin123');
    await login('bianju01', '123456');
    await login('bianju02', '123456');

    const names = ['超时清A', '未到期B', '在审C', '已进一卡D', '被驳回E', '边界F', '启动补跑G'];
    const ids = {};
    for (const n of names) {
      const s = await uploadScript(`超时验收-${n}`);
      ids[n] = s.id;
    }
    check('7 个剧本上传成功', Object.keys(ids).length === 7);

    // bianju01 领 A~E 五个（正好到持有上限），bianju02 领 F、G
    const mine = {};
    for (const n of ['超时清A', '未到期B', '在审C', '已进一卡D', '被驳回E']) {
      const r = await claim('bianju01', ids[n]);
      mine[n] = r.claim;
    }
    for (const n of ['边界F', '启动补跑G']) {
      const r = await claim('bianju02', ids[n]);
      mine[n] = r.claim;
    }
    check(
      '7 条认领都建好了',
      Object.values(mine).every((c) => c && c.id),
      JSON.stringify(Object.keys(mine)),
    );

    console.log('\n【造场景】交稿 / 审核，凑出「该清」和「不该清」两类');
    await submit('bianju01', ids['在审C'], '超时验收-在审C-策划案.docx');
    await submit('bianju01', ids['已进一卡D'], '超时验收-已进一卡D-策划案.docx');
    await submit('bianju01', ids['被驳回E'], '超时验收-被驳回E-策划案.docx');

    const cD = (await findClaim(ids['已进一卡D'])).claims.find((c) => c.writerName === '初七');
    const rD = await call('admin', 'POST', `/api/submissions/${cD.id}/review`, {
      action: 'approve',
      comment: '策划案通过',
    });
    check('D 的策划案审核通过（阶段推进到一卡）', rD.status === 200 && rD.data.script.phase === 'card');

    const cE = (await findClaim(ids['被驳回E'])).claims.find((c) => c.writerName === '初七');
    const rE = await call('admin', 'POST', `/api/submissions/${cE.id}/review`, {
      action: 'reject',
      comment: '人设再磨一下',
    });
    check('E 的策划案被驳回', rE.status === 200 && rE.data.script.status === 'rejected', rE.data.script && rE.data.script.status);

    console.log('\n【改时间】把认领时间拨回去，重启服务');
    await stop(probe);
    probe = null;

    const db = readProbeDB(Object.values(ids));
    const now = Date.now();
    const back = (days) => new Date(now - days * DAY).toISOString();
    const map = {
      '超时清A': back(6),
      '未到期B': back(3),
      '在审C': back(6),
      '已进一卡D': back(6),
      '被驳回E': back(6),
      // 正好满 5 天（多给 1 分钟，模拟「刚刚过线」）
      '边界F': new Date(now - DEADLINE * DAY - 60000).toISOString(),
      '启动补跑G': back(7),
    };
    Object.entries(map).forEach(([n, at]) => {
      const s = db.scripts.find((x) => x.id === ids[n]);
      s.claims.forEach((c) => {
        c.claimedAt = at;
      });
    });
    writeProbeDB(db);

    log = '';
    probe = startProbe({ CLAIM_AUTO_RELEASE: '0' });
    if (!(await waitReady())) throw new Error('探针服务第二次没起来');

    console.log('\n【1】预览：谁要到期了');
    const preview = await call('admin', 'GET', '/api/maintenance/expired-claims');
    const previewTitles = (preview.data.items || []).map((i) => i.scriptTitle);
    check('预览接口 200', preview.status === 200);
    check('期限回 5 天', preview.data.deadlineDays === 5, String(preview.data.deadlineDays));
    check('驳回期限回 5 天', preview.data.rejectDeadlineDays === 5, String(preview.data.rejectDeadlineDays));
    check('自动任务开关可读', preview.data.autoEnabled === false, String(preview.data.autoEnabled));
    check(
      '名单 = A / F / G 三条',
      preview.data.items.length === 3,
      JSON.stringify(previewTitles),
    );
    check(
      'A（6 天前没交稿）在名单里',
      previewTitles.some((t) => t.includes('超时清A')),
    );
    check(
      'F（刚满 5 天）在名单里',
      previewTitles.some((t) => t.includes('边界F')),
    );
    check(
      'B（3 天前）不在名单里',
      !previewTitles.some((t) => t.includes('未到期B')),
    );
    check(
      'C（策划案在审）不在名单里',
      !previewTitles.some((t) => t.includes('在审C')),
    );
    check(
      'D（已推进到一卡）不在名单里',
      !previewTitles.some((t) => t.includes('已进一卡D')),
    );
    check(
      'E（策划案被驳回）不在名单里',
      !previewTitles.some((t) => t.includes('被驳回E')),
    );

    console.log('\n【2】dryRun 只报不动');
    const dry = await call('admin', 'POST', '/api/maintenance/sweep-claims', { dryRun: true });
    check('dryRun 返回 3 条', (dry.data.plan.released || []).length === 3, String((dry.data.plan.released || []).length));
    const stillThere = await findClaim(ids['超时清A']);
    check('dryRun 后 A 仍被认领', stillThere.claims.length === 1);

    console.log('\n【3】真跑一次扫描');
    const sweep = await call('admin', 'POST', '/api/maintenance/sweep-claims', {});
    check('释放了 3 条', (sweep.data.plan.released || []).length === 3, String((sweep.data.plan.released || []).length));

    const a = await findClaim(ids['超时清A']);
    check('A 回到「待认领」', a.claims.length === 0 && a.status === 'open', `${a.claims.length}/${a.status}`);
    const aAsWriter = await call('bianju01', 'GET', `/api/scripts/${ids['超时清A']}`);
    check('A 编剧能重新认领回来', aAsWriter.data.script.canClaim === true, String(aAsWriter.data.script.canClaim));
    check('A 留了 1 条释放记录', (a.releases || []).length === 1, String((a.releases || []).length));

    const rel = (a.releases || [])[0] || {};
    check('释放记录标了「系统自动」', rel.auto === true && rel.releasedByName === '系统自动任务', JSON.stringify(rel.releasedByName));
    check('释放原因可读', /5 天未提交策划案/.test(rel.reason || ''), rel.reason || '');
    check('释放人不是某个管理员', rel.releasedBy === null && rel.byAdmin === true, String(rel.releasedBy));
    check('释放阶段记为策划案', rel.phase === 'plan' && rel.stage === 'writing', `${rel.phase}/${rel.stage}`);
    check('归档保留了认领时间', !!rel.claimedAt);
    check('没有稿件被误删（原本就没交稿）', rel.hadSubmission === false, String(rel.hadSubmission));

    const b = await findClaim(ids['未到期B']);
    check('B 仍在创作中', b.claims.length === 1 && b.status === 'writing', b.status);

    const c = await findClaim(ids['在审C']);
    check('C 仍在待审核', c.claims.length === 1 && c.status === 'pending', c.status);

    const d = await findClaim(ids['已进一卡D']);
    check('D 仍在，阶段还是一卡', d.claims.length === 1 && d.phase === 'card', `${d.claims.length}/${d.phase}`);

    const e = await findClaim(ids['被驳回E']);
    check('E 仍在，仍是已驳回', e.claims.length === 1 && e.status === 'rejected', e.status);

    const f = await findClaim(ids['边界F']);
    check('F（刚满 5 天）已被释放', f.claims.length === 0, String(f.claims.length));

    console.log('\n【4】配额与通知');
    const list1 = await call('bianju01', 'GET', '/api/scripts?pageSize=50');
    check('初七手头从 5 本降到 4 本', list1.data.limits.holdingUsed === 4, JSON.stringify(list1.data.limits));
    const list2 = await call('bianju02', 'GET', '/api/scripts?pageSize=50');
    check('三月手头从 2 本降到 0 本', list2.data.limits.holdingUsed === 0, JSON.stringify(list2.data.limits));

    const n1 = await call('bianju01', 'GET', '/api/notices?limit=20');
    const expired1 = (n1.data.items || []).filter((n) => n.result === 'expired');
    check('初七收到 1 条超时通知', expired1.length === 1, String(expired1.length));
    check('通知指向被收回的剧本', (expired1[0] || {}).scriptTitle === '超时验收-超时清A', (expired1[0] || {}).scriptTitle);
    check('通知里写明阶段是策划案', (expired1[0] || {}).phaseText === '策划案', (expired1[0] || {}).phaseText);
    check('通知说明含原因', /5 天未提交策划案/.test((expired1[0] || {}).comment || ''), (expired1[0] || {}).comment);

    const n2 = await call('bianju02', 'GET', '/api/notices?limit=20');
    const expired2 = (n2.data.items || []).filter((n) => n.result === 'expired');
    check('三月收到 2 条超时通知（F + G）', expired2.length === 2, String(expired2.length));
    check(
      '两条通知分别对应 F 和 G',
      ['超时验收-边界F', '超时验收-启动补跑G'].every((t) => expired2.some((n) => n.scriptTitle === t)),
      expired2.map((n) => n.scriptTitle).join(','),
    );

    console.log('\n【5】幂等：再扫一次不重复归档');
    const again = await call('admin', 'POST', '/api/maintenance/sweep-claims', {});
    check('第二次扫描释放 0 条', (again.data.plan.released || []).length === 0, String((again.data.plan.released || []).length));
    const a2 = await findClaim(ids['超时清A']);
    check('A 还是只有 1 条释放记录', (a2.releases || []).length === 1, String((a2.releases || []).length));

    console.log('\n【6】剩余天数提示');
    const listW = await call('bianju01', 'GET', '/api/scripts?pageSize=50');
    const bRow = (listW.data.items || []).find((s) => s.id === ids['未到期B']);
    check('B 显示还剩 2 天', bRow.myClaim.planDaysLeft === 2, String(bRow.myClaim.planDaysLeft));
    check('期限字段回 5', bRow.myClaim.planDeadlineDays === 5, String(bRow.myClaim.planDeadlineDays));
    const dRow = (listW.data.items || []).find((s) => s.id === ids['已进一卡D']);
    check('已推进阶段的认领不显示剩余天数', dRow.myClaim.planDaysLeft === null, String(dRow.myClaim.planDaysLeft));

    console.log('\n【7】驳回后超时也自动取消（完本除外）');
    await stop(probe);
    probe = null;

    const dbR = readProbeDB();
    const claimOf = (sid) => dbR.scripts.find((x) => x.id === sid).claims[0];
    const ago = (d) => new Date(Date.now() - d * DAY).toISOString();
    // E：策划案被驳回 6 天没重交 → 该清
    claimOf(ids['被驳回E']).review.reviewedAt = ago(6);
    // D：一卡被驳回 6 天没重交 → 该清（非完本阶段）
    const dClaim = claimOf(ids['已进一卡D']);
    dClaim.phase = 'card';
    dClaim.review = { status: 'rejected', comment: '一卡冲突不够', reviewedAt: ago(6), reviewedByName: '内容管理员' };
    // C：完本被驳回 6 天 → 不清（最后阶段除外）
    const cClaim = claimOf(ids['在审C']);
    cClaim.phase = 'full';
    cClaim.review = { status: 'rejected', comment: '完本再收一下', reviewedAt: ago(6), reviewedByName: '内容管理员' };
    // B：策划案被驳回 2 天 → 不清（还没到期）
    const bClaim = claimOf(ids['未到期B']);
    bClaim.review = { status: 'rejected', comment: '人设再磨一下', reviewedAt: ago(2), reviewedByName: '内容管理员' };
    writeProbeDB(dbR);

    log = '';
    probe = startProbe({ CLAIM_AUTO_RELEASE: '0' });
    if (!(await waitReady())) throw new Error('探针服务没起来（驳回超时）');
    await login('admin', 'admin123');
    await login('bianju01', '123456');

    const pv = await call('admin', 'GET', '/api/maintenance/expired-claims');
    const rj = (pv.data.rejectedItems || []).map((i) => i.scriptTitle);
    check('驳回超时名单 = E / D 两条', rj.length === 2, JSON.stringify(rj));
    check('E（策划案驳回 6 天）在名单里', rj.some((t) => t.includes('被驳回E')));
    check('D（一卡驳回 6 天）在名单里', rj.some((t) => t.includes('已进一卡D')));
    check('C（完本驳回）不在名单里', !rj.some((t) => t.includes('在审C')));
    check('B（驳回 2 天）不在名单里', !rj.some((t) => t.includes('未到期B')));

    const dryR = await call('admin', 'POST', '/api/maintenance/sweep-claims', { dryRun: true });
    check('dryRun 报 2 条驳回超时', (dryR.data.rejected.released || []).length === 2, String((dryR.data.rejected.released || []).length));
    check('dryRun 不动数据', (await findClaim(ids['被驳回E'])).claims.length === 1);

    const sw = await call('admin', 'POST', '/api/maintenance/sweep-claims', {});
    check('真跑释放 2 条驳回超时', (sw.data.rejected.released || []).length === 2, String((sw.data.rejected.released || []).length));

    const eR = await findClaim(ids['被驳回E']);
    check('E 被自动释放，剧本回到待认领', eR.claims.length === 0 && eR.status === 'open', `${eR.claims.length}/${eR.status}`);
    const eRel = (eR.releases || [])[0] || {};
    check('E 的释放记录标了系统自动', eRel.auto === true && eRel.releasedByName === '系统自动任务');
    check('E 的释放原因写明驳回后未重交', /驳回后 5 天未重新提交/.test(eRel.reason || ''), eRel.reason || '');
    check('E 的释放阶段记为策划案', eRel.phase === 'plan', eRel.phase);

    const dR = await findClaim(ids['已进一卡D']);
    check('D（一卡驳回）也被释放', dR.claims.length === 0, String(dR.claims.length));
    const cR = await findClaim(ids['在审C']);
    check('C（完本驳回）没被清', cR.claims.length === 1 && cR.status === 'rejected', cR.status);
    const bR = await findClaim(ids['未到期B']);
    check('B（驳回 2 天）没被清', bR.claims.length === 1 && bR.status === 'rejected', bR.status);

    const nR = await call('bianju01', 'GET', '/api/notices?limit=20');
    const rjNotice = (nR.data.items || []).filter((n) => n.result === 'rejected-expired');
    check('编剧收到 2 条驳回超时通知', rjNotice.length === 2, String(rjNotice.length));
    check('通知说明写明驳回后未重交', rjNotice.every((n) => /驳回后 5 天未重新提交/.test(n.comment || '')));
    check(
      '通知带阶段（策划案 / 一卡）',
      rjNotice.some((n) => n.phaseText === '策划案') && rjNotice.some((n) => n.phaseText === '一卡'),
      rjNotice.map((n) => n.phaseText).join(','),
    );

    const againR = await call('admin', 'POST', '/api/maintenance/sweep-claims', {});
    check('再扫一次不重复清', (againR.data.rejected.released || []).length === 0, String((againR.data.rejected.released || []).length));

    const listR = await call('bianju01', 'GET', '/api/scripts?pageSize=50');
    const bRowR = (listR.data.items || []).find((s) => s.id === ids['未到期B']);
    check('B 显示驳回后还剩 3 天', bRowR.myClaim.rejectDaysLeft === 3, String(bRowR.myClaim.rejectDaysLeft));
    check('驳回期限字段回 5', bRowR.myClaim.rejectDeadlineDays === 5, String(bRowR.myClaim.rejectDeadlineDays));
    const cRowR = (listR.data.items || []).find((s) => s.id === ids['在审C']);
    check('完本阶段的驳回不显示剩余天数', cRowR.myClaim.rejectDaysLeft === null, String(cRowR.myClaim.rejectDaysLeft));

    console.log('\n【8】权限');
    const forbidGet = await call('bianju01', 'GET', '/api/maintenance/expired-claims');
    check('编剧看预览名单 403', forbidGet.status === 403, String(forbidGet.status));
    const forbidPost = await call('bianju01', 'POST', '/api/maintenance/sweep-claims', {});
    check('编剧手动触发 403', forbidPost.status === 403, String(forbidPost.status));
    const anon = await fetch(`${BASE}/api/maintenance/expired-claims`);
    check('未登录 401', anon.status === 401, String(anon.status));

    console.log('\n【9】每日任务：启动补跑 + 下次检查时间');
    await stop(probe);
    probe = null;

    // 把 B 也拨成超期，交给「启动后自动补跑」去清，验证定时任务真的在跑
    const db2 = readProbeDB();
    const bScript = db2.scripts.find((x) => x.id === ids['未到期B']);
    bScript.claims.forEach((c) => {
      c.claimedAt = new Date(Date.now() - 6 * DAY).toISOString();
    });
    writeProbeDB(db2);

    log = '';
    probe = startProbe({ CLAIM_AUTO_RELEASE: '1' });
    if (!(await waitReady())) throw new Error('探针服务第三次没起来');
    await login('admin', 'admin123');

    check('启动日志打印了下次检查时间', /\[认领超时\] 下次检查 .*03:00/.test(log), log.split('\n').filter((l) => l.includes('认领超时')).join(' | '));

    // 启动后 15 秒补跑
    await new Promise((r) => setTimeout(r, 17000));
    check('启动补跑日志出现', /启动检查：释放 1 个/.test(log), log.split('\n').filter((l) => l.includes('认领超时')).join(' | '));

    const bAfter = await findClaim(ids['未到期B']);
    check('B 被启动补跑自动释放', bAfter.claims.length === 0, String(bAfter.claims.length));
    const gAfter = await findClaim(ids['启动补跑G']);
    check('G（7 天前）第一批就已释放', gAfter.claims.length === 0, String(gAfter.claims.length));

    console.log('\n【10】关掉开关就不跑');
    await stop(probe);
    probe = null;
    log = '';
    probe = startProbe({ CLAIM_AUTO_RELEASE: '0' });
    if (!(await waitReady())) throw new Error('探针服务第四次没起来');
    check('关闭后日志说明已关闭', /自动释放已关闭/.test(log), log.split('\n').filter((l) => l.includes('认领超时')).join(' | '));

    await stop(probe);
    probe = null;

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    const trash = path.join(os.tmpdir(), `expiryprobe-${Date.now()}`);
    try {
      fs.renameSync(PROBE_DATA, trash);
    } catch {
      /* 挪不走就留着，下次跑会重建 */
    }
    process.exit(fail ? 1 : 0);
  } catch (e) {
    console.error('\n运行出错：', e.message);
    await stop(probe);
    process.exit(2);
  }
})();
