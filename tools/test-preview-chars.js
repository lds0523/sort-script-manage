'use strict';

/**
 * 在线浏览「字数统计」验收（自带探针：data-charsprobe 副本 + 5185 端口 + PREVIEW_LIMIT=3）
 *
 * 验的是三件事：
 *  1. 字数口径 = 不计空白的字符数（含标点、数字；半角空格和全角空格都不算）
 *  2. chars 是**全文**字数，不受 4000 段截断影响；shownChars 才是已显示部分的字数
 *  3. limit 能通过 PREVIEW_LIMIT 调（这里设 3 段，专门造截断场景）
 *
 * 跑法：node tools/test-preview-chars.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { extractParagraphs } = require('../lib/docx');

const ROOT = path.join(__dirname, '..');
const PROBE_DATA = path.join(ROOT, 'data-charsprobe');
const PORT = Number(process.env.PROBE_PORT || 5185);
const BASE = `http://127.0.0.1:${PORT}`;
const SAMPLE = path.join(ROOT, 'data', 'samples', '样章-都市甜宠.docx');
const LIMIT = 3;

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
}

function startProbe() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: PROBE_DATA,
      SEED: '0',
      PREVIEW_LIMIT: String(LIMIT),
    },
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

/* ---------------- 主流程 ---------------- */

/** 独立算一遍预期值（不经过服务端，直接解析 docx） */
function expectedFromSample() {
  const { paragraphs } = extractParagraphs(fs.readFileSync(SAMPLE));
  const charsOf = (arr) => arr.join('').replace(/\s/g, '').length;
  return {
    paragraphs,
    total: paragraphs.length,
    chars: charsOf(paragraphs),
    shownChars: charsOf(paragraphs.slice(0, LIMIT)),
  };
}

let probe = null;

(async () => {
  prepareData();
  probe = startProbe();
  if (!(await waitReady())) throw new Error('探针服务没起来');
  console.log(`探针服务：${BASE}（数据副本 data-charsprobe，PREVIEW_LIMIT=${LIMIT}）\n`);

  const exp = expectedFromSample();

  // 登录
  const lr = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  const ck = (lr.headers.getSetCookie ? lr.headers.getSetCookie() : [lr.headers.get('set-cookie')])
    .filter(Boolean)
    .map((c) => c.split(';')[0])
    .join('; ');
  check('管理员登录', lr.status === 200, String(lr.status));

  const list = await (await fetch(`${BASE}/api/scripts?pageSize=50`, { headers: { Cookie: ck } })).json();
  const target = (list.items || []).find((s) => s.hasOriginal);
  check('找到有原稿的剧本', !!target, `${(list.items || []).length} 条里没有带原稿的`);

  const res = await fetch(`${BASE}/api/scripts/${target.id}/preview`, { headers: { Cookie: ck } });
  const p = await res.json();
  check('浏览接口 200', res.status === 200, `${res.status} ${p.error || ''}`);

  console.log('\n【1】字数口径');
  check('chars = 不计空白的字符数', p.chars === exp.chars, `${p.chars} vs 预期 ${exp.chars}`);
  const joined = exp.paragraphs.join('');
  check('样章本身含空白（口径有意义）', /\s/.test(joined), '');
  // 样章第 2 段含全角空格（U+3000），确认它没被算进字数
  const seg2 = exp.paragraphs[1] || '';
  check('样章第 2 段确实带全角空格', seg2.includes('\u3000'), JSON.stringify(seg2.slice(0, 30)));
  const ideographicCount = (joined.match(/\u3000/g) || []).length;
  const charsKeepIdeographic = joined.replace(/[^\S\u3000]/g, '').length;
  check(
    '全角空格没被算进字数（差值 = 全角空格个数）',
    charsKeepIdeographic - p.chars === ideographicCount,
    `含全角空格 ${charsKeepIdeographic} - 实际 ${p.chars} = ${charsKeepIdeographic - p.chars}，全角空格 ${ideographicCount} 个`,
  );
  const hanCount = (joined.match(/[\u4e00-\u9fa5]/g) || []).length;
  check('标点与数字也算字（chars 大于纯汉字数）', p.chars > hanCount, `${p.chars} vs 汉字 ${hanCount}`);

  console.log('\n【2】截断与全文口径');
  check(`limit = ${LIMIT}（PREVIEW_LIMIT 生效）`, p.limit === LIMIT, String(p.limit));
  check('truncated = true', p.truncated === true, String(p.truncated));
  check(`只返回 ${LIMIT} 段`, (p.paragraphs || []).length === LIMIT, String((p.paragraphs || []).length));
  check('total 仍是全文段数', p.total === exp.total, `${p.total} vs ${exp.total}`);
  check('chars 是全文口径，没被截断', p.chars === exp.chars, `${p.chars} vs ${exp.chars}`);
  check('shownChars 是已显示部分的字数', p.shownChars === exp.shownChars, `${p.shownChars} vs ${exp.shownChars}`);
  check('chars 明显大于 shownChars', p.chars > p.shownChars, `${p.chars} > ${p.shownChars}`);

  console.log('\n【3】稿件浏览也带字数');
  const sub = await (await fetch(`${BASE}/api/submissions?stage=&downloaded=`, { headers: { Cookie: ck } })).json();
  const row = (sub.items || [])[0];
  if (row) {
    const r2 = await fetch(`${BASE}/api/submissions/${row.claimId}/preview`, { headers: { Cookie: ck } });
    const p2 = await r2.json();
    check('稿件浏览接口 200', r2.status === 200, `${r2.status} ${p2.error || ''}`);
    check('稿件预览带 chars', typeof p2.chars === 'number' && p2.chars > 0, String(p2.chars));
    check('稿件预览带 shownChars', typeof p2.shownChars === 'number', String(p2.shownChars));
    check('稿件预览带 limit', p2.limit === LIMIT, String(p2.limit));
  } else {
    check('交稿记录里有可浏览的稿件（跳过该组）', true, '无数据');
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  probe.kill();
  await new Promise((r) => setTimeout(r, 400));
  try {
    fs.renameSync(PROBE_DATA, path.join(os.tmpdir(), `charsprobe-${Date.now()}`));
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
  process.exit(1);
});
