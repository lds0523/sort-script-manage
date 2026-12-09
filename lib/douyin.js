'use strict';

/**
 * 抖音短剧榜抓取
 * ---------------------------------------------------------------------------
 * 数据源：抖音 App 内「短剧榜」页所用的公开接口（无需登录 / 签名 / Cookie）
 *   https://api.amemv.com/aweme/v1/series/billboard/
 *     ?billboard_type=<主榜>&sub_billboard_type=1&use_new_billboard=1&count=20&offset=0
 *
 * 这个接口就是短链（v.douyin.com/xxx → snssdk1128://lynxview/...）渲染时用的那个：
 * 短链本身跳到 App 内 Lynx 容器，网页抓不到内容，但接口可以直接请求。
 *
 * 几个实测结论（2026-11-10）：
 *   1. 只带移动端 UA 就能拿到 JSON，不需要 a_bogus / X-Bogus 之类签名；
 *   2. 服务端**每页固定返回 15 条**，跟 count 传多少无关，翻页要按实际条数递进；
 *   3. 每个主榜总共 100 条（我们只取前 20 条）；
 *   4. sub_billboard_type=1 就是各主榜的「总榜」，各主榜数据互不相同。
 *
 * 主榜（billboard_type）：1 热播榜 / 2 漫剧榜 / 3 新剧榜 / 4 互动榜 / 8 必看榜；
 * 另有 100+ 个题材子榜（都市逆袭、神医传奇…）。
 * **当前只接新剧榜（3）**，其余需要时往 LISTS 加一行即可。
 *
 * 注意：封面 URL 带签名（x-expires），大约 2 天后失效。缓存 30 分钟一刷没问题，
 * 但如果长时间抓取失败、旧数据挂了超过 2 天，封面会裂（前端有「剧名首字」占位兜底）。
 */

const API = 'https://api.amemv.com/aweme/v1/series/billboard/';

// 移动端 UA：桌面 UA 也能拿到数据，但移动端更贴近 App 真实请求
const UA =
  'Mozilla/5.0 (Linux; Android 12; Pixel 5 Build/SQ3A.220705.004) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

/**
 * 只做「新剧榜」（billboard_type=3）—— 就是用户那条短链打开看到的那一榜。
 *
 * 接口其实还有 热播榜(1) / 漫剧榜(2) / 互动榜(4) / 必看榜(8)，每个都有 100 条。
 * 需要时往 LISTS 里加一行即可，前端下拉会自动出现（只有一项时前端不显示下拉）。
 */
const LISTS = [{ key: '3', name: '新剧榜', type: 3 }];

const DEFAULT_LIST = '3';
const PAGE_SIZE = 15; // 服务端固定每页 15 条，count 传多大都一样
const DEFAULT_LIMIT = 20; // 面板只展示 20 条（两次请求就够，不用翻到 100 条）
const MAX_PAGES = 3; // 安全阀：最多翻 3 页，防止接口异常时死循环

const SOURCE = {
  api: API,
  lists: LISTS,
  ua: UA,
  // 封面图允许代理的域名后缀（防 SSRF）。
  // 只列抖音自己的图床：白名单是按平台校验的，别把红果的 byteimg 混进来。
  imageHosts: ['douyinpic.com', 'iesdouyin.com', 'douyin.com'],
};

function getList(key) {
  const k = String(key == null ? '' : key);
  return LISTS.find((l) => l.key === k) || LISTS.find((l) => l.key === DEFAULT_LIST);
}

function isKnownList(key) {
  const k = String(key == null ? '' : key);
  return LISTS.some((l) => l.key === k);
}

function sourceInfo() {
  return { api: API, lists: LISTS.map((l) => ({ key: l.key, name: l.name })) };
}

/* ------------------------------ 格式化 ------------------------------- */

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 8114806 → 「811.5万热度」 */
function heatText(n) {
  const v = num(n);
  if (v >= 1e8) return `${trimZero(v / 1e8)}亿热度`;
  if (v >= 1e4) return `${trimZero(v / 1e4)}万热度`;
  return v ? `${v}热度` : '';
}

/** 624344781 → 「6.2亿」 */
function shortCount(n) {
  const v = num(n);
  if (v >= 1e8) return `${trimZero(v / 1e8)}亿`;
  if (v >= 1e4) return `${trimZero(v / 1e4)}万`;
  return String(v);
}

function trimZero(v) {
  const s = v.toFixed(1);
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}

function clean(v) {
  return String(v == null ? '' : v)
    .replace(/\s+/g, ' ')
    .trim();
}

/** 秒级时间戳 → 「11月10日 10:30 更新」 */
function updateNote(ts) {
  const n = num(ts);
  if (!n) return '';
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm} 更新 · 按抖音站内热度排序`;
}

/* ------------------------------ 字段映射 ------------------------------- */

/**
 * 接口里的一条 series_info → 前端榜单条目。
 * 字段名对齐红果那套（rank/title/cover/heatText/heat/desc/genres…），
 * 这样前端一份渲染逻辑能同时吃两个平台。
 */
function mapItem(info, index) {
  const title = clean(info.series_name);
  if (!title) return null;

  const stats = info.stats || {};
  const author = info.author || {};
  const status = info.status || {};
  const covers = (info.cover_url && info.cover_url.url_list) || [];
  const share = clean((info.share_info && info.share_info.share_url) || '');

  const genres = ((info.series_content_types_new || info.series_content_types) || [])
    .map((t) => clean(t && t.name))
    .filter(Boolean)
    .slice(0, 6);

  const actors = (info.actors || [])
    .map((a) => clean(a && a.name))
    .filter(Boolean)
    .slice(0, 5);

  const labels = (((info.billboard_info || {}).labels) || [])
    .map((l) => clean(l && l.text))
    .filter(Boolean);

  const playCnt = num(stats.play_vv);
  const collectCnt = num(stats.collect_vv);
  const episodeCnt = num(stats.total_episode);
  const hot = num(info.hot_value);

  // 副标题：出品方 · 84集全（红果那套是「季·题材·演员」，这里给对运营更有用的两个）
  const subTitle = [clean(author.nickname), clean(status.status_desc)].filter(Boolean).join(' · ');

  // 面板上每行显示两条小字：播放量 / 收藏量
  const infos = [];
  if (playCnt) infos.push(`播放${shortCount(playCnt)}`);
  if (collectCnt) infos.push(`收藏${shortCount(collectCnt)}`);

  return {
    rank: index + 1,
    vid: '',
    seriesId: String(info.series_id || ''),
    title,
    cover: covers[0] || '',
    // 抖音图床的尺寸模板在 URL 路径上（`~tplv-xxx`），而这条 URL 带 x-signature 签名，
    // 改路径会 403、加 query 参数又不生效，所以拿不到缩略图，列表只能沿用原图。
    // 字段仍然保留，前端统一按 coverSmall 渲染，红果那边才能吃到小图。
    coverSmall: covers[0] || '',
    heatText: heatText(hot),
    heat: hot,
    subTitle,
    desc: clean(info.desc),
    // 榜单角标，如「播放破1亿」
    tag: labels[0] || '',
    infos: infos.slice(0, 3),
    score: '', // 抖音榜单没有评分
    collect: collectCnt ? `${shortCount(collectCnt)}收藏` : '',
    like: '',
    episodeCnt,
    playCnt,
    copyright: clean(author.nickname),
    genres,
    actors,
    labels,
    detailUrl: share || (info.series_id ? `https://www.iesdouyin.com/share/playlet/detail/${info.series_id}/` : ''),
  };
}

/* ------------------------------ 错误文案 ------------------------------- */

function describeHttpError(status, body) {
  const sample = String(body || '').slice(0, 500);
  if (status === 404) return '抖音榜单更新失败：接口地址变了（HTTP 404），可能改版了';
  if (status === 403) return '抖音榜单更新失败：接口拒绝访问（HTTP 403），可能加了风控';
  if (status === 429) return '抖音榜单更新失败：请求太频繁被限流（HTTP 429），稍后再试';
  if (status >= 500) return `抖音榜单更新失败：接口返回 HTTP ${status}（抖音服务故障，稍后重试）`;
  if (/verify|验证|风控|captcha/i.test(sample)) return '抖音榜单更新失败：被要求人机验证，请稍后再试';
  return `抖音榜单更新失败：接口返回 HTTP ${status}`;
}

function describeFetchError(e, timeout) {
  if (e && e.name === 'AbortError') return `抖音榜单更新失败：抓取超时（${Math.round(timeout / 1000)} 秒）`;

  const cause = (e && e.cause) || {};
  const code = String(cause.code || '');
  const msg = `${code} ${cause.message || ''} ${(e && e.message) || ''}`;

  if (/ENOTFOUND|EAI_AGAIN/.test(msg)) return '抖音榜单更新失败：域名解析不了，服务器可能访问不了外网';
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE/.test(msg)) {
    return '抖音榜单更新失败：连不上抖音接口（网络不通或被拦截）';
  }
  if (/certificate|SSL|TLS/i.test(msg)) return '抖音榜单更新失败：HTTPS 证书校验不通过';
  return `抖音榜单更新失败：${cause.message || (e && e.message) || '未知错误'}`;
}

/* ------------------------------ 网络抓取 ------------------------------- */

/** 拉一页，返回 { infos, hasMore, updateTime } */
async function requestPage(type, offset, timeout) {
  const qs = new URLSearchParams({
    billboard_type: String(type),
    sub_billboard_type: '1', // 1 = 该主榜的「总榜」
    use_new_billboard: '1',
    count: '20',
    offset: String(offset),
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(`${API}?${qs}`, {
      signal: controller.signal,
      headers: {
        'User-Agent': UA,
        Accept: 'application/json',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(describeHttpError(res.status, text));
      err.friendly = true;
      throw err;
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      const err = new Error('抖音榜单更新失败：接口返回的不是 JSON，可能被风控拦截了');
      err.friendly = true;
      throw err;
    }

    if (data.status_code !== 0 && data.status_code !== undefined) {
      const err = new Error(
        `抖音榜单更新失败：接口返回 status_code=${data.status_code}${data.status_msg ? `（${data.status_msg}）` : ''}`,
      );
      err.friendly = true;
      throw err;
    }

    return {
      infos: Array.isArray(data.series_infos) ? data.series_infos : [],
      hasMore: !!data.has_more,
      updateTime: num(data.update_time),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 抓一个主榜（翻页直到凑够 limit 条或没有更多）。
 * @param {{list?:string, limit?:number, timeout?:number}} options
 * @returns {Promise<{ok:boolean, data?:object, error?:string}>}
 */
async function fetchRanking(options = {}) {
  const listKey = isKnownList(options.list) ? String(options.list) : DEFAULT_LIST;
  const list = getList(listKey);
  const limit = Math.max(1, Number(options.limit) || DEFAULT_LIMIT);
  const timeout = options.timeout || 15000;

  const items = [];
  let offset = 0;
  let updateTime = 0;

  try {
    for (let page = 0; page < MAX_PAGES && items.length < limit; page += 1) {
      const res = await requestPage(list.type, offset, timeout);
      if (res.updateTime) updateTime = res.updateTime;
      if (!res.infos.length) break;

      for (const info of res.infos) {
        if (items.length >= limit) break;
        const mapped = mapItem(info, items.length);
        if (mapped) items.push(mapped);
      }

      if (!res.hasMore) break;
      offset += res.infos.length; // 服务端每页固定 15 条，按实际条数递进
      if (items.length < limit) await new Promise((r) => setTimeout(r, 350)); // 翻页间隔，别打太急
    }
  } catch (e) {
    if (e && e.friendly) return { ok: false, error: e.message };
    return { ok: false, error: describeFetchError(e, timeout) };
  }

  if (!items.length) {
    return { ok: false, error: '抖音榜单更新失败：接口返回空列表，可能改版或被风控了' };
  }

  return {
    ok: true,
    data: {
      platform: 'douyin',
      platformName: '抖音短剧',
      listKey: list.key,
      listName: `抖音${list.name}`,
      updatedNote: updateNote(updateTime),
      fetchedAt: new Date().toISOString(),
      sourceUrl: `${API}?billboard_type=${list.type}&sub_billboard_type=1&use_new_billboard=1`,
      items,
    },
  };
}

function isAllowedImage(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    return SOURCE.imageHosts.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

module.exports = {
  SOURCE,
  LISTS,
  DEFAULT_LIST,
  getList,
  isKnownList,
  sourceInfo,
  describeHttpError,
  describeFetchError,
  fetchRanking,
  mapItem,
  heatText,
  shortCount,
  updateNote,
  isAllowedImage,
};
