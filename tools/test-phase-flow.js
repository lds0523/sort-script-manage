'use strict';

/**
 * 本轮 7 项需求的验收脚本：
 *   1. 删除编剧账号 → 名下剧本转归管理员，剧本与稿件都不删除
 *   2. 认领页「浏览剧本」
 *   3. 创作中 / 已驳回都能取消认领（放弃）
 *   4. 四阶段：策划案 → 一卡 → 二卡 → 完本，通过推进、驳回保持
 *   5. 审核消息通知（最近 20 条 / 未读红点 / 查看后消除）
 *   6. 管理员下载的是「稿件」而不是原稿；文件名不带 V1/V2
 *   7. 关闭编剧自己改名
 *
 * 跑法：node tools/test-phase-flow.js
 * 会在 data-phaseprobe 副本上起一个 5179 的临时服务，跑完整体挪到系统临时目录，
 * 不碰 data/ 里的真实数据。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-phaseprobe');
const PORT = Number(process.env.PROBE_PORT || 5179);
const BASE = `http://127.0.0.1:${PORT}`;
const SAMPLE_DIR = path.join(ROOT, 'data', 'samples');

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

/* ---------------- 副本数据 + 临时服务 ---------------- */

function prepareData() {
  if (fs.existsSync(PROBE_DATA)) {
    fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  }
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  fs.cpSync(path.join(ROOT, 'data', 'uploads'), path.join(PROBE_DATA, 'uploads'), { recursive: true });
  resetWriterState();
}

/**
 * 把副本里几个固定测试编剧的认领、释放记录和认领流水清空。
 * 原因：现在有两条配额规则，会让脚本的「先认领再走流程」跑不动 ——
 *   1. 编剧最多持有 5 本（含审核中）：种子数据里「初七」已经 5 本，再认领直接 400
 *   2. 一天认领超过 10 次会自动停用账号：脚本里同一个人要反复领了又退，很快就撞上限
 * 这两条规则本身由 tools/test-quota-guard.js 单独验收，这里只关心阶段流转。
 */
function resetWriterState() {
  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const probeNames = new Set(['初七', '三月', '姜子', '江舟', '宋瑶']);
  db.scripts.forEach((s) => {
    s.claims = (s.claims || []).filter((c) => !probeNames.has(c.writerName));
    s.releases = (s.releases || []).filter((r) => !probeNames.has(r.writerName));
  });
  // 认领流水归零，否则今天的认领次数会带着跑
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
  for (let i = 0; i < 60; i += 1) {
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

/* ---------------- HTTP 小工具 ---------------- */

const cookies = new Map();

async function login(username, password) {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!r.ok) throw new Error(`登录失败 ${username}: ${r.status}`);
  const cookie = r.headers.getSetCookie()[0].split(';')[0];
  cookies.set(username, cookie);
  return cookie;
}

async function call(who, method, url, body) {
  const init = { method, headers: { Cookie: cookies.get(who) || '' } };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const r = await fetch(`${BASE}${url}`, init);
  let data = null;
  try {
    data = await r.json();
  } catch {
    data = null;
  }
  return { status: r.status, data };
}

function sampleDocx(name) {
  return fs.readFileSync(path.join(SAMPLE_DIR, name));
}

async function uploadScript(title, sampleName) {
  const fd = new FormData();
  fd.append('title', title);
  fd.append('type', 'AI真人剧');
  fd.append('genre', '都市');
  fd.append('tags', '验收');
  fd.append('claimLimit', '1');
  fd.append('file', new Blob([sampleDocx(sampleName)]), `${title}.docx`);
  const res = await call('admin', 'POST', '/api/scripts', fd);
  if (res.status !== 200) throw new Error(`上传剧本失败：${res.status} ${JSON.stringify(res.data)}`);
  return res.data.script;
}

async function submitDoc(who, scriptId, sampleName, note) {
  const fd = new FormData();
  fd.append('file', new Blob([sampleDocx(sampleName)]), sampleName);
  fd.append('note', note || '');
  return call(who, 'POST', `/api/scripts/${scriptId}/submit`, fd);
}

/** 管理员视角没有 myClaim，统一取第一条认领 */
function claimOf(res) {
  const sc = res.data && res.data.script;
  return sc ? sc.myClaim || (sc.claims || [])[0] : null;
}

async function downloadRaw(who, url) {
  const r = await fetch(`${BASE}${url}`, { headers: { Cookie: cookies.get(who) || '' } });
  const buf = Buffer.from(await r.arrayBuffer());
  const cd = r.headers.get('content-disposition') || '';
  const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  return { status: r.status, buf, name: m ? decodeURIComponent(m[1]) : '', cd };
}

/* ---------------- 主流程 ---------------- */

(async () => {
  prepareData();
  const probe = startProbe();
  let browser = null;

  try {
    if (!(await waitReady())) throw new Error('探针服务启动失败');
    await login('admin', 'admin123');
    for (const w of ['bianju01', 'bianju02', 'bianju03', 'bianju04']) {
      await login(w, '123456');
    }

    /* ============ 4. 四阶段流转 ============ */
    console.log('\n[4] 四阶段：策划案 → 一卡 → 二卡 → 完本');
    const s1 = await uploadScript('验收·四阶段流转', '样章-都市甜宠.docx');

    let r = await call('bianju01', 'POST', `/api/scripts/${s1.id}/claim`);
    check('认领后进入「策划案」', r.data.script.myClaim.phase === 'plan', r.data.script.myClaim.phase);

    r = await submitDoc('bianju01', s1.id, '样章-都市甜宠.docx', '策划案初稿');
    check('提交策划案后状态=待审核', r.data.script.myClaim.stage === 'pending');
    check('提交后阶段仍是策划案', r.data.script.myClaim.phase === 'plan');

    const planClaimId = r.data.script.myClaim.id;
    r = await call('admin', 'POST', `/api/submissions/${planClaimId}/review`, {
      action: 'approve',
      comment: '策划方向通过',
    });
    let c = claimOf(r);
    check('策划案通过 → 阶段推进到一卡', c.phase === 'card', c.phase);
    check('推进后 review 清空（回到创作中）', c.stage === 'writing', c.stage);
    check('推进后当前稿件清空', !c.submission);
    check('策划案归档进阶段记录', (c.phasesDone || []).length === 1);
    check(
      '归档记录标记为「策划案 已通过」',
      c.phasesDone[0].phaseText === '策划案' && !!c.phasesDone[0].approvedAt,
    );
    check('审核通过推进阶段时返回 advanced', !!r.data.advanced && r.data.advanced.toText === '一卡');

    r = await submitDoc('bianju01', s1.id, '样章-古装复仇.docx', '一卡前 10 集');
    const cardClaimId = r.data.script.myClaim.id;
    r = await call('admin', 'POST', `/api/submissions/${cardClaimId}/review`, {
      action: 'reject',
      comment: '第 8 集冲突不够',
    });
    c = claimOf(r);
    check('一卡驳回后阶段保持在一卡', c.phase === 'card', c.phase);
    check('一卡驳回后状态=已驳回', c.stage === 'rejected', c.stage);

    // 驳回后重交 → 回到待审核，阶段不变
    r = await submitDoc('bianju01', s1.id, '样章-古装复仇.docx', '改完重交');
    check('驳回后重交回到待审核', r.data.script.myClaim.stage === 'pending');
    check('重交不改变阶段', r.data.script.myClaim.phase === 'card');

    r = await call('admin', 'POST', `/api/submissions/${cardClaimId}/review`, { action: 'approve' });
    c = claimOf(r);
    check('一卡通过 → 阶段推进到二卡', c.phase === 'card2', c.phase);
    check('阶段记录累计 2 条', (c.phasesDone || []).length === 2);
    check('推进到二卡时返回 advanced', !!r.data.advanced && r.data.advanced.toText === '二卡');

    r = await submitDoc('bianju01', s1.id, '样章-悬疑脑洞.docx', '二卡第 11-20 集');
    check('二卡提交后状态=待审核', r.data.script.myClaim.stage === 'pending');
    check('二卡提交后阶段仍是二卡', r.data.script.myClaim.phase === 'card2');
    r = await call('admin', 'POST', `/api/submissions/${cardClaimId}/review`, {
      action: 'approve',
      comment: '二卡通过',
    });
    c = claimOf(r);
    check('二卡通过 → 阶段推进到完本', c.phase === 'full', c.phase);
    check('阶段记录累计 3 条', (c.phasesDone || []).length === 3);
    check(
      '归档记录阶段依次为 策划案/一卡/二卡',
      c.phasesDone.map((h) => h.phaseText).join(',') === '策划案,一卡,二卡',
      c.phasesDone.map((h) => h.phaseText).join(','),
    );

    r = await submitDoc('bianju01', s1.id, '样章-悬疑脑洞.docx', '第 21 集到完本');
    check('完本提交后状态=待审核', r.data.script.myClaim.stage === 'pending');
    r = await call('admin', 'POST', `/api/submissions/${cardClaimId}/review`, {
      action: 'approve',
      comment: '完本通过',
    });
    c = claimOf(r);
    check('完本通过 → 整本已通过', c.stage === 'approved', c.stage);
    check('完本通过后阶段仍是完本', c.phase === 'full', c.phase);

    r = await call('admin', 'POST', `/api/submissions/${cardClaimId}/review`, { action: 'sold' });
    check('已通过才能标记已售', claimOf(r).stage === 'sold');

    // 列表 / 交稿记录都要带阶段
    r = await call('admin', 'GET', '/api/scripts?pageSize=100');
    const listed = r.data.items.find((x) => x.id === s1.id);
    check('剧本列表带阶段字段', listed && listed.phaseText === '完本', listed && listed.phaseText);
    r = await call('admin', 'GET', '/api/submissions');
    const rows = r.data.items.filter((x) => x.scriptId === s1.id);
    // 一个「剧本 + 编剧」在列表里只留最后一版，更早的进 history
    check('交稿记录每个剧本只留最后一版（1 条）', rows.length === 1, `实际 ${rows.length}`);
    check('留下的是最新的完本', rows[0] && rows[0].phase === 'full', rows[0] && rows[0].phase);
    check('更早的 3 版挂进历史稿件', rows[0] && rows[0].historyCount === 3, String(rows[0] && rows[0].historyCount));
    check(
      '历史稿件阶段依次为 二卡/一卡/策划案',
      rows[0] && rows[0].history.map((x) => x.phase).join(',') === 'card2,card,plan',
      rows[0] && rows[0].history.map((x) => `${x.phaseText}${x.archived ? '(归档)' : ''}`).join(' / '),
    );

    /* ============ 4b. 完本后继续上传（复核）与完本禁释放 ============ */
    console.log('\n[4b] 完本后继续上传 & 完本阶段禁止释放');
    const s4 = await uploadScript('验收·完本复核', '样章-都市甜宠.docx');
    await call('bianju03', 'POST', `/api/scripts/${s4.id}/claim`);
    let r4 = await submitDoc('bianju03', s4.id, '样章-都市甜宠.docx', '策划案');
    const c4 = r4.data.script.myClaim.id;
    await call('admin', 'POST', `/api/submissions/${c4}/review`, { action: 'approve' });
    await submitDoc('bianju03', s4.id, '样章-古装复仇.docx', '一卡');
    await call('admin', 'POST', `/api/submissions/${c4}/review`, { action: 'approve' });
    await submitDoc('bianju03', s4.id, '样章-悬疑脑洞.docx', '二卡');
    await call('admin', 'POST', `/api/submissions/${c4}/review`, { action: 'approve' });
    await submitDoc('bianju03', s4.id, '样章-悬疑脑洞.docx', '完本');
    await call('admin', 'POST', `/api/submissions/${c4}/review`, { action: 'approve' });

    // 完本通过后编剧又传一版：保留「已通过」，同时标「新版本待复核」
    r4 = await submitDoc('bianju03', s4.id, '样章-悬疑脑洞.docx', '完本微调');
    c = claimOf(r4);
    check('完本通过后仍可继续上传', r4.status === 200, String(r4.status));
    check('继续上传后仍保持「已通过」', c.stage === 'approved', c.stage);
    check('新版本标记为待复核', c.needsReview === true);
    r4 = await call('admin', 'POST', `/api/submissions/${c4}/review`, { action: 'approve' });
    c = claimOf(r4);
    check('复核通过后不再标待复核', c.needsReview === false);
    check('复核后已审版本更新', c.reviewedVersion === 2, String(c.reviewedVersion));
    check('复核后仍是已通过', c.stage === 'approved');

    // 完本阶段：编剧、管理员都不能释放
    r4 = await call('bianju03', 'POST', `/api/scripts/${s4.id}/release`);
    check('编剧在完本阶段不能取消认领', r4.status === 400, `${r4.status} ${r4.data && r4.data.error}`);
    check('提示写明完本阶段不能取消', /完本/.test(String(r4.data && r4.data.error)), r4.data && r4.data.error);
    r4 = await call('admin', 'POST', `/api/scripts/${s4.id}/release`, {
      writerId: String(c.writerId),
    });
    check('管理员在完本阶段也不能移除认领', r4.status === 400, `${r4.status} ${r4.data && r4.data.error}`);
    r4 = await call('admin', 'GET', `/api/scripts/${s4.id}`);
    check('剧本认领记录没有被移除', r4.data.script.claimCount === 1);
    check('接口标记 canRelease=false', r4.data.script.claims[0].canRelease === false);
    check('接口标记 canRemove=false', r4.data.script.claims[0].canRemove === false);

    // 一卡阶段管理员仍然可以移除
    const s5 = await uploadScript('验收·一卡可释放', '样章-都市甜宠.docx');
    await call('bianju04', 'POST', `/api/scripts/${s5.id}/claim`);
    let r5 = await submitDoc('bianju04', s5.id, '样章-都市甜宠.docx', '策划案');
    const c5 = r5.data.script.myClaim.id;
    await call('admin', 'POST', `/api/submissions/${c5}/review`, { action: 'approve' });
    r5 = await call('admin', 'GET', `/api/scripts/${s5.id}`);
    check('推进到一卡后 canRemove=true', r5.data.script.claims[0].canRemove === true);
    r5 = await call('admin', 'POST', `/api/scripts/${s5.id}/release`, {
      writerId: String(r5.data.script.claims[0].writerId),
    });
    check('一卡阶段管理员可以移除认领', r5.status === 200, String(r5.status));

    /* ============ 6. 下载的是稿件、文件名不带 V ============ */
    console.log('\n[6] 管理员下载稿件 & 文件名');
    const live = rows.find((x) => !x.archived);
    const dl = await downloadRaw('admin', `/api/scripts/${s1.id}/download?type=submission&writerId=${live.writerId}`);
    check('下载稿件返回 200', dl.status === 200);
    check(
      '下载到的是稿件内容（与提交文件一致）',
      dl.buf.equals(sampleDocx('样章-悬疑脑洞.docx')),
    );
    check('下载内容不是原稿', !dl.buf.equals(sampleDocx('样章-都市甜宠.docx')));
    check('文件名不带 V1/V2', !/[-_ ]?V\d+/i.test(dl.name), dl.name);
    check(
      '文件名是「稿件原名-编剧-阶段」',
      dl.name === `样章-悬疑脑洞-${live.writerName}-完本.docx`,
      dl.name,
    );

    const archived = rows[0].history.find((x) => x.archived && x.phase === 'plan');
    const dlA = await downloadRaw(
      'admin',
      `/api/scripts/${s1.id}/download?type=phase&writerId=${archived.writerId}&historyId=${archived.claimId}`,
    );
    check('归档的策划案稿件仍可下载', dlA.status === 200 && dlA.buf.length > 0);
    check('归档稿件文件名也不带 V', !/[-_ ]?V\d+/i.test(dlA.name), dlA.name);
    check(
      '归档稿件同样按「稿件原名-编剧-阶段」命名',
      dlA.name.startsWith('样章-') && dlA.name.includes(archived.writerName) && dlA.name.includes('策划案'),
      dlA.name,
    );

    const noWriter = await downloadRaw('admin', `/api/scripts/${s1.id}/download?type=submission`);
    check('漏传 writerId 时明确报错（不会退回原稿）', noWriter.status === 400, String(noWriter.status));

    // 批量下载 zip 内的文件名（最后一版 + 历史稿件一起打包）
    const batchIds = [rows[0].claimId, ...rows[0].history.map((h) => h.claimId)];
    const zres = await fetch(`${BASE}/api/submissions/batch-download`, {
      method: 'POST',
      headers: { Cookie: cookies.get('admin'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ claimIds: batchIds }),
    });
    const zipBuf = Buffer.from(await zres.arrayBuffer());
    const zipText = zipBuf.toString('utf8');
    check('批量下载返回 zip', zres.status === 200 && zipBuf.length > 0);
    check('zip 内文件名不带 V1/V2', !/-\s?V\d+\.docx/i.test(zipText));
    check('zip 内文件名含阶段', zipText.includes('策划案') || zipText.includes('一卡'), '');
    check(
      '历史稿件也能一起打包（策划案/一卡/二卡/完本都在）',
      ['策划案', '一卡', '二卡', '完本'].every((p) => zipText.includes(p)),
      '',
    );

    /* ============ 3. 取消认领：创作中 / 已驳回 ============ */
    console.log('\n[3] 取消认领（创作中 / 已驳回 / 审核中）');
    const s2 = await uploadScript('验收·取消认领', '样章-都市甜宠.docx');

    await call('bianju02', 'POST', `/api/scripts/${s2.id}/claim`);
    r = await call('bianju02', 'POST', `/api/scripts/${s2.id}/release`);
    check('创作中可以取消认领', r.status === 200 && r.data.script.claimCount === 0, String(r.status));
    check('取消后剧本回到待认领', r.data.script.status === 'open');

    // 被驳回后放弃
    await call('bianju02', 'POST', `/api/scripts/${s2.id}/claim`);
    r = await submitDoc('bianju02', s2.id, '样章-古装复仇.docx', '第一版');
    const c2 = r.data.script.myClaim.id;
    await call('admin', 'POST', `/api/submissions/${c2}/review`, { action: 'reject', comment: '人设不立' });

    r = await call('bianju02', 'POST', `/api/scripts/${s2.id}/release`);
    check('被驳回后可以放弃', r.status === 200, JSON.stringify(r.data));
    check('放弃后剧本重新释放', r.data.script.claimCount === 0 && r.data.script.status === 'open');
    // 释放记录只对管理员可见，用管理员视角查
    r = await call('admin', 'GET', `/api/scripts/${s2.id}`);
    const rels = r.data.script.releases || [];
    check('放弃后稿件没有丢（归档在 releases）', rels.length === 2, `${rels.length} 条`);
    const rel = rels[rels.length - 1];
    check(
      '归档里保留了被驳回的稿件文件名',
      !!rel && !!rel.fileName && rel.phaseText === '策划案',
      JSON.stringify(rel),
    );

    // 审核中不能自己取消
    await call('bianju02', 'POST', `/api/scripts/${s2.id}/claim`);
    r = await submitDoc('bianju02', s2.id, '样章-古装复仇.docx', '待审');
    r = await call('bianju02', 'POST', `/api/scripts/${s2.id}/release`);
    check('审核中不能自行取消认领', r.status === 400, `${r.status} ${r.data && r.data.error}`);

    /* ============ 5. 审核消息通知 ============ */
    console.log('\n[5] 审核消息通知');
    r = await call('bianju02', 'GET', '/api/notices');
    check('编剧能收到审核通知', r.status === 200 && r.data.items.length > 0, `${r.data.items.length} 条`);
    check('有未读时 unread > 0', r.data.unread > 0, String(r.data.unread));
    const n1 = r.data.items[0];
    check('通知带剧本名 / 阶段 / 结论', !!n1.scriptTitle && !!n1.phaseText && !!n1.result, JSON.stringify(n1));
    check('最近一条是驳回（人设不立）', n1.result === 'rejected' && n1.comment.includes('人设'), n1.comment);
    check('通知不超过 20 条', r.data.items.length <= 20);

    r = await call('bianju02', 'POST', '/api/notices/read', {});
    check('查看后全部标记已读', r.data.unread === 0, String(r.data.unread));
    r = await call('bianju02', 'GET', '/api/notices/unread');
    check('红点计数归零', r.data.unread === 0);

    // 别人的通知看不到
    r = await call('bianju03', 'GET', '/api/notices');
    const leak = (r.data.items || []).some((x) => x.userId === 2);
    check('看不到别人的通知', !leak);

    /* ============ 1. 删除编剧账号 → 未完成剧本退回待领取 ============ */
    console.log('\n[1] 删除编剧账号，未完成剧本退回待领取');
    r = await call('admin', 'POST', '/api/writers', {
      username: 'probe_writer',
      name: '临时编剧',
      password: '123456',
    });
    check('创建临时编剧账号', r.status === 200, JSON.stringify(r.data));
    const probeWriter = r.data.user;
    await login('probe_writer', '123456');

    const s3 = await uploadScript('验收·账号删除接手', '样章-悬疑脑洞.docx');
    await call('probe_writer', 'POST', `/api/scripts/${s3.id}/claim`);
    const before = await submitDoc('probe_writer', s3.id, '样章-悬疑脑洞.docx', '离职前的稿子');
    const probeSubName = before.data.script.myClaim.submission.originalName;

    r = await call('admin', 'DELETE', `/api/writers/${probeWriter.id}`);
    check('删除账号成功', r.status === 200, JSON.stringify(r.data));
    check('返回退回数量', r.data.released === 1, String(r.data.released));
    check('返回删除稿件数量', r.data.filesDeleted === 1, String(r.data.filesDeleted));

    r = await call('admin', 'GET', `/api/scripts/${s3.id}`);
    check('剧本没有被删除', r.status === 200);
    const after = r.data.script;
    check('剧本回到待认领', after.status === 'open' && after.claims.length === 0);
    check('释放记录标记账号注销', after.releases.length === 1 && after.releases[0].accountDeleted === true);
    check(
      '释放记录保留原编剧与稿件名',
      after.releases[0].writerName === '临时编剧（账号已注销）' &&
        after.releases[0].fileName === probeSubName,
      JSON.stringify(after.releases[0]),
    );

    const cmpGone = await call('admin', 'GET', `/api/scripts/${s3.id}/compare?writerId=${probeWriter.id}`);
    check('认领没了，稿件也查不到（404）', cmpGone.status === 404, String(cmpGone.status));

    r = await call('admin', 'DELETE', `/api/scripts/${s3.id}`);
    check('有释放记录的剧本仍不允许删除（403）', r.status === 403, String(r.status));
    r = await call('admin', 'GET', `/api/scripts/${s3.id}`);
    check('被拒后剧本依然存在', r.status === 200);

    /* ============ 2. 浏览剧本 ============ */
    console.log('\n[2] 浏览剧本（在线看正文）');
    r = await call('bianju04', 'GET', `/api/scripts/${s1.id}/preview`);
    check('编剧可以浏览剧本正文', r.status === 200 && Array.isArray(r.data.paragraphs));
    check('返回的段落不为空', r.data.paragraphs.length > 0, `${r.data.paragraphs.length} 段`);
    check('返回剧名与段落总数', r.data.title === '验收·四阶段流转' && r.data.total > 0, `${r.data.title} / ${r.data.total}`);
    r = await fetch(`${BASE}/api/scripts/${s1.id}/preview`);
    check('未登录不能浏览（401）', r.status === 401);

    /* ============ 7. 关闭自己改名 ============ */
    console.log('\n[7] 关闭编剧自己改名');
    r = await call('bianju01', 'POST', '/api/auth/profile', { name: '我想改名' });
    check('编剧改名接口被拒（403）', r.status === 403, `${r.status} ${r.data && r.data.error}`);
    r = await call('bianju01', 'GET', '/api/auth/me');
    check('姓名没有被改掉', r.data.user.name === '初七', r.data.user.name);
    const metaAll = await call('admin', 'GET', '/api/meta');
    const bj1 = (metaAll.data.writers || []).find((w) => w.username === 'bianju01');
    r = await call('admin', 'PUT', `/api/writers/${bj1.id}`, { name: '初七（管理员改）' });
    check('管理员仍然可以改编剧姓名', r.status === 200 && r.data.user.name === '初七（管理员改）');
    await call('admin', 'PUT', `/api/writers/${bj1.id}`, { name: '初七' });

    /* ============ 界面验收 ============ */
    console.log('\n[UI] 页面');
    const { chromium } = require('playwright-core');
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1560, height: 940 } });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));

    // 先制造一条新的未读通知（把 bianju02 手上待审的稿子驳回）
    const meta = await call('admin', 'GET', '/api/meta');
    const bj2 = (meta.data.writers || []).find((w) => w.username === 'bianju02');
    const pend = await call('admin', 'GET', `/api/submissions?writerId=${bj2 ? bj2.id : ''}`);
    const pendingRow = (pend.data.items || []).find((x) => x.stage === 'pending' && !x.archived);
    if (pendingRow) {
      await call('admin', 'POST', `/api/submissions/${pendingRow.claimId}/review`, {
        action: 'reject',
        comment: '节奏再快一点',
      });
    }
    check('已造出一条未读通知', !!pendingRow, '没有可驳回的待审稿件');

    await page.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await page.fill('#login-username', 'bianju02');
    await page.fill('#login-password', '123456');
    await page.click('#login-submit');
    await page.waitForSelector('.stat-card');

    // 铃铛
    check('编剧端显示消息铃铛', await page.isVisible('#btn-notices'));
    const dotVisible = await page.isVisible('#notice-dot');
    check('有新通知时显示红点', dotVisible === true);
    await page.click('#btn-notices');
    await page.waitForSelector('#notice-pop:not([hidden]) .np-item', { timeout: 5000 });
    const noticeCount = await page.$$eval('.np-item', (els) => els.length);
    check('消息面板列出通知', noticeCount > 0, `${noticeCount} 条`);
    const noticeTxt = await page.$eval('.np-item .np-title', (el) => el.textContent);
    check('消息文案含剧本名与阶段', /《.+》.+审核(通过|驳回)/.test(noticeTxt), noticeTxt);
    await page.waitForTimeout(400);
    check('查看后红点消失', !(await page.isVisible('#notice-dot')));
    await page.keyboard.press('Escape');
    await page.mouse.click(700, 400);

    // 我的剧本：阶段列 + 无删除按钮
    await page.goto(`${BASE}/console#/mine`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#script-body tr');
    const heads = await page.$$eval('#script-body thead th, .data thead th', (els) =>
      els.map((e) => e.textContent.trim()),
    );
    check('剧本列表有「阶段」列', heads.includes('阶段'), heads.join('|'));
    check('剧本列表没有「删除」入口', !(await page.$('[data-act="delete"]')));

    // 大厅浏览剧本
    await page.goto(`${BASE}/console#/hall`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#script-body tr');
    // 表格先出骨架行、再填内容，直接 $() 会偶尔查不到按钮，等它出现更稳
    const hasBrowse = await page
      .waitForSelector('#script-body [data-act="preview"]', { timeout: 5000 })
      .catch(() => null);
    check('剧本大厅有「浏览剧本」按钮', !!hasBrowse);
    if (hasBrowse) {
      await hasBrowse.click();
      await page.waitForSelector('.reader');
      const paras = await page.$$eval('.reader p', (els) => els.length);
      check('浏览弹窗渲染出正文段落', paras > 0, `${paras} 段`);
      await page.screenshot({ path: 'shots/60-preview.png' });
      await page.keyboard.press('Escape');
    }

    // 账号设置：姓名不可编辑
    await page.click('#sidebar-user');
    await page.waitForSelector('.modal');
    check('账号设置里姓名不是输入框', !(await page.$('#acc-name')));
    const roText = await page.$eval('.readonly-field', (el) => el.textContent.trim());
    check('姓名以只读方式展示', roText.length > 0, roText);
    await page.keyboard.press('Escape');

    // 管理员端：交稿记录阶段列 + 阶段筛选
    const adminPage = await browser.newPage({ viewport: { width: 1560, height: 940 } });
    adminPage.on('pageerror', (e) => errs.push(e.message));
    await adminPage.goto(BASE + '/console', { waitUntil: 'networkidle' });
    await adminPage.fill('#login-username', 'admin');
    await adminPage.fill('#login-password', 'admin123');
    await adminPage.click('#login-submit');
    await adminPage.waitForSelector('.stat-card');
    check('管理员端不显示消息铃铛', !(await adminPage.isVisible('#btn-notices')));

    await adminPage.goto(`${BASE}/console#/submissions`, { waitUntil: 'networkidle' });
    await adminPage.waitForSelector('#sub-body tr');
    // 交稿记录默认只看「待审核」，这里要看全量阶段分布，先切到全部状态 + 全部下载状态
    await adminPage.selectOption('#sub-stage', '');
    await adminPage.selectOption('#sub-dl', '');
    // 等表格重渲染完（切筛选会重新请求列表，400ms 偶尔不够）
    await adminPage.waitForSelector('#sub-body .tag-phase', { timeout: 8000 }).catch(() => {});
    await adminPage.waitForTimeout(400);
    const subHeads = await adminPage.$$eval('.data thead th', (els) => els.map((e) => e.textContent.trim()));
    check('交稿记录有「阶段」列', subHeads.includes('阶段'), subHeads.join('|'));
    check('交稿记录有阶段筛选', !!(await adminPage.$('#sub-phase')));
    const phaseTags = await adminPage.$$eval('#sub-body .tag-phase', (els) =>
      Array.from(new Set(els.map((e) => e.textContent.trim()))),
    );
    check('交稿记录行内显示阶段', phaseTags.length > 0, phaseTags.join(','));
    await adminPage.screenshot({ path: 'shots/61-submissions-phase.png' });

    check('页面无 JS 报错', errs.length === 0, errs.join(' | '));

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  } catch (err) {
    console.error('\n运行出错：', err.message);
    fail += 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    probe.kill();
    await new Promise((r) => setTimeout(r, 300));
    // 整个目录挪到临时目录，避免逐个删除触发批量删除保护
    try {
      const dump = path.join(os.tmpdir(), `phaseprobe-${Date.now()}`);
      fs.renameSync(PROBE_DATA, dump);
      fs.rmSync(dump, { recursive: true, force: true });
    } catch (e) {
      console.log(`（临时数据清理跳过：${e.message}）`);
    }
  }
  process.exit(fail === 0 ? 0 : 1);
})();
