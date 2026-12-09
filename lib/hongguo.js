'use strict';

/**
 * 红果短剧「热播榜」抓取
 * ---------------------------------------------------------------------------
 * 数据源：https://hongguoduanju.com/rank/hot-drama —— 红果官网的公开榜单页。
 *
 * 相比以前用的「App 分享页」（novelquickapp.com/hongguo/ug/pages/hot-list-share）：
 *   1. 不需要 share_type / tab_token / hot_list_token，链接**不会过期**；
 *   2. 服务端 SSR 直出完整榜单 HTML，首屏就带 20 条，不用执行 JS；
 *   3. 首页直接 curl 就有数据（HTTP 200），不存在 token 失效后 500 的问题。
 *
 * 一个坑：页面里 `_ROUTER_DATA.content` 是**空对象**（榜单数据只渲染进 DOM，
 * 没有序列化成 JSON），所以只能解析 DOM：
 *   <li class="pc-list-item-xxx">
 *     <span class="pc-badge-number-xxx">1</span>        ← 排名
 *     <img class="pc-cover-xxx" src="...">              ← 封面
 *     <h2 class="pc-title-xxx">剧名</h2>                ← 剧名
 *     <p class="pc-metrics-xxx">10256万热度</p>          ← 热度
 *     <ul class="pc-engagement-xxx"><li>评分9.5</li><li>168.9万收藏</li>… 
 *     <p class="pc-categories-xxx"><span>玄幻</span>…</p> ← 题材
 *     <p class="pc-description-xxx">简介</p>
 *   </li>
 *
 * 四个子榜 + 分页（?page=2..5，每页 20 条）都走同一套模板，所以只有这一个文件
 * 需要跟着页面改版调整，上层（server.js / 前端）不用动。
 */

/* ------------------------------ 数据源 ------------------------------- */

const BASE = String(process.env.HONGGUO_BASE_URL || 'https://hongguoduanju.com').replace(/\/+$/, '');

/** 可抓的榜单（key 给接口用，path 是官网路由，name 给页面显示） */
const LISTS = [
  { key: 'hot', path: '/rank/hot-drama', name: '红果热播榜' },
  { key: 'real', path: '/rank/hot-real-drama', name: '真人剧热播榜' },
  { key: 'ai', path: '/rank/hot-ai-drama', name: 'AI剧热播榜' },
  { key: 'comic', path: '/rank/hot-comic-drama', name: '漫剧热播榜' },
];

const DEFAULT_LIST = 'hot';

function getList(key) {
  return LISTS.find((l) => l.key === key) || LISTS.find((l) => l.key === DEFAULT_LIST);
}

function isKnownList(key) {
  return LISTS.some((l) => l.key === key);
}

/** 榜单页地址（第 1 页不带 page 参数，和浏览器里看到的一致） */
function listUrl(listKey, page = 1) {
  const list = getList(listKey);
  const n = Number(page) || 1;
  return `${BASE}${list.path}${n > 1 ? `?page=${n}` : ''}`;
}

const SOURCE = {
  base: BASE,
  lists: LISTS,
  // 桌面版 UA：官网会按 UA 下发不同的页面结构，移动版没有 .pc-list-item 这套 class
  ua:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  // 封面图允许代理的域名后缀（防 SSRF）
  imageHosts: ['byteimg.com', 'fqnovelstatic.com', 'novelpic.com', 'hongguoduanju.com'],
};

/** 当前数据源概况（给启动日志 / 接口回显用，不含任何密钥） */
function sourceInfo() {
  return { base: BASE, lists: LISTS.map((l) => ({ key: l.key, name: l.name, url: `${BASE}${l.path}` })) };
}

/* ------------------------------ 文本工具 ------------------------------- */

const ENTITY = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

/** 去标签 + 反转义 + 压空白 */
function text(v) {
  return String(v == null ? '' : v)
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITY[m] || m)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 「12068万热度」→ 120680000，用于排序和进度条 */
function parseHeat(v) {
  const s = String(v || '');
  const m = s.match(/([\d.]+)\s*(亿|万)?/);
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return 0;
  if (m[2] === '亿') return Math.round(n * 1e8);
  if (m[2] === '万') return Math.round(n * 1e4);
  return Math.round(n);
}

function toInt(v) {
  const n = Number(String(v == null ? '' : v).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/* ------------------------------ DOM 解析 ------------------------------- */

/** 在 chunk 里按 class 前缀取第一个匹配块的内文 */
function pick(chunk, cls, tag) {
  const re = new RegExp(`class="${cls}[^"]*"[^>]*>([\\s\\S]*?)</${tag}>`);
  const m = chunk.match(re);
  return m ? m[1] : '';
}

/**
 * 把红果封面的 `~tplv-shrink:640:0.image` 换成指定尺寸。
 * 图床模板是 URL 路径的一部分（不是签名参数），可以随便改；
 * 认不出模板的（以后换图床了）原样返回，别把地址改坏。
 */
function shrinkCover(url, w, h) {
  const s = String(url || '');
  if (!/~tplv-shrink:\d+:\d+\.image$/.test(s)) return s;
  return s.replace(/~tplv-shrink:\d+:\d+\.image$/, `~tplv-shrink:${w}:${h}.image`);
}

/** 一条榜单卡 → 前端要的字段 */
function mapItem(chunk, index) {
  const title = text((chunk.match(/<h2[^>]*class="pc-title-[^"]*"[^>]*>([\s\S]*?)<\/h2>/) || [])[1]);
  if (!title) return null;

  // 排名：前三名用奖牌徽章，其余用纯数字，都带 pc-badge-number 前缀
  const rankNo = toInt((chunk.match(/class="pc-badge-number-[^"]*"[^>]*>(\d+)/) || [])[1]) || index + 1;

  // 封面：第一条 <img> 就是封面（后面的是剧集缩略图，目前页面里没有）
  const cover = text((chunk.match(/<img[^>]+class="pc-cover-[^"]*"[^>]*src="([^"]+)"/) || [])[1])
    || text((chunk.match(/<img[^>]+src="([^"]+)"/) || [])[1]);

  // 热度：pc-metrics 里就一段「10256万热度」
  const heatText = text(pick(chunk, 'pc-metrics-', 'p')).replace(/^.*?([\d.]+[万亿]?热度).*$/, '$1');

  // 互动数据：「评分9.5」「168.9万收藏」「427.3万点赞」三条 <li>
  const engBlock = pick(chunk, 'pc-engagement-', 'ul');
  const infos = [...engBlock.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)]
    .map((m) => text(m[1]))
    .filter(Boolean);
  // 评分：旧版写「评分9.5」，2026-11 改版后只写「9.5分」（前面的「评分」二字和星标图标一起没了），两种都要认
  const scoreMatch = infos.join(' ').match(/评分\s*([\d.]+)|([\d.]+)\s*分/);
  const score = (scoreMatch && (scoreMatch[1] || scoreMatch[2])) || '';
  const collect = (infos.join(' ').match(/([\d.]+[万亿]?收藏)/) || [])[1] || '';
  const like = (infos.join(' ').match(/([\d.]+[万亿]?点赞)/) || [])[1] || '';

  // 题材：pc-categories 里旧版是 <span> 列表，2026-11 改版后变成一整段纯文本「AI剧 · 宫廷 · 林昭」
  // （后面几项其实是主演 / 角色名，源站就是这么混排的，照原样展示）
  const catsBlock = pick(chunk, 'pc-categories-', 'p');
  let genres = [...catsBlock.matchAll(/<span[^>]*>([\s\S]*?)<\/span>/g)]
    .map((m) => text(m[1]))
    .filter((g) => g && !/^\d+$/.test(g));
  if (!genres.length) {
    const plain = text(catsBlock);
    if (plain) {
      genres = plain
        .split(/\s*·\s*/)
        .map((g) => g.trim())
        .filter((g) => g && !/^\d+$/.test(g));
    }
  }
  genres = genres.slice(0, 6);

  const desc = text(pick(chunk, 'pc-description-', 'p'));
  const seriesId = (chunk.match(/series_id=(\d+)/) || [])[1] || '';
  // 集数只能数「播放第 N 集」的链接，但页面默认折叠到 24 集，
  // 数到 24 说明被截断了（真实集数更多），这种情况宁可不填也别报个错的数字
  const epCount = (chunk.match(/aria-label="播放第\d+集"/g) || []).length;

  return {
    rank: rankNo,
    vid: '',
    seriesId,
    title,
    cover,
    // 列表只要 40×54 的小图，640 宽的原图一张 150KB+，20 张就是 3MB。
    // 红果图床的 tplv 模板没有签名限制，直接换成 160×224 只有 13KB（省 90%+）；
    // 详情弹窗继续用 cover 原图。
    coverSmall: shrinkCover(cover, 160, 224),
    heatText: heatText || '',
    heat: parseHeat(heatText),
    subTitle: '',
    desc,
    tag: '',
    infos: infos.slice(0, 3),
    score,
    collect,
    like,
    episodeCnt: epCount > 0 && epCount < 24 ? epCount : 0, // 24 是折叠上限，超过就不敢当真
    playCnt: 0,
    copyright: '',
    genres,
    detailUrl: seriesId ? `${BASE}/detail?series_id=${seriesId}` : '',
  };
}

/**
 * HTML → 榜单数据。解析不出内容返回 null。
 * @param {string} html 榜单页 HTML
 * @param {string} listKey 榜单标识（只用于填默认榜单名）
 */
function parseRankHtml(html, listKey) {
  if (!html || typeof html !== 'string') return null;

  // 按 <li class="pc-list-item- 切块，一块一个剧；engagement 里的 <li> 不带这个前缀，不会误切
  const chunks = html.split('<li class="pc-list-item-').slice(1);
  const items = [];
  for (const raw of chunks) {
    // 单条最长约 6KB（含剧集选集链接），留足余量但不至于把下一页的算进来
    const item = mapItem(raw.slice(0, 30000), items.length);
    if (item) items.push(item);
  }
  if (!items.length) return null;

  // 榜单名：<ol class="pc-list-xxx" aria-label="红果热播榜">
  const listName = text((html.match(/<ol[^>]+class="pc-list-[^"]*"[^>]*aria-label="([^"]+)"/) || [])[1])
    || getList(listKey).name;

  // 更新说明：11月10日已更新 · 基于红果内观看/互动等综合热度排序
  const updatedNote = text((html.match(/(\d+月\d+日已更新[^<]*)/) || [])[1]);

  return { listName, updatedNote, items };
}

/* ------------------------------ 错误文案 ------------------------------- */

/** 把源站的失败响应翻译成一句能指导操作的话 */
function describeHttpError(status, body) {
  const sample = String(body || '').slice(0, 500);
  if (status === 404) return '榜单更新失败：红果榜单页地址变了（HTTP 404），可能改版了';
  if (status === 403) return '榜单更新失败：红果榜单页拒绝访问（HTTP 403），可能加了访问限制';
  if (status >= 500) return `榜单更新失败：红果榜单页返回 HTTP ${status}（源站故障，稍后重试）`;
  if (/访问过于频繁|验证码|人机验证/.test(sample)) return '榜单更新失败：被源站要求人机验证，请稍后再试';
  return `榜单更新失败：红果榜单页返回 HTTP ${status}`;
}

/** 把底层网络错误翻译成运营看得懂的话（undici 只会抛「fetch failed」） */
function describeFetchError(e, timeout) {
  if (e && e.name === 'AbortError') return `榜单更新失败：抓取超时（${Math.round(timeout / 1000)} 秒）`;

  const cause = (e && e.cause) || {};
  const code = String(cause.code || '');
  const msg = `${code} ${cause.message || ''} ${(e && e.message) || ''}`;

  if (/ENOTFOUND|EAI_AGAIN/.test(msg)) return '榜单更新失败：域名解析不了，服务器可能访问不了外网';
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE/.test(msg)) {
    return '榜单更新失败：连不上红果官网（网络不通或被拦截）';
  }
  if (/certificate|SSL|TLS/i.test(msg)) return '榜单更新失败：HTTPS 证书校验不通过';
  return `榜单更新失败：${cause.message || (e && e.message) || '未知错误'}`;
}

/* ------------------------------ 网络抓取 ------------------------------- */

/**
 * 拉一次榜单页并解析。
 * @param {{list?:string, page?:number, timeout?:number}} options
 * @returns {Promise<{ok:boolean, data?:object, error?:string}>}
 */
async function fetchRanking(options = {}) {
  const listKey = isKnownList(options.list) ? options.list : DEFAULT_LIST;
  const page = Math.max(1, Number(options.page) || 1);
  const timeout = options.timeout || 15000;
  const url = listUrl(listKey, page);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': SOURCE.ua,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'Cache-Control': 'no-cache',
      },
    });
    const html = await res.text();
    if (!res.ok) {
      return { ok: false, error: describeHttpError(res.status, html) };
    }

    const parsed = parseRankHtml(html, listKey);
    if (!parsed) {
      return {
        ok: false,
        error: '榜单更新失败：红果榜单页结构变了，没解析出榜单内容（需要更新 lib/hongguo.js 的解析规则）',
      };
    }

    const list = getList(listKey);
    return {
      ok: true,
      data: {
        platform: 'hongguo',
        platformName: '红果短剧',
        listKey: list.key,
        listName: parsed.listName || list.name,
        updatedNote: parsed.updatedNote,
        fetchedAt: new Date().toISOString(),
        sourceUrl: url,
        items: parsed.items,
      },
    };
  } catch (e) {
    return { ok: false, error: describeFetchError(e, timeout) };
  } finally {
    clearTimeout(timer);
  }
}

/** 封面图代理白名单校验 */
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
  listUrl,
  sourceInfo,
  describeHttpError,
  describeFetchError,
  fetchRanking,
  parseRankHtml,
  parseHeat,
  shrinkCover,
  isAllowedImage,
};
