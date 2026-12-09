'use strict';

/**
 * 行业榜单（红果热播榜）测试
 *
 *   1. 解析官网榜单页（DOM 结构、字段映射、热度换算、榜单名/更新说明）
 *   2. 四个子榜的路由与 URL 构造
 *   3. 热度换算、封面图白名单
 *   4. 失败文案（404 / 403 / 5xx / 人机验证 / 结构变了）
 *   5. 接口：鉴权、平台清单、子榜切换、封面代理、刷新节流、ageText
 *   6. 落盘缓存 data/rankings.json
 *   7. 真实抓取（有外网才跑，抓不到记为跳过，不算失败）
 *
 * 需要 5178 服务在跑。跑法：node tools/test-ranking.js
 */

const fs = require('fs');
const path = require('path');
const hg = require('../lib/hongguo');

const BASE = process.env.BASE || 'http://127.0.0.1:5178';
const ROOT = path.join(__dirname, '..');

let pass = 0;
let fail = 0;
let skip = 0;
function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}
function skipped(name, why) {
  skip += 1;
  console.log(`  ○ ${name}（跳过：${why}）`);
}

/* ------------------------- 造一份最小的榜单页样本 ------------------------- */

/** 一条榜单卡：class 前缀照抄官网真实页面，只去掉 svg 的路径数据 */
function itemHtml(o) {
  const id = o.seriesId;
  return `<li class="pc-list-item-g83wY6"><article class="pc-item-jlQoVk " aria-labelledby="rank-title-${id}"><a class="pc-cover-link-Qbvkrw" aria-label="查看${o.title}" href="/detail?series_id=${id}"><picture style="display:contents"><source srcSet="https://p6-novel.byteimg.com/novel-pic/${id}~tplv-shrink:640:0.webp" type="image/webp"/><img class="pc-cover-VgjqQf" src="https://p6-novel.byteimg.com/novel-pic/${id}~tplv-shrink:640:0.image" alt="${o.title}封面" width="160" height="224"/></picture><span class="pc-badge-guiMWE"><svg class="pc-badge-background-DuT8VG"></svg><span class="pc-badge-number-LCKjbJ">${o.rank}</span></span></a><div class="pc-content-_hELEg"><div class="pc-heading-iLIXC9"><a href="/detail?series_id=${id}"><h2 id="rank-title-${id}" class="pc-title-LHxn_J">${o.title}</h2></a><p class="pc-metrics-tBwLTq"><span><svg class="pc-heat-icon-bpJYzZ"><use href="#rank-hongguo-heat"></use></svg>${o.heat}</span></p></div><ul class="pc-engagement-_1DgDL" aria-label="作品互动数据">${
    o.score ? `<li class="pc-score-tag-bG08FR"><svg class="pc-score-icon-h6iNWV"></svg>评分${o.score}</li>` : ''
  }<li>${o.collect}</li><li>${o.like}</li></ul><p class="pc-categories-ApVUzG">${o.genres
    .map((g) => `<span>${g}</span><svg class="pc-category-divider-zW7WOD"><use href="#x"></use></svg>`)
    .join('')}</p><p class="pc-description-feL298">${o.desc}</p><div class="pc-episodes-MJlIL5" aria-label="${o.title}选集"><a class="pc-play-button-qtvNsk" href="/player/${id}">播放正片</a><div class="pc-episode-list-container-lw6CEM"><div class="pc-episode-list-Duubqn"><a class="pc-episode-n9V57o" href="/player/${id}" aria-label="播放第1集">1</a><a class="pc-episode-n9V57o" href="/player/${id}/2" aria-label="播放第2集">2</a></div></div></div></div></article></li>`;
}

function buildRankHtml(items = null) {
  const rows = items || [
    {
      rank: 1,
      seriesId: '7702763145030290457',
      title: '万妖图录传第十四季',
      heat: '10256万热度',
      score: '9.5',
      collect: '168.9万收藏',
      like: '427.3万点赞',
      genres: ['玄幻', '穿越', '战斗'],
      desc: '以妖魔之血为墨，以百妖谱为卷，可摹画其形，夺其神通。',
    },
    {
      rank: 2,
      seriesId: '7701328280862854168',
      title: '装穷提亲，娶到全家嫌弃的她',
      heat: '9625万热度',
      score: '8.0',
      collect: '151.9万收藏',
      like: '422.5万点赞',
      // 源站 AI 剧榜第三个标签偶尔渲染成纯数字，解析时应该被丢掉
      genres: ['恋爱', '乡村', '205'],
      desc: '顾承川装穷提亲，本想退掉爷爷定下的婚约。',
    },
    {
      rank: 3,
      seriesId: '7704261228037671998',
      title: '和离后我带女儿横扫魔域第二季',
      heat: '8234万热度',
      score: '', // 有些条目没有评分
      collect: '98.1万收藏',
      like: '306.4万点赞',
      genres: ['玄幻', '系统', '逆袭'],
      desc: '陆清安走出旧日情缘，凭借神秘系统与非凡悟性。',
    },
  ];

  return `<!doctype html><html lang="zh-CN"><body><main><h1>红果热播榜</h1><p>11月10日已更新 · 基于红果内观看/互动等综合热度排序</p><ol class="pc-list-sXM2Rt" aria-label="红果热播榜">${rows
    .map(itemHtml)
    .join('')}</ol></main></body></html>`;
}

/* ------------------------------ 解析测试 ------------------------------- */

function testParser() {
  console.log('\n【1】解析官网榜单页（DOM）');
  const parsed = hg.parseRankHtml(buildRankHtml(), 'hot');
  check('解析出榜单', !!parsed && parsed.items.length === 3, parsed ? String(parsed.items.length) : 'null');
  if (!parsed) return;

  check('榜单名取 aria-label「红果热播榜」', parsed.listName === '红果热播榜', parsed.listName);
  check(
    '更新说明取「11月10日已更新…」',
    parsed.updatedNote === '11月10日已更新 · 基于红果内观看/互动等综合热度排序',
    parsed.updatedNote,
  );

  const a = parsed.items[0];
  check('排名取奖牌徽章里的数字', a.rank === 1, String(a.rank));
  check('剧名', a.title === '万妖图录传第十四季', a.title);
  check('seriesId 从 detail 链接里取', a.seriesId === '7702763145030290457', a.seriesId);
  check('封面取 img 的 src（原图，不是 webp）', /novel-pic\/7702763145030290457~tplv-shrink:640:0\.image$/.test(a.cover), a.cover);
  check('热度文案', a.heatText === '10256万热度', a.heatText);
  check('热度换算成数值（万 → ×1e4）', a.heat === 102560000, String(a.heat));
  check('评分', a.score === '9.5', a.score);
  check('收藏', a.collect === '168.9万收藏', a.collect);
  check('点赞', a.like === '427.3万点赞', a.like);
  check('题材三项', a.genres.join('/') === '玄幻/穿越/战斗', a.genres.join('/'));
  check('简介', /以妖魔之血为墨/.test(a.desc), a.desc.slice(0, 20));
  check('详情页地址', a.detailUrl === 'https://hongguoduanju.com/detail?series_id=7702763145030290457', a.detailUrl);
  check('集数：少于折叠上限时取实际数量', a.episodeCnt === 2, String(a.episodeCnt));
  check('互动数据保留原文（infos）', a.infos.length === 3 && a.infos[0] === '评分9.5', JSON.stringify(a.infos));

  const b = parsed.items[1];
  check('题材里的纯数字标签被过滤', b.genres.join('/') === '恋爱/乡村', b.genres.join('/'));

  const c = parsed.items[2];
  check('没有评分的条目 score 为空', c.score === '', JSON.stringify(c.score));
  check('没有评分的条目仍保留收藏/点赞', c.collect === '98.1万收藏' && c.like === '306.4万点赞', `${c.collect}|${c.like}`);

  check('空 HTML 返回 null', hg.parseRankHtml('', 'hot') === null);
  check('非字符串返回 null', hg.parseRankHtml(null, 'hot') === null);
  check(
    '页面改版（没有 pc-list-item）返回 null 而不是空数组',
    hg.parseRankHtml('<html><body><div class="rank-item">旧结构</div></body></html>', 'hot') === null,
  );
  check('只有榜单壳、没有条目时返回 null', hg.parseRankHtml('<ol class="pc-list-x" aria-label="红果热播榜"></ol>', 'hot') === null);
}

function testLists() {
  console.log('\n【2】四个子榜的路由');
  check('共 4 个子榜', hg.LISTS.length === 4, String(hg.LISTS.length));
  check('默认榜是热播榜', hg.DEFAULT_LIST === 'hot', hg.DEFAULT_LIST);
  check('热播榜地址', hg.listUrl('hot') === 'https://hongguoduanju.com/rank/hot-drama', hg.listUrl('hot'));
  check('真人剧地址', hg.listUrl('real') === 'https://hongguoduanju.com/rank/hot-real-drama', hg.listUrl('real'));
  check('AI 剧地址', hg.listUrl('ai') === 'https://hongguoduanju.com/rank/hot-ai-drama', hg.listUrl('ai'));
  check('漫剧地址', hg.listUrl('comic') === 'https://hongguoduanju.com/rank/hot-comic-drama', hg.listUrl('comic'));
  check('第 2 页带 page 参数', hg.listUrl('hot', 2) === 'https://hongguoduanju.com/rank/hot-drama?page=2', hg.listUrl('hot', 2));
  check('未知子榜回退到热播榜', hg.getList('bogus').key === 'hot', hg.getList('bogus').key);
  check('isKnownList 认得出 real', hg.isKnownList('real') === true);
  check('isKnownList 拒绝 bogus', hg.isKnownList('bogus') === false);
  check('sourceInfo 不含任何 token', JSON.stringify(hg.sourceInfo()).indexOf('token') < 0);
}

function testHelpers() {
  console.log('\n【3】热度换算与封面白名单');
  check('12068万 → 120680000', hg.parseHeat('12068万热度') === 120680000);
  check('1.2亿 → 120000000', hg.parseHeat('1.2亿热度') === 120000000);
  check('纯数字', hg.parseHeat('3456') === 3456);
  check('空值 → 0', hg.parseHeat('') === 0);
  check('平台推荐 → 0', hg.parseHeat('平台推荐') === 0);

  check('允许 byteimg 图床', hg.isAllowedImage('https://p6-novel.byteimg.com/a.jpg') === true);
  check('允许 fqnovelstatic', hg.isAllowedImage('https://lf-fe.fqnovelstatic.com/a.jpg') === true);
  check('拒绝外部域名', hg.isAllowedImage('https://evil.example.com/a.jpg') === false);
  check('拒绝 file 协议', hg.isAllowedImage('file:///etc/passwd') === false);
  check('拒绝非法 URL', hg.isAllowedImage('不是链接') === false);

  console.log('\n【4】失败文案');
  check('404 提示地址变了', /404/.test(hg.describeHttpError(404, '')), hg.describeHttpError(404, ''));
  check('403 提示拒绝访问', /403/.test(hg.describeHttpError(403, '')), hg.describeHttpError(403, ''));
  check('5xx 提示源站故障', /源站故障/.test(hg.describeHttpError(502, '')), hg.describeHttpError(502, ''));
  check(
    '人机验证提示稍后再试',
    /人机验证/.test(hg.describeHttpError(200, '<div>访问过于频繁，请完成验证码</div>')),
    hg.describeHttpError(200, '访问过于频繁'),
  );
  const dnsErr = Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND', message: 'getaddrinfo' } });
  check('域名解析失败有专门文案', /域名解析不了/.test(hg.describeFetchError(dnsErr, 15000)), hg.describeFetchError(dnsErr, 15000));
  const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
  check('超时有专门文案', /超时/.test(hg.describeFetchError(abortErr, 15000)), hg.describeFetchError(abortErr, 15000));
}

/* ------------------------------ 接口测试 ------------------------------- */

async function login(username = 'admin', password = 'admin123') {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`登录失败 ${res.status}`);
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')])
    .filter(Boolean)
    .map((c) => String(c).split(';')[0])
    .join('; ');
  return cookie;
}

async function testApi() {
  console.log('\n【5】接口');

  const anon = await fetch(`${BASE}/api/rankings/hongguo`);
  check('未登录访问榜单返回 401', anon.status === 401, String(anon.status));

  const cookie = await login();
  const get = (p) => fetch(`${BASE}${p}`, { headers: { Cookie: cookie } });

  const list = await (await get('/api/rankings')).json();
  check('/api/rankings 返回 enabled=true', list.enabled === true);
  check('返回 3 个平台', (list.platforms || []).length === 3, String((list.platforms || []).length));
  const keys = (list.platforms || []).map((p) => `${p.key}:${p.status}`).join(',');
  check('红果/抖音 live，微信 coming', keys === 'hongguo:live,douyin:live,weixin:coming', keys);

  const hgRow = (list.platforms || []).find((p) => p.key === 'hongguo') || {};
  check('红果带 4 个子榜清单', (hgRow.lists || []).length === 4, String((hgRow.lists || []).length));
  check(
    '子榜清单带 key/name',
    (hgRow.lists || []).every((l) => l.key && l.name),
    JSON.stringify((hgRow.lists || []).map((l) => l.key)),
  );
  const hasData = (hgRow.items || []).length > 0;
  if (hasData) {
    check('红果榜单有数据', true);
    check('红果榜单名是「红果热播榜」', hgRow.listName === '红果热播榜', hgRow.listName);
    check('默认子榜是 hot', hgRow.listKey === 'hot', String(hgRow.listKey));
  } else {
    skipped('红果榜单有数据', hgRow.error || '服务端还没抓到');
  }

  const one = await (await get('/api/rankings/hongguo')).json();
  check('/api/rankings/hongguo 返回 listKey=hot', one.listKey === 'hot', String(one.listKey));
  check('返回 fetchedAt', !!one.fetchedAt, String(one.fetchedAt));
  check('返回 ageText（多久之前抓的）', typeof one.ageText === 'string' && one.ageText.length > 0, one.ageText);

  const it = (one.items || [])[0];
  if (it) {
    check(
      '条目字段齐全（排名/剧名/封面/热度/简介）',
      it.rank === 1 && !!it.title && !!it.cover && !!it.heatText && !!it.desc,
      JSON.stringify({ r: it.rank, t: it.title, c: String(it.cover).slice(0, 30), h: it.heatText }),
    );
    check('封面地址改写成本地代理', String(it.cover).startsWith('/api/rankings/hongguo/cover'), String(it.cover).slice(0, 40));
    check('条目带详情页地址', /hongguoduanju\.com\/detail/.test(it.detailUrl || ''), it.detailUrl);
    check('榜单条数 ≥ 10', (one.items || []).length >= 10, String((one.items || []).length));
  } else {
    skipped('条目字段完整性', '没有条目');
  }

  const unknown = await get('/api/rankings/nope');
  check('未知平台返回 404', unknown.status === 404, String(unknown.status));

  const coming = await get('/api/rankings/weixin');
  check('未接入平台返回 409', coming.status === 409, String(coming.status));

  const badCover = await get('/api/rankings/hongguo/cover?u=https%3A%2F%2Fevil.example.com%2Fx.jpg');
  check('封面代理拒绝非白名单域名（400）', badCover.status === 400, String(badCover.status));

  // 切子榜：AI 剧
  const ai = await (await get('/api/rankings/hongguo?list=ai')).json();
  check('?list=ai 返回 listKey=ai', ai.listKey === 'ai', String(ai.listKey));
  check('?list=ai 的榜单名对得上', !ai.items.length || /AI剧/.test(ai.listName), ai.listName);

  // 未知子榜按默认榜处理，不报错
  const bogus = await (await get('/api/rankings/hongguo?list=bogus')).json();
  check('?list=bogus 回退到热播榜（不报 500）', bogus.listKey === 'hot', String(bogus.listKey));

  // 连点两次刷新：第二次应被 60 秒节流
  const r1 = await (await get('/api/rankings/hongguo?refresh=1')).json();
  const r2 = await (await get('/api/rankings/hongguo?refresh=1')).json();
  check('手动刷新能返回数据（或明确错误）', Array.isArray(r1.items) && (r1.items.length > 0 || !!r1.error));
  check('60 秒内重复刷新被节流', r2.throttled === true, String(r2.throttled));

  console.log('\n【6】落盘缓存');
  const cacheFile = path.join(ROOT, 'data', 'rankings.json');
  check('生成 data/rankings.json', fs.existsSync(cacheFile));
  if (fs.existsSync(cacheFile)) {
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    check('缓存里有 hongguo', !!raw.hongguo && Array.isArray(raw.hongguo.data.items));
    if (raw.hongguo && raw.hongguo.data.items.length) {
      check('缓存条目数与接口一致', raw.hongguo.data.items.length === (one.items || []).length, `${raw.hongguo.data.items.length} vs ${(one.items || []).length}`);
      check(
        '缓存里存的是原图地址（不是代理地址）',
        String(raw.hongguo.data.items[0].cover).startsWith('http'),
        String(raw.hongguo.data.items[0].cover).slice(0, 40),
      );
    } else {
      skipped('缓存条目数', '缓存里还没有条目');
    }
  }
}

/* ------------------------------ 真实抓取 ------------------------------- */

async function testLive() {
  console.log('\n【7】真实抓取（hongguoduanju.com）');
  for (const l of hg.LISTS) {
    const r = await hg.fetchRanking({ list: l.key, timeout: 20000 });
    if (!r.ok) {
      skipped(`${l.name} 抓取`, r.error || '未知错误');
      continue;
    }
    check(`${l.name}：抓到 ${r.data.items.length} 条`, r.data.items.length > 0, String(r.data.items.length));
    check(`${l.name}：榜单名对得上`, !!r.data.listName, r.data.listName);
    check(`${l.name}：带更新说明`, !!r.data.updatedNote, r.data.updatedNote);
    check(
      `${l.name}：第一名有热度数值`,
      r.data.items[0].heat > 0,
      `${r.data.items[0].title} / ${r.data.items[0].heatText}`,
    );
  }
}

(async () => {
  testParser();
  testLists();
  testHelpers();
  await testApi();
  await testLive();
  console.log(`\n${pass} 项通过 / ${fail} 项失败${skip ? ` / ${skip} 项跳过` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
