#!/usr/bin/env node
/**
 * 生成一条「调色板对比」演示数据：
 *   管理员上传原稿 → 编剧认领 → 上交修改稿
 *
 * 用法：
 *   node tools/seed-compare-demo.js                       # 默认短样本
 *   node tools/seed-compare-demo.js --long                # 长篇样本（验证同步滚动）
 *   node tools/seed-compare-demo.js --title=xxx --orig=a.docx --sub=b.docx
 */
const fs = require('fs');
const path = require('path');

const SAMPLES = path.join(__dirname, '..', 'data', 'samples');
const DIFF = path.join(SAMPLES, 'diff');
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
};
const has = (name) => argv.includes(`--${name}`);

const BASE = flag('base', 'http://127.0.0.1:5178');
const LONG = has('long');
const TITLE = flag('title', LONG ? '长篇测试稿（对比演示）' : '迟到的告白（对比演示）');
const ORIG = flag('orig', LONG ? '长篇-原稿.docx' : '样章-都市甜宠.docx');
const SUB = flag('sub', LONG ? '长篇-修改稿.docx' : '样章-都市甜宠-修改稿.docx');
const GENRE = flag('genre', LONG ? '古装' : '甜宠');

function fileBlob(name) {
  const abs = [path.join(DIFF, name), path.join(SAMPLES, name)].find((p) => fs.existsSync(p));
  if (!abs) throw new Error('找不到样本文件：' + name);
  const buf = fs.readFileSync(abs);
  return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}

async function login(username, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`登录失败 ${username} ${res.status}`);
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

async function api(cookie, url, opts = {}) {
  const res = await fetch(BASE + url, { ...opts, headers: { cookie, ...(opts.headers || {}) } });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  if (!res.ok) throw new Error(`${url} -> ${res.status} ${text.slice(0, 200)}`);
  return json;
}

(async () => {
  const admin = await login('admin', 'admin123');
  const writers = await api(admin, '/api/writers');
  const list = writers.items || writers;
  const writer = list.find((w) => w.role !== 'admin');
  if (!writer) throw new Error('没有可用的编剧账号');

  const form = new FormData();
  form.set('title', TITLE);
  form.set('type', 'AI真人剧');
  form.set('genre', GENRE);
  form.set('tags', LONG ? '宅斗 / 复仇' : '都市 / 救赎');
  form.set('platformStandard', '红果短剧：0.3 万');
  form.set('remark', '用于验证调色板对比功能');
  form.set('claimLimit', '1');
  form.set('file', fileBlob(ORIG), ORIG);
  const created = await api(admin, '/api/scripts', { method: 'POST', body: form });
  const scriptId = created.id || created.script?.id;
  console.log('创建剧本', scriptId, TITLE);

  const wCookie = await login(writer.username, process.env.DEMO_WRITER_PWD || '123456');
  await api(wCookie, `/api/scripts/${scriptId}/claim`, { method: 'POST' });
  console.log('认领成功：', writer.name);

  const sub = new FormData();
  sub.set('note', '第二稿：重写开场台词，删掉两段旁白');
  sub.set('file', fileBlob(SUB), SUB);
  await api(wCookie, `/api/scripts/${scriptId}/submit`, { method: 'POST', body: sub });
  console.log('交稿成功');

  const cmp = await api(admin, `/api/scripts/${scriptId}/compare?writerId=${writer.id}`);
  console.log('对比结果：', JSON.stringify(cmp.stats), '段落', JSON.stringify(cmp.paragraphs));
  console.log('SCRIPT_ID=' + scriptId);
})().catch((e) => {
  console.error('失败：', e.message);
  process.exit(1);
});
