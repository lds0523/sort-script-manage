'use strict';

/**
 * 本轮需求验收（跑在 data-previewprobe 副本 + 5183 临时服务上，不碰真实数据）：
 *
 *  1. 稿件下载名改成「稿件原名-编剧-阶段.docx」——按编剧交上来的文件名来
 *  2. 老数据（稿件名本身已带「-编剧-阶段」）不会拼成「…-江舟-江舟-策划案」
 *  3. 稿件可以在线浏览（不用先下载）：管理员 / 本人可看，别人 403，未登录 401
 *  4. 归档的阶段稿件也能浏览，且预览里给的下载参数能直接下到同名文件
 *  5. 批量打包 zip 里的文件名与单条下载一致
 *
 * 跑法：node tools/test-submission-preview.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { openZip } = require('../lib/zip');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-previewprobe');
const PORT = Number(process.env.PROBE_PORT || 5183);
const BASE = `http://127.0.0.1:${PORT}`;
const SAMPLE_DIR = path.join(ROOT, 'data', 'samples');
const SAMPLE = '样章-都市甜宠.docx';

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
  if (fs.existsSync(PROBE_DATA)) fs.rmSync(PROBE_DATA, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DATA, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data', 'db.json'), path.join(PROBE_DATA, 'db.json'));
  fs.cpSync(path.join(ROOT, 'data', 'uploads'), path.join(PROBE_DATA, 'uploads'), { recursive: true });
  // 认领流水归零，免得撞上「一天 10 次」的上限
  const file = path.join(PROBE_DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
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

/* ---------------- HTTP 小工具 ---------------- */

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

async function raw(who, url) {
  const r = await fetch(`${BASE}${url}`, { headers: { Cookie: cookies.get(who) || '' } });
  const buf = Buffer.from(await r.arrayBuffer());
  const cd = r.headers.get('content-disposition') || '';
  const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  return { status: r.status, buf, name: m ? decodeURIComponent(m[1]) : '' };
}

async function uploadScript(title) {
  const fd = new FormData();
  fd.append('title', title);
  fd.append('type', 'AI真人剧');
  fd.append('genre', '都市');
  fd.append('tags', '验收');
  fd.append('claimLimit', '1');
  fd.append('file', new Blob([fs.readFileSync(path.join(SAMPLE_DIR, SAMPLE))]), `${title}.docx`);
  const res = await call('admin', 'POST', '/api/scripts', fd);
  if (res.status !== 200) throw new Error(`上传剧本失败：${res.status}`);
  return res.data.script;
}

async function submit(who, scriptId, fileName, note) {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(path.join(SAMPLE_DIR, SAMPLE))]), fileName);
  fd.append('note', note || '');
  return call(who, 'POST', `/api/scripts/${scriptId}/submit`, fd);
}

/* ---------------- 主流程 ---------------- */

let probe = null;

(async () => {
  prepareData();
  probe = startProbe();
  if (!(await waitReady())) throw new Error('探针服务没起来');
  console.log(`探针服务：${BASE}（数据副本 data-previewprobe）\n`);

  await login('admin', 'admin123');
  const mk = await call('admin', 'POST', '/api/writers', {
    username: 'preview_probe',
    name: '预览验收',
    password: '123456',
  });
  check('创建验收编剧账号', mk.status === 200, JSON.stringify(mk.data).slice(0, 120));
  await login('preview_probe', '123456');
  await login('bianju02', '123456');

  /* ---------- 1. 下载名按稿件原名 ---------- */
  console.log('\n【1】稿件下载名 = 稿件原名-编剧-阶段');
  const s1 = await uploadScript('稿件预览验收');
  await call('preview_probe', 'POST', `/api/scripts/${s1.id}/claim`);
  const sub1 = await submit('preview_probe', s1.id, '第一章 初遇.docx', '第一版策划案');
  check('交稿成功', sub1.status === 200, `${sub1.status} ${sub1.data && sub1.data.error}`);
  const claim1 = sub1.data.script.myClaim;

  const dl1 = await raw(
    'admin',
    `/api/scripts/${s1.id}/download?type=submission&writerId=${claim1.writerId}`,
  );
  check('下载稿件返回 200', dl1.status === 200, String(dl1.status));
  check(
    '文件名是「第一章 初遇-预览验收-策划案.docx」',
    dl1.name === '第一章 初遇-预览验收-策划案.docx',
    dl1.name,
  );
  check('文件名里没有 V1/V2', !/V\d/.test(dl1.name), dl1.name);

  // 老数据风格：稿件名本身已经带「-策划案-预览验收」
  const s2 = await uploadScript('稿件预览验收·老命名');
  await call('preview_probe', 'POST', `/api/scripts/${s2.id}/claim`);
  const sub2 = await submit(
    'preview_probe',
    s2.id,
    '稿件预览验收·老命名-策划案-预览验收.docx',
    '老命名风格',
  );
  const dl2 = await raw(
    'admin',
    `/api/scripts/${s2.id}/download?type=submission&writerId=${sub2.data.script.myClaim.writerId}`,
  );
  check(
    '老命名不会重复拼成「…-预览验收-预览验收-策划案」',
    dl2.name === '稿件预览验收·老命名-预览验收-策划案.docx',
    dl2.name,
  );

  /* ---------- 2. 稿件在线浏览 ---------- */
  console.log('\n【2】稿件在线浏览');
  const pv = await call('admin', 'GET', `/api/submissions/${claim1.id}/preview`);
  check('管理员能浏览稿件（200）', pv.status === 200, `${pv.status} ${pv.data && pv.data.error}`);
  const p = pv.data || {};
  check('返回正文段落', Array.isArray(p.paragraphs) && p.paragraphs.length > 0, String((p.paragraphs || []).length));
  check('带稿件原名', p.fileName === '第一章 初遇.docx', p.fileName);
  check('带编剧与阶段', p.writerName === '预览验收' && p.phaseText === '策划案', `${p.writerName} / ${p.phaseText}`);
  check('带版本号', p.version === 1, String(p.version));
  check('未截断时 truncated = false', p.truncated === false, String(p.truncated));
  check('返回的下载参数是 submission', p.download && p.download.type === 'submission', JSON.stringify(p.download));
  // 字数统计：样章正文 166 字（不计空白，全角空格也不算），11 段
  check('返回全文字数 chars = 166', p.chars === 166, String(p.chars));
  check('未截断时 shownChars 等于全文字数', p.shownChars === 166, String(p.shownChars));
  check('返回段落上限 limit = 4000', p.limit === 4000, String(p.limit));
  check(
    'chars 与正文实际字数对得上',
    p.chars === (p.paragraphs || []).join('').replace(/\s/g, '').length,
    `${p.chars} vs ${(p.paragraphs || []).join('').replace(/\s/g, '').length}`,
  );

  const pvMine = await call('preview_probe', 'GET', `/api/submissions/${claim1.id}/preview`);
  check('编剧能浏览自己交的稿', pvMine.status === 200, String(pvMine.status));

  const pvOther = await call('bianju02', 'GET', `/api/submissions/${claim1.id}/preview`);
  check('别的编剧看不到（403）', pvOther.status === 403, `${pvOther.status} ${pvOther.data && pvOther.data.error}`);

  const pvAnon = await fetch(`${BASE}/api/submissions/${claim1.id}/preview`);
  check('未登录被拒（401）', pvAnon.status === 401, String(pvAnon.status));

  const pv404 = await call('admin', 'GET', '/api/submissions/NOPE/preview');
  check('不存在的稿件返回 404', pv404.status === 404, String(pv404.status));

  // 预览里给的下载参数，直接下载应当同名
  const dlFromPv = await raw(
    'admin',
    `/api/scripts/${p.scriptId}/download?type=${p.download.type}&writerId=${p.download.writerId}`,
  );
  check('用预览返回的参数下载同名文件', dlFromPv.name === p.download.name, `${dlFromPv.name} vs ${p.download.name}`);

  /* ---------- 3. 归档阶段稿件也能浏览 ---------- */
  console.log('\n【3】归档阶段稿件浏览');
  const ap = await call('admin', 'POST', `/api/submissions/${claim1.id}/review`, {
    action: 'approve',
    comment: '策划案 OK',
  });
  check('策划案审核通过（进入一卡）', ap.status === 200, `${ap.status} ${ap.data && ap.data.error}`);
  const sub1b = await submit('preview_probe', s1.id, '第二章 交锋.docx', '一卡阶段');
  check('一卡阶段交稿成功', sub1b.status === 200, `${sub1b.status} ${sub1b.data && sub1b.data.error}`);

  const rows = (await call('admin', 'GET', '/api/submissions')).data.items || [];
  // 列表只留最后一版（一卡），归档的策划案挂在它的 history 里
  const liveRow = rows.find((r) => r.scriptId === s1.id && r.writerId);
  const archivedRow =
    liveRow && liveRow.history.find((h) => h.archived && h.phase === 'plan');
  check('交稿记录里能查到归档的策划案', !!archivedRow, String(rows.length));
  check('归档的策划案不在列表里另占一行', !rows.some((r) => r.scriptId === s1.id && r.archived && r.phase === 'plan'));

  const pvA = await call('admin', 'GET', `/api/submissions/${archivedRow.claimId}/preview`);
  check('归档稿件能浏览（200）', pvA.status === 200, `${pvA.status} ${pvA.data && pvA.data.error}`);
  check('归档稿件标记 archived', pvA.data && pvA.data.archived === true, String(pvA.data && pvA.data.archived));
  check('归档预览的是策划案那份', pvA.data && pvA.data.fileName === '第一章 初遇.docx', pvA.data && pvA.data.fileName);
  check(
    '归档预览给出 phase 下载参数',
    pvA.data && pvA.data.download && pvA.data.download.type === 'phase' && !!pvA.data.download.historyId,
    JSON.stringify(pvA.data && pvA.data.download),
  );

  const dlA = await raw(
    'admin',
    `/api/scripts/${pvA.data.scriptId}/download?type=${pvA.data.download.type}&writerId=${pvA.data.download.writerId}&historyId=${pvA.data.download.historyId}`,
  );
  check('归档稿件下载成功', dlA.status === 200, String(dlA.status));
  check('归档下载名与预览一致', dlA.name === '第一章 初遇-预览验收-策划案.docx', dlA.name);

  /* ---------- 4. 批量打包文件名 ---------- */
  console.log('\n【4】批量打包 zip 文件名');
  const zres = await fetch(`${BASE}/api/submissions/batch-download`, {
    method: 'POST',
    headers: { Cookie: cookies.get('admin'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ claimIds: [claim1.id, sub2.data.script.myClaim.id] }),
  });
  check('返回 zip', zres.status === 200, String(zres.status));
  const z = openZip(Buffer.from(await zres.arrayBuffer()));
  const names = z.names();
  check('zip 里有 2 份稿件', names.length === 2, names.join(' | '));
  check(
    'zip 内文件名按稿件原名（打的是当前版本）',
    names.includes('第二章 交锋-预览验收-一卡.docx'),
    names.join(' | '),
  );
  check('zip 内文件名无 V', !names.some((n) => /V\d/.test(n)), names.join(' | '));

  /* ---------- 5. 原稿浏览没被改坏 ---------- */
  console.log('\n【5】原稿浏览回归');
  const pvOrig = await call('preview_probe', 'GET', `/api/scripts/${s1.id}/preview`);
  check('原稿仍可浏览（200）', pvOrig.status === 200, `${pvOrig.status} ${pvOrig.data && pvOrig.data.error}`);
  check('原稿预览走的是 original 分支', pvOrig.data && pvOrig.data.fileName === '稿件预览验收.docx', pvOrig.data && pvOrig.data.fileName);
  check('原稿预览也带字数（166 字）', pvOrig.data && pvOrig.data.chars === 166, String(pvOrig.data && pvOrig.data.chars));

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  probe.kill();
  await new Promise((r) => setTimeout(r, 400));
  const trash = path.join(os.tmpdir(), `previewprobe-${Date.now()}`);
  try {
    fs.renameSync(PROBE_DATA, trash);
  } catch {
    /* 挪不走就留着，下次跑会重建 */
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n运行出错：', e.message);
  try {
    probe && probe.kill();
  } catch {
    /* ignore */
  }
  process.exit(2);
});
