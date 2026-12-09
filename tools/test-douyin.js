'use strict';

/**
 * 抖音短剧榜（新剧榜）测试
 *
 *   1. 字段映射：接口 series_info → 前端榜单条目
 *   2. 格式化：热度（8114806 → 811.5万热度）、播放量（6.2亿）、更新时间文案
 *   3. 失败文案 + 封面图白名单
 *   4. 接口：鉴权、平台清单、20 条、字段完整性、封面代理、刷新节流
 *   5. 真实抓取（有外网才跑，抓不到记为跳过，不算失败）
 *
 * 需要 5178 服务在跑。跑法：node tools/test-douyin.js
 */

const path = require('path');
const dy = require('../lib/douyin');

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

/* --------------------------- 造一条接口返回的样本 --------------------------- */

function sample(over = {}) {
  return Object.assign(
    {
      series_id: '7703828515069626394',
      series_name: '温柔以待，终有回甘',
      cover_url: {
        url_list: [
          'https://p26-sign.douyinpic.com/obj/tos-cn-i-dy/63264312790795d05be78f3f6237f7dd?x-expires=1794448800',
        ],
      },
      status: { status: 2, status_desc: '84集全' },
      stats: { play_vv: 624344781, collect_vv: 789025, total_episode: 84, updated_to_episode: 84 },
      desc: '中秋夜，林哲与前妻的儿子林屿浑身湿透找上门，怯生生问能不能借住两天。',
      author: { nickname: '月光剧场' },
      hot_value: 8114806,
      series_content_types_new: [{ name: '家长里短' }, { name: '都市日常' }],
      actors: [{ name: '刘方为' }, { name: '苏嘉欣' }],
      billboard_info: { labels: [{ text: '播放破1亿' }] },
      share_info: { share_url: 'https://www.iesdouyin.com/share/playlet/detail/7703828515069626394/' },
    },
    over,
  );
}

function testMapping() {
  console.log('\n【1】字段映射');
  const it = dy.mapItem(sample(), 0);

  check('排名从 1 开始', it.rank === 1, String(it.rank));
  check('剧名', it.title === '温柔以待，终有回甘', it.title);
  check('seriesId', it.seriesId === '7703828515069626394', it.seriesId);
  check('封面取 url_list[0]', /douyinpic\.com/.test(it.cover), it.cover.slice(0, 40));
  check('热度文案「811.5万热度」', it.heatText === '811.5万热度', it.heatText);
  check('热度数值', it.heat === 8114806, String(it.heat));
  check('副标题「出品方 · 84集全」', it.subTitle === '月光剧场 · 84集全', it.subTitle);
  check('面板副信息「播放6.2亿 / 收藏78.9万」', it.infos.join('|') === '播放6.2亿|收藏78.9万', it.infos.join('|'));
  check('集数', it.episodeCnt === 84, String(it.episodeCnt));
  check('播放量', it.playCnt === 624344781, String(it.playCnt));
  check('出品方', it.copyright === '月光剧场', it.copyright);
  check('题材两项', it.genres.join('/') === '家长里短/都市日常', it.genres.join('/'));
  check('主演', it.actors.join('/') === '刘方为/苏嘉欣', it.actors.join('/'));
  check('榜单角标「播放破1亿」', it.tag === '播放破1亿', it.tag);
  check('简介', /中秋夜/.test(it.desc), it.desc.slice(0, 16));
  check('详情页地址', /iesdouyin\.com\/share\/playlet\/detail\/7703828515069626394/.test(it.detailUrl), it.detailUrl);
  check('没有评分（接口不提供）', it.score === '', JSON.stringify(it.score));
  check('收藏文案', it.collect === '78.9万收藏', it.collect);

  // 缺字段的容错
  const bare = dy.mapItem({ series_id: '1', series_name: '只有名字' }, 4);
  check('只有剧名也能出条目', bare && bare.title === '只有名字' && bare.rank === 5, JSON.stringify(bare && bare.rank));
  check('缺封面时为空字符串', bare.cover === '', JSON.stringify(bare.cover));
  check('缺数据时不报错（热度 0 / 文案空）', bare.heat === 0 && bare.heatText === '', `${bare.heat}/${bare.heatText}`);
  check('没有剧名返回 null', dy.mapItem({ series_id: '1' }, 0) === null);
  check('空对象返回 null', dy.mapItem({}, 0) === null);
}

function testFormat() {
  console.log('\n【2】格式化');
  check('8114806 → 811.5万热度', dy.heatText(8114806) === '811.5万热度', dy.heatText(8114806));
  check('120000000 → 1.2亿热度', dy.heatText(120000000) === '1.2亿热度', dy.heatText(120000000));
  check('200000000 → 2亿热度（去掉 .0）', dy.heatText(200000000) === '2亿热度', dy.heatText(200000000));
  check('8000 → 8000热度', dy.heatText(8000) === '8000热度', dy.heatText(8000));
  check('0 → 空字符串', dy.heatText(0) === '', JSON.stringify(dy.heatText(0)));
  check('624344781 → 6.2亿', dy.shortCount(624344781) === '6.2亿', dy.shortCount(624344781));
  check('789025 → 78.9万', dy.shortCount(789025) === '78.9万', dy.shortCount(789025));
  check('1234 → 1234', dy.shortCount(1234) === '1234', dy.shortCount(1234));
  check('更新时间文案带「X月X日 HH:MM 更新」', /^\d+月\d+日 \d{2}:\d{2} 更新/.test(dy.updateNote(1794277828)), dy.updateNote(1794277828));
  check('更新时间缺失时为空', dy.updateNote(0) === '', JSON.stringify(dy.updateNote(0)));
}

function testHelpers() {
  console.log('\n【3】失败文案与图床白名单');
  check('只接了 1 个榜（新剧榜）', dy.LISTS.length === 1 && dy.LISTS[0].key === '3', JSON.stringify(dy.LISTS));
  check('默认榜是新剧榜', dy.DEFAULT_LIST === '3', dy.DEFAULT_LIST);
  check('未知子榜回退到新剧榜', dy.getList('999').key === '3', dy.getList('999').key);
  check('isKnownList 认得出 3', dy.isKnownList('3') === true);
  check('isKnownList 拒绝 1（热播榜未接入）', dy.isKnownList('1') === false);

  check('404 提示接口地址变了', /404/.test(dy.describeHttpError(404, '')), dy.describeHttpError(404, ''));
  check('429 提示被限流', /限流/.test(dy.describeHttpError(429, '')), dy.describeHttpError(429, ''));
  check('5xx 提示抖音服务故障', /抖音服务故障/.test(dy.describeHttpError(502, '')), dy.describeHttpError(502, ''));
  const dnsErr = Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND', message: 'getaddrinfo' } });
  check('域名解析失败有专门文案', /域名解析不了/.test(dy.describeFetchError(dnsErr, 15000)), dy.describeFetchError(dnsErr, 15000));
  const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
  check('超时有专门文案', /超时/.test(dy.describeFetchError(abortErr, 15000)), dy.describeFetchError(abortErr, 15000));

  check('允许 douyinpic 图床', dy.isAllowedImage('https://p26-sign.douyinpic.com/obj/x.jpg') === true);
  check('允许 iesdouyin 域名', dy.isAllowedImage('https://www.iesdouyin.com/a.jpg') === true);
  check('拒绝外部域名', dy.isAllowedImage('https://evil.example.com/a.jpg') === false);
  check('拒绝 file 协议', dy.isAllowedImage('file:///etc/passwd') === false);
  check('拒绝非法 URL', dy.isAllowedImage('不是链接') === false);
  check('不接受红果图床（白名单按平台隔离）', dy.isAllowedImage('https://p6-novel.byteimg.com/a.jpg') === false);
}

/* ------------------------------ 接口测试 ------------------------------- */

async function login(username = 'admin', password = 'admin123') {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`登录失败 ${res.status}`);
  return (res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')])
    .filter(Boolean)
    .map((c) => String(c).split(';')[0])
    .join('; ');
}

async function testApi() {
  console.log('\n【4】接口');

  const anon = await fetch(`${BASE}/api/rankings/douyin`);
  check('未登录访问抖音榜单返回 401', anon.status === 401, String(anon.status));

  const cookie = await login();
  const get = (p) => fetch(`${BASE}${p}`, { headers: { Cookie: cookie } });

  const list = await (await get('/api/rankings')).json();
  const dyRow = (list.platforms || []).find((p) => p.key === 'douyin') || {};
  check('平台清单里抖音是 live', dyRow.status === 'live', String(dyRow.status));
  check('抖音只暴露 1 个子榜', (dyRow.lists || []).length === 1, String((dyRow.lists || []).length));
  check('抖音子榜名是「新剧榜」', (dyRow.lists || [])[0] && dyRow.lists[0].name === '新剧榜', JSON.stringify(dyRow.lists));

  const one = await (await get('/api/rankings/douyin')).json();
  check('返回 listKey=3', one.listKey === '3', String(one.listKey));
  check('返回 listName 含「新剧榜」', /新剧榜/.test(one.listName || ''), one.listName);
  check('返回 fetchedAt', !!one.fetchedAt, String(one.fetchedAt));
  check('返回 ageText', typeof one.ageText === 'string' && one.ageText.length > 0, one.ageText);

  const items = one.items || [];
  if (items.length) {
    check('渲染 20 条', items.length === 20, String(items.length));
    const it = items[0];
    check(
      '条目字段齐全（排名/剧名/封面/热度/简介）',
      it.rank === 1 && !!it.title && !!it.cover && !!it.heatText && !!it.desc,
      JSON.stringify({ r: it.rank, t: it.title, h: it.heatText }),
    );
    check('封面改写成本地代理', String(it.cover).startsWith('/api/rankings/douyin/cover'), String(it.cover).slice(0, 40));
    check('条目带详情页地址', /iesdouyin\.com/.test(it.detailUrl || ''), it.detailUrl);
    check('条目带播放量', it.playCnt > 0, String(it.playCnt));
    check('条目带出品方', !!it.copyright, it.copyright);

    const cover = await get(it.cover);
    check('封面代理能取到图（200 + image/*）', cover.status === 200 && /^image\//.test(cover.headers.get('content-type') || ''), `${cover.status} ${cover.headers.get('content-type')}`);
  } else {
    skipped('条目字段完整性', one.error || '服务端还没抓到');
  }

  const badCover = await get('/api/rankings/douyin/cover?u=https%3A%2F%2Fevil.example.com%2Fx.jpg');
  check('封面代理拒绝非白名单域名（400）', badCover.status === 400, String(badCover.status));

  const cross = await get(
    '/api/rankings/hongguo/cover?u=' + encodeURIComponent('https://p26-sign.douyinpic.com/obj/x.jpg'),
  );
  check('红果通道不能取抖音图（白名单按平台隔离）', cross.status === 400, String(cross.status));

  const bogus = await (await get('/api/rankings/douyin?list=999')).json();
  check('未知子榜回退到新剧榜（不报 500）', bogus.listKey === '3', String(bogus.listKey));

  const r1 = await (await get('/api/rankings/douyin?refresh=1')).json();
  const r2 = await (await get('/api/rankings/douyin?refresh=1')).json();
  check('手动刷新能返回数据（或明确错误）', Array.isArray(r1.items) && (r1.items.length > 0 || !!r1.error));
  check('60 秒内重复刷新被节流', r2.throttled === true, String(r2.throttled));
}

async function testLive() {
  console.log('\n【5】真实抓取（api.amemv.com）');
  const r = await dy.fetchRanking({ limit: 20, timeout: 20000 });
  if (!r.ok) {
    skipped('抓取新剧榜', r.error || '未知错误');
    return;
  }
  check(`抓到 ${r.data.items.length} 条`, r.data.items.length === 20, String(r.data.items.length));
  check('榜单名含「新剧榜」', /新剧榜/.test(r.data.listName), r.data.listName);
  check('带更新时间说明', !!r.data.updatedNote, r.data.updatedNote);
  check('第一名有热度数值', r.data.items[0].heat > 0, `${r.data.items[0].title} / ${r.data.items[0].heatText}`);
  check('第一名有播放量', r.data.items[0].playCnt > 0, String(r.data.items[0].playCnt));
  check(
    '排名连续不重复',
    r.data.items.every((x, i) => x.rank === i + 1),
    r.data.items.map((x) => x.rank).join(','),
  );
}

(async () => {
  testMapping();
  testFormat();
  testHelpers();
  await testApi();
  await testLive();
  console.log(`\n${pass} 项通过 / ${fail} 项失败${skip ? ` / ${skip} 项跳过` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
