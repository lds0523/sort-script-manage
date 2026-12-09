'use strict';

/**
 * 「完本通过后继续上传 → 待复核 → 复核通过 → 已售锁定」的接口验收。
 *
 * 阶段流转上线后，「已通过」只在完本通过时出现，所以这里先走完
 * 策划案 → 一卡 → 完本 三轮审核，再验证复核逻辑。
 *
 *   node tools/test-recheck-flow.js
 *
 * 临时剧本被认领过，按业务规则不能删（只能流转），
 * 需要清干净就停服务后跑 node tools/purge-test-data.js --apply
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { openZip } = require('../lib/zip');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-recheckprobe');
const PORT = Number(process.env.PROBE_PORT || 5184);
const BASE = process.env.BASE || `http://127.0.0.1:${PORT}`;
const SAMPLE = path.join(ROOT, 'data', 'samples', '样章-都市甜宠.docx');

let probe = null;

/**
 * 跑在数据副本上：种子数据里 bianju01（初七）已经持有 7 本，
 * 直接跑真实库会卡在「最多持有 5 本」那一步。这里把她的认领、释放、认领流水清空。
 */
function prepareData() {
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  fs.cpSync(path.join(ROOT, 'data', 'uploads'), path.join(PROBE_DATA, 'uploads'), { recursive: true });

  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const names = new Set(['初七']);
  db.scripts.forEach((s) => {
    s.claims = (s.claims || []).filter((c) => !names.has(c.writerName));
    s.releases = (s.releases || []).filter((r) => !names.has(r.writerName));
  });
  db.claimLogs = [];
  fs.writeFileSync(file, JSON.stringify(db, null, 2));
}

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

let pass = 0;
let fail = 0;
function check(label, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${label}${extra ? ` — ${extra}` : ''}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${label}${extra ? ` — ${extra}` : ''}`);
  }
}

function client() {
  let cookie = '';
  return async function req(p, opts = {}) {
    const res = await fetch(BASE + p, {
      ...opts,
      headers: { ...(opts.headers || {}), ...(cookie ? { Cookie: cookie } : {}) },
    });
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
    return res;
  };
}

async function login(req, username, password) {
  const res = await req('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`登录失败：${username}`);
  return res.json();
}

function docxForm(fields = {}) {
  const buf = fs.readFileSync(SAMPLE);
  const form = new FormData();
  Object.entries(fields).forEach(([k, v]) => form.append(k, v));
  form.append('file', new Blob([buf]), '样章-都市甜宠.docx');
  return form;
}

(async () => {
  if (!fs.existsSync(SAMPLE)) throw new Error(`缺少示例剧本：${SAMPLE}`);

  // 没指定 BASE 就自己起一个探针服务（数据副本，跑完挪走）
  if (!process.env.BASE) {
    prepareData();
    probe = startProbe();
    if (!(await waitReady())) throw new Error('探针服务没起来');
    console.log(`探针服务：${BASE}（数据副本 data-recheckprobe）`);
  }

  const admin = client();
  const writer = client();
  await login(admin, 'admin', 'admin123');
  const w = await login(writer, 'bianju01', '123456');

  const title = `复核流程验收-${Date.now()}`;
  let scriptId = null;

  const submit = async (note) => {
    const r = await writer(`/api/scripts/${scriptId}/submit`, {
      method: 'POST',
      body: docxForm({ note }),
    });
    const d = await r.json();
    return { ok: r.ok, status: r.status, claim: d.script && d.script.claims[0], data: d };
  };
  const review = async (claimId, action, comment) => {
    const r = await admin(`/api/submissions/${claimId}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, comment }),
    });
    const d = await r.json();
    return { ok: r.ok, status: r.status, claim: d.script && d.script.claims[0], data: d };
  };

  try {
    console.log('\n1. 管理员建一个临时剧本');
    const created = await admin('/api/scripts', {
      method: 'POST',
      body: docxForm({ title, type: 'AI真人剧', genre: '都市', tags: '验收', claimLimit: '1' }),
    });
    const createdData = await created.json();
    scriptId = createdData.script && createdData.script.id;
    check('剧本创建成功', created.ok && !!scriptId, scriptId || JSON.stringify(createdData));

    console.log('\n2. 编剧认领，从策划案开始写');
    const claimRes = await writer(`/api/scripts/${scriptId}/claim`, { method: 'POST' });
    check('认领成功', claimRes.ok);

    const s1 = await submit('策划案');
    check('策划案交稿成功', s1.ok && s1.claim.submission.version === 1, `V${s1.claim && s1.claim.submission && s1.claim.submission.version}`);
    check('状态为待审核', s1.claim.stage === 'pending', s1.claim.stage);
    check('阶段是策划案', s1.claim.phase === 'plan', s1.claim.phase);

    const a1 = await review(s1.claim.id, 'approve', '策划案通过，继续写一卡');
    check('策划案通过后推进到一卡', a1.claim.phase === 'card', a1.claim.phase);
    check('推进后状态回到创作中', a1.claim.stage === 'writing', a1.claim.stage);

    const s2 = await submit('一卡（前 10 集）');
    check('一卡交稿成功', s2.ok && s2.claim.phase === 'card', s2.claim.phase);
    const a2 = await review(s2.claim.id, 'approve', '一卡通过，继续写二卡');
    check('一卡通过后推进到二卡', a2.claim.phase === 'card2', a2.claim.phase);

    const s2b = await submit('二卡（第 11-20 集）');
    check('二卡交稿成功', s2b.ok && s2b.claim.phase === 'card2', s2b.claim.phase);
    const a2b = await review(s2b.claim.id, 'approve', '二卡通过，继续写完结');
    check('二卡通过后推进到完本', a2b.claim.phase === 'full', a2b.claim.phase);

    console.log('\n3. 完本通过 = 整本已通过');
    const s3 = await submit('完本（第 21 集至完结）');
    check('完本交稿成功', s3.ok && s3.claim.phase === 'full', s3.claim.phase);
    const a3 = await review(s3.claim.id, 'approve', '完本通过');
    check('完本通过后状态是已通过', a3.claim.stage === 'approved', a3.claim.stage);
    // 版本号是「按阶段」的：每次阶段推进都会归档旧稿件、新阶段从 V1 重新开始
    check('记录已审版本号 1（完本阶段第 1 版）', a3.claim.reviewedVersion === 1, String(a3.claim.reviewedVersion));
    check('暂无待复核标记', a3.claim.needsReview === false);

    console.log('\n4. 完本通过后编剧继续上传后续内容');
    const s4 = await submit('完本修订版');
    check('继续上传成功', s4.ok && s4.claim.submission.version === 2, `V${s4.claim && s4.claim.submission && s4.claim.submission.version}`);
    check('已通过结论保留（不会掉回待审核）', s4.claim.stage === 'approved', s4.claim.stage);
    check('标记为新版本待复核', s4.claim.needsReview === true);
    check('审核备注仍保留', s4.claim.review && s4.claim.review.comment === '完本通过', s4.claim.review && s4.claim.review.comment);

    console.log('\n5. 交稿记录能筛出待复核的稿件');
    const list = await (await admin('/api/submissions?needsReview=1')).json();
    const hit = list.items.find((r) => String(r.scriptId) === String(scriptId));
    check('待复核列表命中', !!hit, hit ? `V${hit.version}` : '未命中');
    const today = new Date();
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(
      today.getDate(),
    ).padStart(2, '0')}`;
    const todayList = await (await admin(`/api/submissions?from=${day}&to=${day}`)).json();
    check('日期区间筛选（今天）命中', todayList.items.some((r) => String(r.scriptId) === String(scriptId)));
    const writerList = await (
      await admin(`/api/submissions?writerId=${encodeURIComponent(w.user.id)}`)
    ).json();
    check(
      '按编剧筛选只返回该编剧的稿件',
      writerList.items.length > 0 && writerList.items.every((r) => String(r.writerId) === String(w.user.id)),
      `${writerList.items.length} 条`,
    );

    console.log('\n6. 批量打包下载');
    const zipRes = await admin('/api/submissions/batch-download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ claimIds: [s4.claim.id] }),
    });
    check('返回 zip', zipRes.ok && /zip/.test(zipRes.headers.get('content-type') || ''));
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const z = openZip(zipBuf);
    const names = z.names();
    check('zip 里有一份稿件', names.length === 1, names.join(' | '));
    // 文件名按稿件原名拼：稿件原名-编剧-阶段.docx，不带 V1/V2
    check(
      '文件名是「稿件原名-编剧-阶段」',
      names[0].includes('样章-都市甜宠') && names[0].includes('完本') && !/V\d/i.test(names[0]),
      names[0],
    );
    check('解出的 docx 可正常打开', openZip(z.read(names[0])).names().includes('word/document.xml'));

    console.log('\n7. 管理员复核通过');
    const a4 = await review(s4.claim.id, 'approve', '完本修订版也 OK');
    check('复核通过后不再标记待复核', a4.claim.needsReview === false);
    check('已审版本更新为 2', a4.claim.reviewedVersion === 2, String(a4.claim.reviewedVersion));

    console.log('\n8. 已售出后禁止继续上传');
    const sold = await review(s4.claim.id, 'sold', '已售');
    check('标记已售成功', sold.ok && sold.claim.stage === 'sold', sold.claim && sold.claim.stage);
    const s5 = await submit('再传一版');
    check('已售出再上传被拒绝', s5.status === 400, `HTTP ${s5.status}`);
  } finally {
    if (scriptId) {
      const del = await admin(`/api/scripts/${scriptId}`, { method: 'DELETE' });
      console.log(`\n清理临时剧本 ${scriptId}：HTTP ${del.status}`);
      if (del.status === 403) {
        console.log('（已被认领过，按业务规则保留；停服务后跑 purge-test-data.js --apply 可清掉）');
      }
    }
  }

  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  if (probe) {
    probe.kill();
    await new Promise((r) => setTimeout(r, 400));
    try {
      fs.renameSync(PROBE_DATA, path.join(os.tmpdir(), `recheckprobe-${Date.now()}`));
    } catch {
      /* 挪不走就留着，下次跑会重建 */
    }
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('执行出错：', e.message);
  try {
    probe && probe.kill();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
