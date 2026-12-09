'use strict';

/**
 * 剧本列表排序验收（跑在 data-orderprobe 副本 + 5196 临时服务上，不碰真实数据）。
 *
 * 规则：
 *   1. 先按状态分组：进行中（创作中 / 待审核 / 已驳回 / 已通过）→ 待认领 → 已售
 *      已通过 = 完本审完还没标记售出，算进行中；只有已售沉底
 *   2. 组内按「更新时间」（进入当前状态的时间）倒序
 *   3. 按编剧筛选时，状态和时间都按该编剧自己那条认领算，分组跟着走
 *
 * 覆盖：
 *   1. 全局顺序：8 个剧本跨 4 个组，逐条比对 id 顺序
 *   2. 分组不倒退 + 同组时间倒序（通用校验）
 *   3. 组内顺序：待审核 > 已驳回 > 创作中（按时间），待认领两条按时间，已通过两条按时间
 *   4. 状态筛选：只看已售只剩 1 条
 *   5. 按编剧筛选：同一本多编剧剧本，各自视角下的状态 / 分组 / 时间都不同
 *
 * 跑法：node tools/test-list-order.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-orderprobe');
const PORT = Number(process.env.PROBE_PORT || 5196);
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

/* ---------------- 副本数据 ---------------- */

/** 造一个剧本（默认带一份原稿，按 upload 处理） */
function mkScript(id, title, extra) {
  return {
    id,
    title,
    type: 'AI真人剧',
    genre: '都市',
    tags: '排序验收',
    remark: '',
    claimLimit: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdBy: 1,
    createdByName: '内容管理员',
    createdByRole: 'admin',
    originalFile: {
      storedName: 'order-probe.docx',
      originalName: '排序验收.docx',
      size: 1024,
      uploadedAt: '2026-01-01T00:00:00.000Z',
    },
    claims: [],
    releases: [],
    ...extra,
  };
}

/** 造一条认领 */
function mkClaim(id, writerId, writerName, extra) {
  return {
    id,
    writerId,
    writerName,
    claimedAt: '2026-01-01T00:00:00.000Z',
    submission: null,
    review: null,
    phase: 'plan',
    history: [],
    ...extra,
  };
}

function prepareData() {
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  const uploads = path.join(ROOT, 'data', 'uploads');
  if (fs.existsSync(uploads)) fs.cpSync(uploads, path.join(PROBE_DATA, 'uploads'), { recursive: true });

  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.claimLogs = [];
  db.notices = [];

  const sub = (at) => ({
    storedName: 'order-probe-sub.docx',
    originalName: '排序验收-修改稿.docx',
    size: 1200,
    uploadedAt: at,
    note: '',
    version: 1,
  });

  db.scripts = [
    // 组 2：待认领。S1 从没被领过 → 取创建时间；S2 释放过一次 → 取释放时间
    mkScript('S1', '排序·待认领-旧', { createdAt: '2026-01-01T00:00:00.000Z' }),
    mkScript('S2', '排序·待认领-新', {
      createdAt: '2026-01-01T00:00:00.000Z',
      releases: [
        {
          claimId: 'CX',
          writerName: '初七',
          claimedAt: '2026-02-01T00:00:00.000Z',
          phase: 'plan',
          stage: 'writing',
          releasedAt: '2026-03-01T00:00:00.000Z',
          releasedByName: '内容管理员',
          reason: '验收用',
        },
      ],
    }),
    // 组 1：创作中（认领了没交稿）
    mkScript('S3', '排序·创作中', {
      claims: [mkClaim('C3', 2, '初七', { claimedAt: '2026-02-01T00:00:00.000Z' })],
    }),
    // 组 1：待审核（交稿时间 04-01，组内最新）
    mkScript('S4', '排序·待审核', {
      claims: [
        mkClaim('C4', 2, '初七', {
          claimedAt: '2026-02-01T00:00:00.000Z',
          submission: sub('2026-04-01T00:00:00.000Z'),
        }),
      ],
    }),
    // 组 1：已驳回（02-15）
    mkScript('S5', '排序·已驳回', {
      claims: [
        mkClaim('C5', 2, '初七', {
          claimedAt: '2026-02-01T00:00:00.000Z',
          submission: sub('2026-02-10T00:00:00.000Z'),
          review: {
            status: 'rejected',
            comment: '验收驳回',
            reviewedAt: '2026-02-15T00:00:00.000Z',
            reviewedBy: 1,
            reviewedByName: '内容管理员',
          },
        }),
      ],
    }),
    // 组 3：已通过（完本审完，03-10）
    mkScript('S6', '排序·已通过', {
      claims: [
        mkClaim('C6', 2, '初七', {
          claimedAt: '2026-01-10T00:00:00.000Z',
          phase: 'full',
          submission: sub('2026-03-01T00:00:00.000Z'),
          review: {
            status: 'approved',
            comment: '',
            reviewedAt: '2026-03-10T00:00:00.000Z',
            approvedAt: '2026-03-10T00:00:00.000Z',
            reviewedBy: 1,
            reviewedByName: '内容管理员',
            reviewedVersion: 1,
          },
        }),
      ],
    }),
    // 组 4：已售（01-20，最旧）
    mkScript('S7', '排序·已售', {
      claims: [
        mkClaim('C7', 3, '三月', {
          claimedAt: '2026-01-05T00:00:00.000Z',
          phase: 'full',
          submission: sub('2026-01-06T00:00:00.000Z'),
          review: {
            status: 'sold',
            comment: '',
            reviewedAt: '2026-01-20T00:00:00.000Z',
            approvedAt: '2026-01-10T00:00:00.000Z',
            soldAt: '2026-01-20T00:00:00.000Z',
            reviewedBy: 1,
            reviewedByName: '内容管理员',
            reviewedVersion: 1,
          },
        }),
      ],
    }),
    // 多编剧：初七那边完本已通过（02-01），三月这边刚认领还在写（05-01）
    // 全局看是「已通过」；按三月筛选应变成「创作中」并排到组 1 最前
    mkScript('S8', '排序·多编剧', {
      claimLimit: 2,
      claims: [
        mkClaim('C8a', 2, '初七', {
          claimedAt: '2026-01-15T00:00:00.000Z',
          phase: 'full',
          submission: sub('2026-01-20T00:00:00.000Z'),
          review: {
            status: 'approved',
            comment: '',
            reviewedAt: '2026-02-05T00:00:00.000Z',
            approvedAt: '2026-02-05T00:00:00.000Z',
            reviewedBy: 1,
            reviewedByName: '内容管理员',
            reviewedVersion: 1,
          },
        }),
        mkClaim('C8b', 3, '三月', { claimedAt: '2026-05-01T00:00:00.000Z' }),
      ],
    }),
  ];

  fs.writeFileSync(file, JSON.stringify(db, null, 2));
}

/* ---------------- 临时服务 ---------------- */

function startProbe() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: PROBE_DATA, SEED: '0' },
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
  await new Promise((r) => setTimeout(r, 600));
  child.kill();
  await new Promise((r) => setTimeout(r, 600));
}

/* ---------------- HTTP ---------------- */

let cookie = '';

async function login() {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  const raw = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')])
    .filter(Boolean)
    .map((c) => c.split(';')[0])
    .join('; ');
  cookie = raw;
  if (!r.ok) throw new Error(`登录失败：${r.status}`);
}

async function list(query) {
  const r = await fetch(`${BASE}/api/scripts?pageSize=50&${query || ''}`, {
    headers: { Cookie: cookie },
  });
  if (!r.ok) throw new Error(`列表接口 ${r.status}`);
  return r.json();
}

const GROUP = { writing: 1, pending: 1, rejected: 1, approved: 1, open: 2, sold: 3 };
const GROUP_TEXT = { 1: '进行中', 2: '待认领', 3: '已售' };

/* ---------------- 主流程 ---------------- */

(async () => {
  let probe = null;
  try {
    console.log('\n【准备】副本数据 + 8 个排序靶子');
    prepareData();
    probe = startProbe();
    if (!(await waitReady())) throw new Error('探针服务没起来');
    await login();

    console.log('\n【1】全局顺序：先分组，组内按更新时间倒序');
    const all = await list();
    check('返回 8 条', all.total === 8, `实际 ${all.total}`);

    const expect = ['S4', 'S6', 'S5', 'S8', 'S3', 'S2', 'S1', 'S7'];
    const got = all.items.map((s) => s.id);
    check('逐条顺序正确', JSON.stringify(got) === JSON.stringify(expect), `实际 ${got.join(',')}`);

    const labels = all.items.map((s) => `${GROUP[s.status]}:${s.title}`);
    check(
      '顺序是 待审核 → 已通过 → 已驳回 → 多编剧 → 创作中 → 待认领 → 已售（完本算进行中）',
      labels[0].startsWith('1:排序·待审核') &&
        labels[1].startsWith('1:排序·已通过') &&
        labels[2].startsWith('1:排序·已驳回') &&
        labels[3].startsWith('1:排序·多编剧') &&
        labels[4].startsWith('1:排序·创作中') &&
        labels[5].startsWith('2:排序·待认领-新') &&
        labels[6].startsWith('2:排序·待认领-旧') &&
        labels[7].startsWith('3:排序·已售'),
      labels.join(' | '),
    );

    console.log('\n【2】通用校验：分组不倒退、同组时间不递增');
    let groupOk = true;
    let timeOk = true;
    for (let i = 1; i < all.items.length; i += 1) {
      const prev = all.items[i - 1];
      const cur = all.items[i];
      const gp = GROUP[prev.status];
      const gc = GROUP[cur.status];
      if (gc < gp) groupOk = false;
      if (gc === gp && Date.parse(cur.statusUpdatedAt) > Date.parse(prev.statusUpdatedAt)) timeOk = false;
    }
    check('组号从头到尾不倒退', groupOk);
    check('同组内更新时间倒序', timeOk);
    check(
      '每条都带 statusUpdatedAt',
      all.items.every((s) => !!s.statusUpdatedAt),
      all.items.filter((s) => !s.statusUpdatedAt).map((s) => s.id).join(','),
    );

    console.log('\n【3】组内取的时间点是否正确');
    const byId = (id, list2) => list2.find((s) => s.id === id) || {};
    check('待认领（从没领过）取创建时间', byId('S1', all.items).statusUpdatedAt === '2026-01-01T00:00:00.000Z');
    check('待认领（释放过）取释放时间', byId('S2', all.items).statusUpdatedAt === '2026-03-01T00:00:00.000Z');
    check('创作中取认领时间', byId('S3', all.items).statusUpdatedAt === '2026-02-01T00:00:00.000Z');
    check('待审核取交稿时间', byId('S4', all.items).statusUpdatedAt === '2026-04-01T00:00:00.000Z');
    check('已驳回取驳回时间', byId('S5', all.items).statusUpdatedAt === '2026-02-15T00:00:00.000Z');
    check('已通过取完本通过时间', byId('S6', all.items).statusUpdatedAt === '2026-03-10T00:00:00.000Z');
    check('已售取标记售出时间', byId('S7', all.items).statusUpdatedAt === '2026-01-20T00:00:00.000Z');

    console.log('\n【4】状态筛选：分组顺序不受影响');
    const soldOnly = await list('status=sold');
    check('只看已售只剩 1 条', soldOnly.total === 1 && soldOnly.items[0].id === 'S7', `实际 ${soldOnly.total}`);
    const openOnly = await list('status=open');
    check(
      '只看待认领：新的在前',
      openOnly.total === 2 && openOnly.items[0].id === 'S2' && openOnly.items[1].id === 'S1',
      openOnly.items.map((s) => s.id).join(','),
    );

    console.log('\n【5】按编剧筛选：状态、分组、时间都跟着这个人走');
    // 三月（id=3）：S7 已售 + S8 创作中 → S8 在组 1 排前面
    const march = await list('writerId=3');
    check('三月看到 2 本', march.total === 2, `实际 ${march.total}`);
    check('三月的顺序：创作中在前、已售在后', march.items[0].id === 'S8' && march.items[1].id === 'S7',
      march.items.map((s) => `${s.id}/${s.focusStage || s.status}`).join(','));
    check('三月的 S8 状态是创作中', byId('S8', march.items).focusStage === 'writing', byId('S8', march.items).focusStage);
    check('三月的 S8 时间取她的认领时间', byId('S8', march.items).statusUpdatedAt === '2026-05-01T00:00:00.000Z',
      byId('S8', march.items).statusUpdatedAt);

    // 初七（id=2）：S8 完本已通过 → 组 3
    const qichu = await list('writerId=2');
    check('初七的 S8 状态是已通过', byId('S8', qichu.items).focusStage === 'approved', byId('S8', qichu.items).focusStage);
    check('初七的 S8 时间取完本通过时间', byId('S8', qichu.items).statusUpdatedAt === '2026-02-05T00:00:00.000Z',
      byId('S8', qichu.items).statusUpdatedAt);
    check('初七看不到三月的已售剧本', !qichu.items.some((s) => s.id === 'S7'));

    console.log('\n【6】分组文案对得上（前端的组名映射）');
    const groupNames = all.items.map((s) => GROUP_TEXT[GROUP[s.status]]);
    check('组名序列正确', JSON.stringify(groupNames) === JSON.stringify(['进行中', '进行中', '进行中', '进行中', '进行中', '待认领', '待认领', '已售']),
      groupNames.join(','));
    check('已通过（完本）排在待认领之前', all.items.findIndex((s) => s.id === 'S6') < all.items.findIndex((s) => s.id === 'S2'));
    check('只有已售在最后', all.items[all.items.length - 1].id === 'S7');
  } catch (e) {
    fail += 1;
    console.log(`\n运行出错：${e.message}`);
  } finally {
    await stop(probe);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
