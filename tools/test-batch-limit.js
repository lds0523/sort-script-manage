'use strict';

/**
 * 批量上传上限（200 个）验收。
 *
 *   A. 主服务：201 个被拒且不落库；200 个全部成功，剧名取文件名
 *   B. 临时服务（独立数据目录 + 限额 5）：超限请求不能在上传目录留下孤儿文件
 *
 * B 单独起一个进程，是因为部分环境对单进程累计删除有保护，
 * 主服务跑久了会把清理动作拦掉，用小限额独立验证才准确。
 *
 *   node tools/test-batch-limit.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BASE = process.env.BASE || 'http://127.0.0.1:5178';
const SAMPLE = path.join(ROOT, 'data', 'samples', '样章-都市甜宠.docx');
const UPLOAD_DIR = path.join(ROOT, 'data', 'uploads');
const PROBE_DIR = path.join(ROOT, 'data-probe');
const PROBE_PORT = 5199;
const LIMIT = 200;
const PREFIX = '批量上限验收-';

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

function client(base) {
  let cookie = '';
  return async function req(p, opts = {}) {
    const res = await fetch(base + p, {
      ...opts,
      headers: { ...(opts.headers || {}), ...(cookie ? { Cookie: cookie } : {}) },
    });
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
    return res;
  };
}

function batchForm(count, prefix = PREFIX) {
  const buf = fs.readFileSync(SAMPLE);
  const form = new FormData();
  form.append('type', 'AI真人剧');
  form.append('genre', '都市');
  form.append('tags', '');
  for (let i = 1; i <= count; i += 1) {
    form.append('files', new Blob([buf]), `${prefix}${String(i).padStart(3, '0')}.docx`);
  }
  return form;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- B. 独立小限额服务，验证超限不留孤儿 ---------------- */
async function verifyCleanup() {
  console.log('\n3. 独立小限额服务（上限 5）：超限请求不能留下孤儿文件');
  fs.rmSync(PROBE_DIR, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DIR, { recursive: true });

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PROBE_PORT), DATA_DIR: PROBE_DIR, BATCH_UPLOAD_LIMIT: '5' },
    stdio: 'ignore',
  });

  const probeUploads = path.join(PROBE_DIR, 'uploads');
  const base = `http://127.0.0.1:${PROBE_PORT}`;
  try {
    // 等服务起来
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        await fetch(`${base}/api/meta`);
        ready = true;
        break;
      } catch {
        await sleep(250);
      }
    }
    if (!ready) {
      check('临时服务启动', false, '10 秒内没起来');
      return;
    }

    const req = client(base);
    await req('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });

    const before = fs.readdirSync(probeUploads).length;
    const over = await req('/api/scripts/batch', { method: 'POST', body: batchForm(6, 'probe-') });
    const overData = await over.json().catch(() => ({}));
    check('超限返回 400', over.status === 400, `HTTP ${over.status}`);
    check('提示带上限数字', String(overData.error || '').includes('5'), overData.error);

    // 清理队列是 5 个/100ms，6 个文件 1 秒内清完
    await sleep(1200);
    const after = fs.readdirSync(probeUploads).length;
    check('超限请求没留下孤儿文件', after === before, `${before} → ${after}`);

    const ok = await req('/api/scripts/batch', { method: 'POST', body: batchForm(5, 'probe-') });
    const okData = await ok.json();
    check('限额内正常上传', ok.status === 200 && okData.created.length === 5, `创建 ${okData.created && okData.created.length}`);
    await sleep(300);
    check('正常上传的文件都保留了', fs.readdirSync(probeUploads).length === before + 5, `${fs.readdirSync(probeUploads).length} 个`);
  } finally {
    child.kill();
    await sleep(300);
    fs.rmSync(PROBE_DIR, { recursive: true, force: true });
  }
}

(async () => {
  if (!fs.existsSync(SAMPLE)) throw new Error(`缺少示例剧本：${SAMPLE}`);

  const admin = client(BASE);
  await admin('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });

  let createdIds = [];

  try {
    console.log(`\n1. 主服务：传 ${LIMIT + 1} 个文件，应该被拒`);
    const over = await admin('/api/scripts/batch', { method: 'POST', body: batchForm(LIMIT + 1) });
    const overData = await over.json().catch(() => ({}));
    check('返回 400', over.status === 400, `HTTP ${over.status}`);
    check('提示里带上限数字', String(overData.error || '').includes(String(LIMIT)), overData.error);

    const listAfter = await (await admin('/api/scripts?keyword=' + encodeURIComponent(PREFIX))).json();
    check('没有落任何剧本数据', listAfter.total === 0, `${listAfter.total} 条`);

    console.log(`\n2. 主服务：传 ${LIMIT} 个文件，应该全部成功`);
    const ok = await admin('/api/scripts/batch', { method: 'POST', body: batchForm(LIMIT) });
    const okData = await ok.json();
    check('返回 200', ok.status === 200, `HTTP ${ok.status}`);
    check(
      `创建了 ${LIMIT} 条`,
      okData.created && okData.created.length === LIMIT,
      `${okData.created && okData.created.length} 条`,
    );
    check('没有失败项', okData.failed && okData.failed.length === 0, `${okData.failed && okData.failed.length} 个失败`);
    createdIds = (okData.created || []).map((x) => x.id);

    const list = await (
      await admin('/api/scripts?keyword=' + encodeURIComponent(PREFIX) + '&pageSize=100')
    ).json();
    check('列表里能查到这些剧本', list.total === LIMIT, `${list.total} 条`);
    const sample = list.items[0];
    check('剧名取自文件名', sample && sample.title.startsWith(PREFIX), sample && sample.title);
    check('认领上限统一为 1', sample && sample.claimLimit === 1, sample && String(sample.claimLimit));
    check('不再带平台标准字段', sample && !('platformStandard' in sample));
  } finally {
    console.log('\n4. 清理测试数据');
    let removed = 0;
    for (const id of createdIds) {
      const r = await admin(`/api/scripts/${id}`, { method: 'DELETE' });
      if (r.ok) removed += 1;
    }
    console.log(`  已删除 ${removed} 条`);
    const left = await (await admin('/api/scripts?keyword=' + encodeURIComponent(PREFIX))).json();
    check('测试数据已清空', left.total === 0, `${left.total} 条残留`);
  }

  await verifyCleanup();

  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('执行出错：', e);
  process.exit(1);
});
