'use strict';

/* ==========================================================================
   陌梓文化传媒 —— 前端应用
   ========================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  user: null,
  meta: { genres: [], types: [] },
  route: 'overview',
  filters: {},
  pages: {},
  pageSize: 20,
  drawerId: null,
  // 编剧配额（后端 /api/scripts 带回）：手头几本、今天取消了几次
  limits: null,
};

const ROUTES = {
  overview: { label: '工作台', crumb: '剧本内容管理 / 工作台', roles: ['admin', 'writer'] },
  scripts: { label: '剧本管理', crumb: '剧本内容管理 / 剧本管理', roles: ['admin'] },
  hall: { label: '剧本大厅', crumb: '剧本内容管理 / 剧本大厅', roles: ['writer'] },
  mine: { label: '我的剧本', crumb: '剧本内容管理 / 我的剧本', roles: ['writer'] },
  submissions: { label: '交稿记录', crumb: '稿件管理 / 交稿记录', roles: ['admin'] },
  // 交稿记录下的两个二级菜单：只是同一张表带不同的默认筛选
  'submissions-undl': { label: '未下载', crumb: '稿件管理 / 交稿记录 / 未下载', roles: ['admin'] },
  'submissions-pending': { label: '待审核', crumb: '稿件管理 / 交稿记录 / 待审核', roles: ['admin'] },
  writers: { label: '编剧账号', crumb: '账号管理 / 编剧账号', roles: ['admin'] },
  notices: { label: '发送通知', crumb: '账号管理 / 发送通知', roles: ['admin'] },
  announcement: { label: '公告管理', crumb: '账号管理 / 公告管理', roles: ['admin'] },
};

/** 二级菜单 → 一级菜单，侧边栏 / 顶部 Tab 高亮时用 */
const ROUTE_PARENT = {
  'submissions-undl': 'submissions',
  'submissions-pending': 'submissions',
};

/**
 * 能力开关，由服务端 /__feature.js 注入（见 server.js 顶部 FEATURE）。
 * 这些是「先去掉、以后改回来」的：服务端把值改成 true 或带上环境变量重启即可恢复，
 * 前端不用再动代码。
 */
const FEATURE = Object.assign(
  {
    showDemoAccounts: false,
    writerOriginalDownload: false,
    selfRename: false,
    scriptDelete: false,
    ranking: true,
  },
  window.__FEATURE__ || {},
);

// 剧本流转：待认领 → 创作中 → 待审核 →（驳回 / 通过）→ 已售
const STATUS_TAG = {
  open: { text: '待认领', cls: 'tag-gray' },
  writing: { text: '创作中', cls: 'tag-blue' },
  pending: { text: '待审核', cls: 'tag-orange' },
  rejected: { text: '已驳回', cls: 'tag-pink' },
  approved: { text: '已通过', cls: 'tag-green' },
  sold: { text: '已售', cls: 'tag-sold' },
};

/**
 * 创作阶段：认领后从「策划案」开始，每通过一次审核推进一个阶段。
 * 顺序固定，和后端 server.js 的 PHASES 一致（改这里也要同步改后端）。
 */
const PHASES = [
  { key: 'plan', text: '策划案', desc: '故事策划、人设与分集大纲' },
  { key: 'card', text: '一卡', desc: '前 10 集正文' },
  { key: 'card2', text: '二卡', desc: '第 11-20 集正文' },
  { key: 'full', text: '完本', desc: '第 21 集至完本' },
];
const PHASE_KEYS = PHASES.map((p) => p.key);
const PHASE_TEXT = PHASES.reduce((a, p) => Object.assign(a, { [p.key]: p.text }), {});
const PHASE_DESC = PHASES.reduce((a, p) => Object.assign(a, { [p.key]: p.desc }), {});
const LAST_PHASE = PHASE_KEYS[PHASE_KEYS.length - 1];
const nextPhaseText = (k) => {
  const i = PHASE_KEYS.indexOf(k);
  return i >= 0 && i < PHASE_KEYS.length - 1 ? PHASES[i + 1].text : '';
};

/* ------------------------------ 基础工具 ------------------------------- */

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function fmtDate(iso, withTime = true) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  const p = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return withTime ? `${date} ${p(d.getHours())}:${p(d.getMinutes())}` : date;
}

function fmtSize(bytes) {
  if (bytes == null) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

async function api(url, opts = {}) {
  const init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} };
  if (opts.form) {
    init.body = opts.form;
  } else if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401 && state.user) showLogin();
    throw new Error((data && data.error) || `请求失败（${res.status}）`);
  }
  return data;
}

function toast(message, type = 'success') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<span class="ico">${type === 'error' ? '!' : type === 'info' ? 'i' : '✓'}</span><span>${esc(message)}</span>`;
  $('#toast-root').appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .2s, transform .2s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    setTimeout(() => el.remove(), 220);
  }, 2600);
}

function icon(name) {
  const icons = {
    home: '<path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"/>',
    book: '<path d="M5 4h9l4 4v12H5z"/><path d="M14 4v4h4"/>',
    list: '<path d="M8 6h12M8 12h12M8 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
    pen: '<path d="M4 20h4l10-10-4-4L4 16z"/><path d="M14 6l4 4"/>',
    inbox: '<path d="M4 13h4l2 3h4l2-3h4"/><path d="M4 13 6 4h12l2 9v7H4z"/>',
    users: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M16 5.5a3 3 0 0 1 0 5.8"/><path d="M17.5 20c0-2.4-1-4.4-2.6-5.5"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="M11 12 20 3M17 3l3 3-2 2"/>',
    bell: '<path d="M18 8a6 6 0 1 0-12 0c0 6-2 7-2 7h16s-2-1-2-7"/><path d="M10.3 20a2 2 0 0 0 3.4 0"/>',
    speaker: '<path d="M4 10v4a1 1 0 0 0 1 1h2l4 4V5L7 9H5a1 1 0 0 0-1 1z"/><path d="M15.5 8.5a4.5 4.5 0 0 1 0 7"/><path d="M18 6a8 8 0 0 1 0 12"/>',
    logout: '<path d="M15 4h4v16h-4"/><path d="M11 8l-4 4 4 4M7 12h9"/>',
  };
  return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${icons[name] || ''}</svg>`;
}

/* ------------------------------ 登录 ---------------------------------- */

function showLogin() {
  state.user = null;
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
  $('#login-username').value = '';
  $('#login-password').value = '';
  $('#login-error').hidden = true;
  // 演示账号提示块：默认隐藏，FEATURE.showDemoAccounts = true 时显示
  const hint = $('#login-hint');
  if (hint) hint.hidden = !FEATURE.showDemoAccounts;
  document.title = '登录 · 陌梓文化传媒';
  setTimeout(() => $('#login-username').focus(), 50);
}

async function handleLogin(event) {
  event.preventDefault();
  const username = $('#login-username').value.trim();
  const password = $('#login-password').value;
  const btn = $('#login-submit');
  const err = $('#login-error');
  err.hidden = true;
  btn.disabled = true;
  btn.textContent = '登录中…';
  try {
    const data = await api('/api/auth/login', { method: 'POST', body: { username, password } });
    state.user = data.user;
    await boot();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = '登 录';
  }
}

async function logout() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    /* ignore */
  }
  closeModal();
  showLogin();
}

/* ------------------------------ 应用骨架 ------------------------------- */

async function boot() {
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;

  const meta = await api('/api/meta').catch(() => ({ genres: [], types: [] }));
  state.meta = meta;

  const isAdmin = state.user.role === 'admin';
  const name = state.user.name || state.user.username;
  $('#topbar-name').textContent = name;
  $('#topbar-avatar').textContent = name.slice(0, 1);

  $('#sidebar-user').innerHTML = `
    <div class="avatar">${esc(name.slice(0, 1))}</div>
    <div class="meta">
      <strong>${esc(name)}</strong>
      <span>${isAdmin ? '管理员' : '编剧'}</span>
    </div>
    <span class="icon-btn" style="width:24px;height:24px">${icon('logout')}</span>
  `;
  $('#sidebar-user').onclick = openAccountModal;

  // 右上角消息铃铛（编剧端：审核结论 + 认领超时）
  initNotices();
  // 在线阅读器的防复制（全局只注册一次，靠 .reader 是否存在判断是否生效）
  initReaderGuard();

  const nav = [
    { key: 'overview', label: '工作台', icon: 'home' },
    { group: '剧本中心' },
    isAdmin
      ? { key: 'scripts', label: '剧本管理', icon: 'book' }
      : { key: 'hall', label: '剧本大厅', icon: 'book' },
    ...(isAdmin
      ? [
          {
            key: 'submissions',
            label: '交稿记录',
            icon: 'inbox',
            children: [
              { key: 'submissions-undl', label: '未下载' },
              { key: 'submissions-pending', label: '待审核' },
            ],
          },
        ]
      : [{ key: 'mine', label: '我的剧本', icon: 'pen' }]),
    { group: '账号管理' },
    isAdmin
      ? { key: 'writers', label: '编剧账号', icon: 'users' }
      : { key: 'account', label: '账号设置', icon: 'key', action: openAccountModal },
    ...(isAdmin
      ? [
          { key: 'notices', label: '发送通知', icon: 'bell' },
          { key: 'announcement', label: '公告管理', icon: 'speaker' },
        ]
      : []),
  ];

  $('#nav').innerHTML = nav
    .map((item) => {
      if (item.group) return `<div class="nav-group-title">${item.group}</div>`;
      const head = `<div class="nav-item" data-key="${item.key}" data-action="${item.action ? 'modal' : ''}">${icon(item.icon)}<span>${item.label}</span></div>`;
      const kids = (item.children || [])
        .map(
          (c) =>
            `<div class="nav-item nav-sub" data-key="${c.key}" data-parent="${item.key}"><span>${c.label}</span></div>`,
        )
        .join('');
      return head + kids;
    })
    .join('');

  $('#nav').onclick = (e) => {
    const el = e.target.closest('.nav-item');
    if (!el) return;
    if (el.dataset.action === 'modal') return openAccountModal();
    navigate(el.dataset.key);
  };

  const allowed = Object.keys(ROUTES).filter((k) => ROUTES[k].roles.includes(state.user.role));
  const hash = location.hash.replace('#/', '');
  state.route = allowed.includes(hash) ? hash : 'overview';

  window.onhashchange = () => {
    const key = location.hash.replace('#/', '');
    if (ROUTES[key] && ROUTES[key].roles.includes(state.user.role) && key !== state.route) {
      state.route = key;
      render();
    }
  };

  Object.keys(ROUTES).forEach((key) => {
    state.filters[key] = state.filters[key] || { keyword: '', genre: '', writerId: '', status: '' };
    state.pages[key] = state.pages[key] || 1;
  });

  render();
}

function navigate(key) {
  if (!ROUTES[key] || !ROUTES[key].roles.includes(state.user.role)) return;
  state.route = key;
  location.hash = `#/${key}`;
  render();
}

function render() {
  const route = state.route;
  const isAdmin = state.user.role === 'admin';
  $('#breadcrumb').innerHTML = ROUTES[route].crumb.replace(
    /\/([^/]+)$/,
    '/<b>$1</b>',
  );
  document.title = `${ROUTES[route].label} · 陌梓文化传媒`;

  const activeKey = ROUTE_PARENT[route] || route;
  $$('#nav .nav-item').forEach((el) => {
    const isSub = !!el.dataset.parent;
    if (isSub) {
      el.classList.toggle('active', el.dataset.key === route);
      el.classList.remove('parent-active');
    } else {
      el.classList.toggle('active', el.dataset.key === route);
      // 二级菜单被选中时，父级只做浅高亮，别和子项抢背景色
      el.classList.toggle('parent-active', el.dataset.key === activeKey && activeKey !== route);
    }
  });

  const tabKeys = isAdmin
    ? ['overview', 'scripts', 'submissions', 'writers', 'notices', 'announcement']
    : ['overview', 'hall', 'mine'];
  $('#tabs').innerHTML = tabKeys
    .map(
      (k) =>
        `<div class="tab ${k === activeKey ? 'active' : ''}" data-key="${k}">${ROUTES[k].label}</div>`,
    )
    .join('');
  $('#tabs').onclick = (e) => {
    const el = e.target.closest('.tab');
    if (el) navigate(el.dataset.key);
  };

  const content = $('#content');
  content.scrollTop = 0;

  if (route === 'overview') return renderOverview();
  if (route === 'scripts') return renderScripts('scripts');
  if (route === 'hall') return renderScripts('hall');
  if (route === 'mine') return renderScripts('mine');
  if (route === 'submissions' || ROUTE_PARENT[route] === 'submissions')
    return renderSubmissions(route);
  if (route === 'writers') return renderWriters();
  if (route === 'notices') return renderNoticeAdmin();
  if (route === 'announcement') return renderAnnouncementAdmin();
}

/* ------------------------------ 首页公告 --------------------------------- */

/** 滚动条里把换行压成「｜」，完整内容留给弹窗 */
function announcementText(a) {
  return String((a && a.content) || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s*\n+\s*/g, ' ｜ ')
    .trim();
}

/**
 * 首页顶部滚动公告。
 * 两份文字首尾相接 + translateX(-50%) 实现无缝循环；鼠标悬停暂停，点击弹全文。
 */
function announcementBarHtml(a, opts = {}) {
  const text = announcementText(a);
  if (!text) return '';
  // 太短的公告不滚动（滚起来会留一大段空白），直接静态展示
  const scroll = text.length >= 36;
  // 速度按字数算：长公告滚久一点，短公告也不会一闪而过
  const duration = Math.max(14, Math.round((text.length * 13 + 120) / 55));
  const attrs = opts.preview
    ? ''
    : ' id="anno-bar" role="button" tabindex="0" title="点击查看完整公告"';
  return `<div class="anno-bar${opts.preview ? ' anno-preview' : ''}"${attrs}>
    <span class="anno-badge">公告</span>
    <div class="anno-viewport">
      <div class="anno-track${scroll ? '' : ' anno-static'}" style="animation-duration:${duration}s">
        <span>${esc(text)}</span>${scroll ? `<span aria-hidden="true">${esc(text)}</span>` : ''}
      </div>
    </div>
    <span class="anno-more">${opts.preview ? '滚动预览' : '查看全文'}</span>
  </div>`;
}

function openAnnouncement(a) {
  if (!a) return;
  openModal({
    title: a.title || '公告',
    wide: true,
    body: `<div class="anno-full">${esc(a.content || '')}</div>
      <div class="nt-read-meta">${a.updatedAt ? fmtDate(a.updatedAt) : ''}${
        a.updatedByName ? ` · ${esc(a.updatedByName)} 发布` : ''
      }</div>`,
    footer: '<button class="btn btn-primary" data-close>知道了</button>',
  });
}

function bindAnnouncementBar(a) {
  const bar = $('#anno-bar');
  if (!bar || !a) return;
  const open = () => openAnnouncement(a);
  bar.onclick = open;
  bar.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      open();
    }
  };
}

/* ------------------------------ 工作台 --------------------------------- */

async function renderOverview() {
  const content = $('#content');
  content.innerHTML = `<div class="stat-grid">
      ${Array.from({ length: 4 })
        .map(
          () =>
            `<div class="stat-card"><div class="skeleton-row" style="width:60px"></div><div class="skeleton-row" style="width:90px;height:26px;margin-top:10px"></div></div>`,
        )
        .join('')}
    </div>`;

  let stats;
  let announcement = null;
  try {
    // 公告失败不影响工作台，单独兜底
    const [statsRes, annoRes] = await Promise.all([
      api('/api/stats'),
      api('/api/announcement').catch(() => ({ announcement: null })),
    ]);
    stats = statsRes;
    announcement = annoRes.announcement;
  } catch (e) {
    content.innerHTML = `<div class="card empty"><p>${esc(e.message)}</p></div>`;
    return;
  }
  const isAdmin = state.user.role === 'admin';
  const topApproved = Math.max(1, ...(stats.byWriter || []).map((w) => w.approved));

  const cards = isAdmin
    ? [
        { label: '剧本总数', value: stats.scriptTotal, foot: `其中待认领 ${stats.openTotal} 部`, ratio: 1 },
        { label: '待审核稿件', value: stats.pendingTotal, foot: `已通过 ${stats.approvedTotal} · 已驳回 ${stats.rejectedTotal}`, ratio: stats.pendingTotal / Math.max(1, stats.submissionTotal) },
        { label: '已售剧本', value: stats.soldTotal, foot: `累计交稿 ${stats.submissionTotal} 份`, ratio: stats.soldTotal / Math.max(1, stats.submissionTotal) },
        { label: '编剧账号', value: stats.writerTotal, foot: `累计认领 ${stats.claimTotal} 次`, ratio: 1 },
      ]
    : [
        { label: '可认领剧本', value: stats.openTotal, foot: `剧本库共 ${stats.scriptTotal} 部`, ratio: 1 },
        { label: '我已认领', value: stats.myClaimed, foot: '进行中的本子', ratio: stats.myClaimed / Math.max(1, stats.scriptTotal) },
        { label: '待审核 / 已驳回', value: `${stats.myPending} / ${stats.myRejected}`, foot: '驳回后可修改重交', ratio: stats.myPending / Math.max(1, stats.myClaimed) },
        { label: '已通过 / 已售', value: `${stats.myApproved} / ${stats.mySold}`, foot: '售出后不可再改稿', ratio: 1 },
      ];

  content.innerHTML = `
    ${announcement && announcement.active ? announcementBarHtml(announcement) : ''}
    <div class="stat-grid">
      ${cards
        .map(
          (c) => `<div class="stat-card">
            <div class="label">${c.label}</div>
            <div class="value">${c.value}</div>
            <div class="foot">${esc(c.foot)}</div>
            ${
              c.ratio < 0.999
                ? `<div class="bar"><i style="width:${Math.max(4, Math.min(100, Math.round((c.ratio || 0) * 100)))}%"></i></div>`
                : ''
            }
          </div>`,
        )
        .join('')}
    </div>
    ${FEATURE.ranking ? rankingPanelHtml() : ''}
    <div class="panel">
      <div class="panel-head">
        <h3>编剧排行</h3>
        <span class="hint">按审核通过的剧本数量排名</span>
      </div>
      <div class="panel-body">
        <div class="rank-list">
          ${
            (stats.byWriter || [])
              .map(
                (w, i) => `<div class="rank-row">
                <span class="rank-no ${i < 3 ? `top${i + 1}` : ''}">${i + 1}</span>
                <span class="rank-name" title="${esc(w.name)}（${esc(w.username)}）">${esc(w.name)}</span>
                <span class="track"><i style="width:${w.approved ? Math.max(4, Math.round((w.approved / topApproved) * 100)) : 0}%"></i></span>
                <span class="rank-num">${w.approved}</span>
                <span class="rank-sub">创作中 ${w.writing} · 待审 ${w.pending} · 累计 ${w.total}</span>
              </div>`,
              )
              .join('') || '<div class="empty"><p>暂无编剧数据</p></div>'
          }
        </div>
      </div>
    </div>
    <div class="panel">
      <div class="panel-head">
        <h3>快捷入口</h3>
      </div>
      <div class="panel-body" style="display:flex;gap:10px;flex-wrap:wrap">
        ${
          isAdmin
            ? `<button class="btn btn-primary" data-quick="new">＋ 上传新剧本</button>
               <button class="btn" data-quick="scripts">查看剧本库</button>
               <button class="btn" data-quick="writers">发放编剧账号</button>
               <button class="btn" data-quick="submissions">下载交稿文件</button>`
            : `<button class="btn btn-primary" data-quick="hall">去剧本大厅认领</button>
               <button class="btn" data-quick="mine">查看我的剧本</button>`
        }
      </div>
    </div>
  `;

  content.querySelectorAll('[data-quick]').forEach((btn) => {
    btn.onclick = () => {
      const q = btn.dataset.quick;
      if (q === 'new') return openScriptModal();
      navigate(q);
    };
  });

  if (FEATURE.ranking) mountRankingPanel();
  bindAnnouncementBar(announcement);
}

/* ------------------------------ 行业榜单 ------------------------------- */

/**
 * 榜单由服务端抓外部公开榜单页/接口得来，这里只管展示：
 * 平台切换、榜单类型切换（只有多子榜的平台才显示下拉）、刷新、点开看详情。
 */
const RANKING_PLATFORMS = [
  { key: 'hongguo', name: '红果短剧' },
  { key: 'douyin', name: '抖音短剧' },
  { key: 'weixin', name: '微信短剧' },
];

// 每个平台可切的子榜，key 要和 lib/hongguo.js、lib/douyin.js 里的 LISTS 对齐。
// 只有一项时（抖音只接了新剧榜）不渲染下拉。
const RANKING_LISTS = {
  hongguo: [
    { key: 'hot', name: '热播榜' },
    { key: 'real', name: '真人剧' },
    { key: 'ai', name: 'AI剧' },
    { key: 'comic', name: '漫剧' },
  ],
  douyin: [{ key: '3', name: '新剧榜' }],
  weixin: [],
};

const RANKING = {
  platform: 'hongguo',
  list: 'hot', // 当前子榜（切平台时重置成该平台的默认榜）
  data: {}, // `${platform}:${list}` -> 服务端返回的榜单
  loading: false,
  error: null,
  retryTimer: null, // 过期时补一次延迟重取，把后台刷新的结果带出来
};

/** 当前平台的子榜清单 */
function rankLists() {
  return RANKING_LISTS[RANKING.platform] || [];
}

/** 当前「平台 + 子榜」的缓存键 */
function rankKey() {
  return `${RANKING.platform}:${RANKING.list}`;
}

function fmtCount(n) {
  const v = Number(n) || 0;
  if (v >= 1e8) return `${(v / 1e8).toFixed(1)}亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(1)}万`;
  return String(v);
}

function rankingPanelHtml() {
  return `<div class="panel rk-panel">
      <div class="panel-head rk-head">
        <div class="rk-head-left">
          <h3>行业榜单</h3>
          <div class="rk-tabs" id="rank-tabs">
            ${RANKING_PLATFORMS.map(
              (p) =>
                `<button class="rk-tab ${p.key === RANKING.platform ? 'active' : ''}" data-platform="${p.key}">${esc(p.name)}</button>`,
            ).join('')}
          </div>
        </div>
        <div class="rk-head-right">
          ${
            rankLists().length > 1
              ? `<select class="select rk-select" id="rank-list" title="切换榜单类型">
                  ${rankLists()
                    .map(
                      (l) =>
                        `<option value="${l.key}" ${l.key === RANKING.list ? 'selected' : ''}>${esc(l.name)}</option>`,
                    )
                    .join('')}
                </select>`
              : ''
          }
          <span class="rk-note" id="rank-note"></span>
          <button class="btn btn-sm" id="rank-refresh" title="重新抓取最新榜单">刷新</button>
        </div>
      </div>
      <div class="panel-body rk-body" id="rank-body">
        <div class="rk-loading"><span class="skeleton-row" style="width:100%;height:56px"></span></div>
      </div>
    </div>`;
}

function mountRankingPanel() {
  const tabs = $('#rank-tabs');
  if (!tabs) return;

  tabs.onclick = (e) => {
    const btn = e.target.closest('.rk-tab');
    if (!btn) return;
    RANKING.platform = btn.dataset.platform;
    // 切平台时把子榜重置成该平台的默认榜（红果热播榜 / 抖音新剧榜）
    RANKING.list = (rankLists()[0] || {}).key || '';
    $$('#rank-tabs .rk-tab').forEach((el) => el.classList.toggle('active', el === btn));
    // 子榜下拉只在「这个平台有多个榜」时显示；面板头不重渲染，只能手动控制显隐
    const sel = $('#rank-list');
    if (sel) sel.style.display = rankLists().length > 1 ? '' : 'none';
    renderRankingBody();
    if (!RANKING.data[rankKey()] && rankLists().length) loadRankings();
  };

  const refresh = $('#rank-refresh');
  if (refresh) {
    refresh.onclick = () => loadRankings({ force: true });
  }

  // 子榜切换（红果：热播/真人剧/AI剧/漫剧；抖音只有新剧榜，没有下拉）
  const listSel = $('#rank-list');
  if (listSel) {
    listSel.onchange = () => {
      RANKING.list = listSel.value;
      renderRankingBody();
      if (!RANKING.data[rankKey()]) loadRankings();
    };
  }

  renderRankingBody();
  // 本次会话里缓存超过 30 分钟就重新拉一次（服务端也是 30 分钟一刷）
  const cached = RANKING.data[rankKey()];
  const age = cached && cached.fetchedAt ? Date.now() - new Date(cached.fetchedAt).getTime() : Infinity;
  if (!cached || age > 30 * 60 * 1000) loadRankings();
}

async function loadRankings(opts = {}) {
  const body = $('#rank-body');
  if (!body) return;

  RANKING.loading = true;
  RANKING.error = null;
  const btn = $('#rank-refresh');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '刷新中…';
  }
  if (!RANKING.data[rankKey()]) {
    body.innerHTML = `<div class="rk-loading">
        <span class="skeleton-row" style="width:100%;height:56px"></span>
        <span class="skeleton-row" style="width:100%;height:56px"></span>
      </div>`;
  }

  // 记住发起请求时选的是哪个子榜：请求在路上时用户可能又切了别的榜
  const wanted = rankKey();

  try {
    const qs = new URLSearchParams();
    if (RANKING.list) qs.set('list', RANKING.list);
    if (opts.force) qs.set('refresh', '1');
    const suffix = qs.toString() ? `?${qs}` : '';
    const data = await api(`/api/rankings/${RANKING.platform}${suffix}`);
    RANKING.data[wanted] = data;
    RANKING.error = data.error || null;

    // 服务端是「先把旧数据给你、后台再刷新」，所以第一次拿到的常常是旧数据 + 还没算出来的错误。
    // 数据过期时补一次延迟重取（6 秒后），把后台刷新的结果（比如抓取失败的原因）显示出来。
    // 两分钟内只补一次，避免一直抓不到时每 6 秒轮询一次。
    const canRetry = Date.now() - (RANKING.lastRetry || 0) > 120 * 1000;
    if (data.stale && !opts.force && !RANKING.retryTimer && canRetry) {
      RANKING.lastRetry = Date.now();
      RANKING.retryTimer = setTimeout(() => {
        RANKING.retryTimer = null;
        loadRankings();
      }, 6000);
    }
  } catch (e) {
    RANKING.error = e.message;
  } finally {
    RANKING.loading = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '刷新';
    }
    renderRankingBody();
  }
}

function renderRankingBody() {
  const body = $('#rank-body');
  if (!body) return;
  const note = $('#rank-note');
  const key = RANKING.platform;
  const data = RANKING.data[rankKey()];

  // 还没接的平台（微信）：显示占位
  if (!rankLists().length) {
    if (note) note.textContent = '';
    const name = (RANKING_PLATFORMS.find((p) => p.key === key) || {}).name || '该平台';
    body.innerHTML = `<div class="rk-empty">
        <strong>${esc(name)}榜单即将上线</strong>
        <p>接口正在对接，上线后这里会自动出现榜单，无需再改页面。</p>
      </div>`;
    return;
  }

  if (!data) {
    if (note) note.textContent = RANKING.loading ? '正在获取…' : '';
    body.innerHTML = `<div class="rk-empty"><strong>${RANKING.loading ? '正在获取榜单…' : '暂无榜单数据'}</strong>
        ${RANKING.error ? `<p>${esc(RANKING.error)}</p>` : ''}</div>`;
    return;
  }

  const items = data.items || [];
  if (note) {
    // 榜单名已经由左侧下拉框显示，这里只放「11月10日已更新…」这类说明，避免重复
    note.textContent = data.updatedNote || '';
    note.title = data.fetchedAt ? `最后抓取 ${fmtDate(data.fetchedAt)}（${data.ageText || '时间未知'}）` : '';
  }

  if (!items.length) {
    body.innerHTML = `<div class="rk-empty"><strong>暂时没抓到榜单内容</strong>
        <p>${esc(data.error || '榜单页可能改版了，稍后再试或联系管理员。')}</p></div>`;
    return;
  }

  const maxHeat = Math.max(1, ...items.map((it) => it.heat || 0));

  // 抓取失败时数据会一直停在旧的，所以把「停在什么时候」跟错误一起摆在明面上
  const staleAt = data.fetchedAt
    ? `（当前显示的是 ${fmtDate(data.fetchedAt)} 抓到的数据${data.ageText ? `，${data.ageText}` : ''}）`
    : '';

  body.innerHTML = `
    ${
      data.error
        ? `<div class="rk-warn">${esc(data.error)}${esc(staleAt)}</div>`
        : data.stale && data.fetchedAt
          ? `<div class="rk-warn">榜单是 ${esc(data.ageText || '较早前')}抓到的，可能不是最新，点右上角「刷新」重试</div>`
          : ''
    }
    <div class="rk-grid">
      ${items
        .map((it, i) => {
          const top = i < 3 ? ` top${i + 1}` : '';
          const heatCls = it.heat ? '' : ' muted';
          const infos = (it.infos || []).slice(0, 2).join(' · ');
          return `<button class="rk-item" data-rank="${i}" type="button">
            <span class="rank-no${top}">${it.rank || i + 1}</span>
            <span class="rk-cover">
              <span class="rk-cover-ph">${esc((it.title || '剧').slice(0, 1))}</span>
              ${
                it.cover
                  ? `<img src="${esc(it.coverSmall || it.cover)}" alt="" loading="lazy" decoding="async" onerror="this.remove()" />`
                  : ''
              }
            </span>
            <span class="rk-info">
              <span class="rk-line">
                <span class="rk-title" title="${esc(it.title)}">${esc(it.title)}</span>
                ${it.tag ? `<span class="rk-tag">${esc(it.tag)}</span>` : ''}
              </span>
              <span class="rk-sub">${esc(it.subTitle || '')}</span>
              <span class="rk-line">
                <span class="rk-heat${heatCls}">${esc(it.heatText || '')}</span>
                ${
                  it.heat
                    ? `<span class="rk-bar"><i style="width:${Math.max(6, Math.round((it.heat / maxHeat) * 100))}%"></i></span>`
                    : ''
                }
                ${infos ? `<span class="rk-extra">${esc(infos)}</span>` : ''}
              </span>
              <span class="rk-desc">${esc(it.desc || '')}</span>
            </span>
          </button>`;
        })
        .join('')}
    </div>
    <div class="rk-foot">${esc(rankSourceNote())}，仅供参考；每 30 分钟自动更新。</div>
  `;

  body.querySelectorAll('.rk-item').forEach((el) => {
    el.onclick = () => openRankingDetail(items[Number(el.dataset.rank)]);
  });
}

/** 面板底部的数据来源说明（各平台不一样，别写错） */
function rankSourceNote() {
  if (RANKING.platform === 'douyin') return '榜单来自抖音短剧榜公开接口（新剧榜）';
  return '榜单来自红果官网公开榜单页（hongguoduanju.com）';
}

function openRankingDetail(it) {
  if (!it) return;
  // 两个平台字段不一样：红果有评分/点赞、没有播放量；抖音有播放量/集数/出品方、没有评分。
  // 按「有值才显示」拼元信息，一份代码两个平台都能看。
  const meta = [];
  if (it.heatText) meta.push(['热度', it.heatText]);
  if (it.playCnt) meta.push(['播放量', fmtCount(it.playCnt)]);
  if (it.score) meta.push(['评分', it.score]);
  if (it.collect) meta.push(['收藏', it.collect]);
  if (it.like) meta.push(['点赞', it.like]);
  if (it.episodeCnt) meta.push(['集数', `${it.episodeCnt} 集`]);
  if (it.copyright) meta.push(['出品方', it.copyright]);

  openModal({
    title: it.title,
    wide: true,
    body: `<div class="rk-detail">
      <div class="rk-detail-cover">
        ${it.cover ? `<img src="${esc(it.cover)}" alt="" onerror="this.remove()" />` : ''}
      </div>
      <div class="rk-detail-main">
        <div class="rk-detail-sub">${esc(it.subTitle || '')}</div>
        <div class="rk-detail-chips">
          ${(it.genres || []).map((g) => `<span class="rk-chip">${esc(g)}</span>`).join('')}
        </div>
        ${(it.actors || []).length ? `<div class="rk-detail-actors">主演：${esc(it.actors.join(' / '))}</div>` : ''}
        <p class="rk-detail-desc">${esc(it.desc || '暂无简介')}</p>
        <div class="rk-detail-meta">
          ${meta
            .map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`)
            .join('')}
        </div>
      </div>
    </div>`,
    footer: `
      ${it.detailUrl ? `<a class="btn" href="${esc(it.detailUrl)}" target="_blank" rel="noopener">${RANKING.platform === 'douyin' ? '在抖音打开' : '在红果打开'}</a>` : ''}
      <button class="btn" data-close>关闭</button>`,
  });
}

/* ------------------------------ 剧本列表 ------------------------------- */

function renderScripts(mode) {
  const isAdmin = state.user.role === 'admin';
  const mine = mode === 'mine';
  const f = state.filters[mode];
  const content = $('#content');

  content.innerHTML = `
    <div class="filter-bar">
      ${
        isAdmin
          ? `<select class="select" id="f-writer" style="min-width:132px">
              <option value="">全部编剧</option>
              ${(state.meta.writers || [])
                .map(
                  (w) =>
                    `<option value="${w.id}" ${String(f.writerId) === String(w.id) ? 'selected' : ''}>${esc(w.name)}</option>`,
                )
                .join('')}
            </select>`
          : ''
      }
      <input class="input" id="f-keyword" placeholder="请输入剧本名称" value="${esc(f.keyword)}" />
      <select class="select" id="f-genre">
        <option value="">请选择题材</option>
        ${state.meta.genres.map((g) => `<option value="${esc(g)}" ${f.genre === g ? 'selected' : ''}>${esc(g)}</option>`).join('')}
      </select>
      <select class="select" id="f-status">
        <option value="">请选择剧本状态</option>
        <option value="open" ${f.status === 'open' ? 'selected' : ''}>待认领</option>
        <option value="writing" ${f.status === 'writing' ? 'selected' : ''}>创作中</option>
        <option value="pending" ${f.status === 'pending' ? 'selected' : ''}>待审核</option>
        <option value="rejected" ${f.status === 'rejected' ? 'selected' : ''}>已驳回</option>
        <option value="approved" ${f.status === 'approved' ? 'selected' : ''}>已通过</option>
        <option value="sold" ${f.status === 'sold' ? 'selected' : ''}>已售</option>
      </select>
      <button class="btn btn-primary" id="f-search">查询</button>
      <button class="btn" id="f-reset">重置</button>
      <span class="spacer"></span>
      <button class="btn" id="btn-batch-upload">批量上传</button>
      ${
        isAdmin
          ? ''
          : '<button class="btn" id="btn-new-original" title="没有原稿，完全新创一个剧本，创建后自动认领">✎ 创建原创剧本</button>'
      }
      <button class="btn btn-primary" id="btn-new-script">＋ ${isAdmin ? '新增剧本' : '上传剧本'}</button>
    </div>
    ${isAdmin ? '' : '<div class="limit-bar" id="limit-bar" hidden></div>'}
    <div class="table-card">
      <div class="table-scroll">
        <table class="data" style="min-width:1254px">
          <thead>
            <tr>
              <th class="col-title">剧名</th>
              <th style="width:78px">类型</th>
              <th style="width:80px">题材</th>
              <th style="width:80px">标签</th>
              <th style="width:88px">编剧</th>
              <th style="width:82px">上传人</th>
              <th style="width:96px">阶段</th>
              <th style="width:78px">状态</th>
              <th style="width:76px">备注</th>
              <th style="width:144px" title="剧本进入当前状态的时间">更新时间</th>
              <th style="width:220px">操作</th>
            </tr>
          </thead>
          <tbody id="script-body">
            <tr><td colspan="11" style="padding:40px 12px"><div class="skeleton-row" style="width:100%"></div></td></tr>
          </tbody>
        </table>
      </div>
      <div class="pager" id="script-pager"></div>
    </div>
  `;

  const doSearch = () => {
    f.keyword = $('#f-keyword').value.trim();
    f.genre = $('#f-genre').value;
    f.writerId = $('#f-writer') ? $('#f-writer').value : '';
    f.status = $('#f-status').value;
    state.pages[mode] = 1;
    loadScripts(mode);
  };

  $('#f-search').onclick = doSearch;
  $('#f-reset').onclick = () => {
    state.filters[mode] = { keyword: '', genre: '', writerId: '', status: '' };
    state.pages[mode] = 1;
    renderScripts(mode);
  };
  if ($('#f-writer')) $('#f-writer').onchange = doSearch;
  $('#f-keyword').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSearch();
  });
  $('#btn-new-script').onclick = () => openScriptModal();
  if ($('#btn-new-original')) $('#btn-new-original').onclick = () => openOriginalModal();
  $('#btn-batch-upload').onclick = () => openBatchUploadModal();

  loadScripts(mode);
}

async function loadScripts(mode) {
  const mine = mode === 'mine';
  const f = state.filters[mode];
  const params = new URLSearchParams({
    keyword: f.keyword,
    genre: f.genre,
    writerId: f.writerId,
    status: f.status,
    page: String(state.pages[mode] || 1),
    pageSize: String(state.pageSize),
    ...(mine ? { mine: '1' } : {}),
  });

  let data;
  try {
    data = await api(`/api/scripts?${params.toString()}`);
  } catch (e) {
    $('#script-body').innerHTML = `<tr><td colspan="11"><div class="empty"><p>${esc(e.message)}</p></div></td></tr>`;
    $('#script-pager').innerHTML = '';
    return;
  }

  state.pages[mode] = data.page;
  if (data.limits) state.limits = data.limits;
  const isAdmin = state.user.role === 'admin';
  const tbody = $('#script-body');

  if (!data.items.length) {
    tbody.innerHTML = `<tr><td colspan="11">
      <div class="empty">
        <svg viewBox="0 0 64 64" width="52" height="52" fill="none" stroke="#c9cdd4" stroke-width="2"><rect x="12" y="8" width="40" height="48" rx="4"/><path d="M20 20h24M20 28h24M20 36h16"/></svg>
        <p>${mode === 'mine' ? '你还没有认领任何剧本，去剧本大厅看看吧' : '没有找到符合条件的剧本'}</p>
      </div></td></tr>`;
  } else {
    tbody.innerHTML = data.items.map((s) => scriptRow(s, mode, isAdmin)).join('');
  }

  tbody.onclick = (e) => {
    const cmp = e.target.closest('[data-compare]');
    if (cmp) return openCompare(cmp.dataset.compare, cmp.dataset.writer);
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.dataset.id;
    const act = btn.dataset.act;
    if (act === 'view') return openDrawer(id);
    if (act === 'preview') return openPreview(id);
    if (act === 'edit') return openScriptModal(id);
    if (act === 'delete') return deleteScript(id, btn.dataset.title);
    if (act === 'claim') return claimScript(id);
    if (act === 'unclaim') return unclaimScript(id, btn.dataset.title, btn.dataset.stage);
    if (act === 'submit') return openSubmitModal(id);
    if (act === 'download') return downloadScript(id, 'original');
  };

  renderPager(mode, data);
  renderLimitBar();
}

/**
 * 编剧配额提示条：手头几本 / 今天已经认领几次。
 * 数据来自 /api/scripts 的 limits，所以每次刷新列表都会同步最新值。
 */
function renderLimitBar() {
  const el = $('#limit-bar');
  if (!el) return;
  const lim = state.limits;
  if (!lim || !state.user || state.user.role !== 'writer') {
    el.hidden = true;
    return;
  }
  const claimed = lim.claimToday || 0;
  const cap = lim.claimDaily || 10;
  const left = Math.max(0, cap - claimed);
  el.hidden = false;
  el.classList.toggle('is-full', lim.holdingUsed >= lim.holding);
  el.classList.toggle('is-empty', left <= 1);
  el.innerHTML = `
    <span>手头剧本 <b>${lim.holdingUsed}/${lim.holding}</b> 本${
      lim.holdingUsed >= lim.holding ? '（已满，先交稿或取消认领才能再领）' : ''
    }</span>
    <span class="lb-dot"></span>
    <span>今天已认领 <b>${claimed}/${cap}</b> 次${
      left === 0
        ? '（已达上限，账号会被自动停用，请联系管理员）'
        : left <= 2
          ? `（还剩 ${left} 次，超过 ${cap} 次账号会被自动停用）`
          : ''
    }</span>`;
}

/** 认领按钮被置灰的原因，鼠标悬停能看到，避免「点了没反应」 */
function claimBlockedReason(s) {
  const lim = state.limits;
  if (lim && lim.holdingUsed >= lim.holding) {
    return `你手头已有 ${lim.holding} 个剧本（含审核中），先交稿或取消认领再领新的`;
  }
  if (s.claimCount >= s.claimLimit) return '该剧本认领名额已满';
  return '暂时不能认领';
}

function scriptRow(s, mode, isAdmin) {
  // 编剧看自己的本子 / 管理员按编剧筛选时，优先显示「这个人」的状态
  const shownStage = s.focusStage || s.status;
  const st = STATUS_TAG[shownStage] || STATUS_TAG.open;
  const isSold = shownStage === 'sold';
  const writers = s.claims.length
    ? s.claims.map((c) => esc(c.writerName)).join('、')
    : '<span class="cell-muted">-</span>';
  const isFull = s.claimCount >= s.claimLimit;

  // 编剧自己这条认领被驳回时，把原因直接摊在剧名下面
  const myReview = s.myClaim && s.myClaim.review ? s.myClaim.review : null;
  const rejectNote =
    myReview && myReview.status === 'rejected' && myReview.comment
      ? `<span class="row-note reject" title="驳回原因：${esc(myReview.comment)}">驳回：${esc(myReview.comment)}</span>`
      : '';

  // 初审通过后又传了新版本，等管理员复核（编剧端 / 按编剧筛选时都能看到）
  const recheckClaim = s.claims.find((c) => c.needsReview);
  const recheckNote = recheckClaim
    ? `<span class="row-note recheck" title="初审已通过，编剧又上传了新版本，需要复核">新版本待复核${
        recheckClaim.submission ? ` V${recheckClaim.submission.version}` : ''
      }</span>`
    : '';

  // 策划案有交稿期限：认领满 N 天还没交，系统会自动取消认领。
  // 提前把剩余天数摊在列表里，编剧不至于某天打开发现本子没了。
  const planLeft = s.myClaim ? s.myClaim.planDaysLeft : null;
  const planDays = (s.myClaim && s.myClaim.planDeadlineDays) || 5;
  const planNote =
    planLeft == null
      ? ''
      : planLeft <= 0
        ? `<span class="row-note due urgent" title="认领已满 ${planDays} 天仍未提交策划案，下一次自动检查时会收回">策划案已超期，即将自动取消认领</span>`
        : planLeft === 1
          ? `<span class="row-note due urgent" title="认领满 ${planDays} 天仍未提交策划案，系统会自动取消认领">策划案今天到期，请尽快交稿</span>`
          : `<span class="row-note due" title="认领满 ${planDays} 天仍未提交策划案，系统会自动取消认领">策划案还剩 ${planLeft} 天</span>`;

  // 驳回后也有期限：满 N 天没重新交稿，系统会自动收回本子（完本阶段除外）。
  // 和上面的驳回原因并排显示，编剧一眼能看到还剩几天。
  const rejectLeft = s.myClaim ? s.myClaim.rejectDaysLeft : null;
  const rejectDays = (s.myClaim && s.myClaim.rejectDeadlineDays) || 5;
  const rejectDueNote =
    rejectLeft == null
      ? ''
      : rejectLeft <= 0
        ? `<span class="row-note due urgent" title="驳回后已满 ${rejectDays} 天未重新交稿，下一次自动检查时会收回">驳回已超期，即将自动取消认领</span>`
        : rejectLeft === 1
          ? `<span class="row-note due urgent" title="驳回后满 ${rejectDays} 天未重新交稿，系统会自动取消认领">驳回后今天到期，请尽快重新交稿</span>`
          : `<span class="row-note due" title="驳回后满 ${rejectDays} 天未重新交稿，系统会自动取消认领">驳回后还剩 ${rejectLeft} 天</span>`;

  // 当前创作阶段（策划案 / 一卡 / 二卡 / 完本）
  const shownPhase = s.focusPhase || s.phase;
  const phaseCell = shownPhase
    ? `<span class="phase-cell"><span class="tag tag-phase" title="${esc(PHASE_DESC[shownPhase] || '')}">${esc(
        PHASE_TEXT[shownPhase] || shownPhase,
      )}</span><span class="cell-mini">${PHASE_KEYS.indexOf(shownPhase) + 1}/${PHASE_KEYS.length}</span></span>`
    : '<span class="cell-muted">-</span>';

  // 取消认领：创作中 / 已驳回可以放弃，完本阶段和已售都不行（后端同规则）
  // 取消次数不设上限 —— 防刷靠「一天认领超过 10 次自动停用」，所以这里不再按次数置灰
  const canUnclaim = !isAdmin && s.mine && s.myClaim && s.myClaim.canRelease;

  // 原创剧本没有原稿：浏览 / 下载原稿 / 对比 这三件事都做不了，入口直接不给
  const hasOriginal = !!s.hasOriginal;

  const actions = isAdmin
    ? `<button class="btn-link" data-act="view" data-id="${s.id}">查看</button>
       ${hasOriginal ? `<button class="btn-link" data-act="preview" data-id="${s.id}">浏览</button>` : ''}
       ${
         hasOriginal
           ? `<button class="btn-link" data-act="download" data-id="${s.id}">下载原稿</button>`
           : ''
       }
       <button class="btn-link" data-act="edit" data-id="${s.id}">编辑</button>
       ${
         // 只有「没人认领过、没有任何记录」的空剧本才给删除入口，防止误删业务数据
         s.canDelete
           ? `<button class="btn-link danger" data-act="delete" data-id="${s.id}" data-title="${esc(s.title)}">删除</button>`
           : ''
       }`
    : `<button class="btn-link" data-act="view" data-id="${s.id}">查看</button>
       ${hasOriginal ? `<button class="btn-link" data-act="preview" data-id="${s.id}">浏览剧本</button>` : ''}
       ${
         // 编剧端下载原稿：只有认领了这本才能下（没认领只能在线浏览）。
         // FEATURE.writerOriginalDownload 是总闸，紧急时设 0 可整体关掉。
         FEATURE.writerOriginalDownload && hasOriginal && s.myClaim
           ? `<button class="btn-link" data-act="download" data-id="${s.id}">下载原稿</button>`
           : ''
       }
       ${
         hasOriginal && s.mine && s.myClaim && s.myClaim.submission
           ? `<button class="btn-link" data-compare="${s.id}" data-writer="${s.myClaim.writerId}">对比</button>`
           : ''
       }
       ${
         s.canClaim
           ? `<button class="btn-link" data-act="claim" data-id="${s.id}">认领</button>`
           : s.mine && s.myClaim
             ? s.myClaim.stage === 'sold'
               ? `<button class="btn-link muted" disabled>已售出</button>`
               : s.myClaim.stage === 'approved'
                 ? `<button class="btn-link" data-act="submit" data-id="${s.id}">继续上传</button>`
                 : `<button class="btn-link" data-act="submit" data-id="${s.id}">${s.myClaim.submission ? '重新交稿' : '交稿'}</button>`
             : `<button class="btn-link muted" disabled title="${esc(claimBlockedReason(s))}">认领</button>`
       }
       ${
         // 取消认领：创作中、被驳回都可以放弃（交过稿在审 / 已通过的由管理员处理）
         canUnclaim
           ? `<button class="btn-link danger" data-act="unclaim" data-id="${s.id}" data-title="${esc(s.title)}" data-stage="${s.myClaim.stage}">${s.myClaim.stage === 'rejected' ? '放弃' : '取消认领'}</button>`
           : ''
       }`;

  return `<tr class="${isSold ? 'row-sold' : ''}">
    <td class="col-title">
      <span class="cell-title" data-act="view" data-id="${s.id}" title="${esc(s.title)}">${esc(s.title)}</span>
      ${s.origin === 'original' ? '<span class="tag tag-original" title="编剧原创剧本，没有原稿">原创</span>' : ''}
      ${
        isAdmin && s.orphaned
          ? `<span class="tag tag-outline" title="${esc(s.orphanedReason || '创建者账号已注销，无人能再认领')}">创建者已注销</span>`
          : ''
      }
      <span class="cell-sub">
        <span>题材：${esc(s.genre)}</span>
        ${
          s.originalFile
            ? `<span class="dot"></span><span>${esc(s.originalFile.originalName)}</span>`
            : s.origin === 'original'
              ? '<span class="dot"></span><span>原创 · 无原稿</span>'
              : '<span class="dot"></span><span>未上传文件</span>'
        }
      </span>
      ${rejectNote}
      ${rejectDueNote}
      ${recheckNote}
      ${planNote}
    </td>
    <td><span class="tag tag-outline">${esc(s.type)}</span></td>
    <td>${esc(s.genre)}</td>
    <td><span class="cell-ellipsis" title="${esc(s.tags)}">${esc(s.tags) || '<span class="cell-muted">-</span>'}</span></td>
    <td>
      <span class="cell-ellipsis" title="${esc(s.claims.map((c) => c.writerName).join('、'))}">${writers}</span>
      <span class="cell-mini ${isFull ? 'full' : ''}">${s.claimCount}/${s.claimLimit}</span>
    </td>
    <td>
      <span class="cell-ellipsis" title="${esc(s.uploader ? s.uploader.name : '')}">${
        s.uploader && s.uploader.role === 'admin'
          ? '<span class="cell-muted">管理员</span>'
          : esc(s.uploader ? s.uploader.name : '-')
      }</span>
    </td>
    <td>${phaseCell}</td>
    <td><span class="tag ${st.cls}">${st.text}</span></td>
    <td><span class="cell-ellipsis" title="${esc(s.remark)}">${esc(s.remark) || '<span class="cell-muted">-</span>'}</span></td>
    <td class="cell-muted" title="进入「${esc(st.text)}」的时间">${fmtDate(s.statusUpdatedAt)}</td>
    <td><div class="row-actions">${actions}</div></td>
  </tr>`;
}

function pageNumbers(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages = [1];
  const start = Math.max(2, current - 2);
  const end = Math.min(total - 1, current + 2);
  if (start > 2) pages.push('...');
  for (let i = start; i <= end; i += 1) pages.push(i);
  if (end < total - 1) pages.push('...');
  pages.push(total);
  return pages;
}

function renderPager(mode, data) {
  const pager = $('#script-pager');
  const nums = pageNumbers(data.page, data.totalPages);
  pager.innerHTML = `
    <span>共 ${data.total} 条</span>
    <div class="pager-right">
      <div class="pager-pages">
        <button class="page-btn" data-page="${data.page - 1}" ${data.page <= 1 ? 'disabled' : ''}>‹</button>
        ${nums
          .map((n) =>
            n === '...'
              ? '<span class="page-ellipsis">…</span>'
              : `<button class="page-btn ${n === data.page ? 'active' : ''}" data-page="${n}">${n}</button>`,
          )
          .join('')}
        <button class="page-btn" data-page="${data.page + 1}" ${data.page >= data.totalPages ? 'disabled' : ''}>›</button>
      </div>
      <select class="select" id="page-size">
        ${[10, 20, 50, 100].map((n) => `<option value="${n}" ${n === state.pageSize ? 'selected' : ''}>${n} 条/页</option>`).join('')}
      </select>
    </div>
  `;

  pager.onclick = (e) => {
    const btn = e.target.closest('[data-page]');
    if (!btn || btn.disabled) return;
    const page = Number(btn.dataset.page);
    if (!page || page === data.page) return;
    state.pages[mode] = page;
    loadScripts(mode);
  };
  $('#page-size').onchange = (e) => {
    state.pageSize = Number(e.target.value);
    state.pages[mode] = 1;
    loadScripts(mode);
  };
}

/* ------------------------------ 剧本操作 ------------------------------- */

async function claimScript(id) {
  // 今天已经领满 10 次：再点就会被系统停用账号，先问一句，避免误触
  const lim = state.limits;
  if (lim && lim.claimToday >= lim.claimDaily) {
    const go = await confirmDialog({
      title: '今日认领次数已达上限',
      text: `今天已经认领 ${lim.claimToday}/${lim.claimDaily} 次。\n\n再认领一次会被系统判定为反复刷剧本，账号将被自动停用，需要管理员手动恢复。\n\n确定还要继续吗？`,
      confirmText: '仍要认领',
      danger: true,
    });
    if (!go) return;
  }
  try {
    const data = await api(`/api/scripts/${id}/claim`, { method: 'POST' });
    const phase = data.script && data.script.myClaim ? data.script.myClaim.phaseText : '';
    toast(`认领成功${phase ? `，从「${phase}」开始` : ''}，可在「我的剧本」中查看`);
    loadScripts(state.route);
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function unclaimScript(id, title, stage) {
  const rejected = stage === 'rejected';
  // 取消不限次数，但「领了又退」会累积今天的认领次数，超过 10 次账号会被自动停用
  const lim = state.limits;
  const quotaNote = lim
    ? lim.claimToday > 0
      ? `\n\n取消不限次数。但今天已经认领 ${lim.claimToday}/${lim.claimDaily} 次，再领再退会继续累加，超过 ${lim.claimDaily} 次账号会被自动停用。`
      : `\n\n取消不限次数。今天还没认领过，次数从 0 开始累计；一天认领超过 ${lim.claimDaily} 次（含领了又退）账号会被自动停用。`
    : '';
  const ok = await confirmDialog({
    title: rejected ? '放弃剧本' : '取消认领',
    text:
      (rejected
        ? `确定要放弃《${title}》吗？放弃后这个本子会重新回到「待认领」，其他编剧可以认领，你也可以再领回来。已交的稿件会留档，不会丢失。`
        : `确定要取消认领《${title}》吗？取消后这个本子会重新回到「待认领」，其他编剧可以认领，你也可以再领回来。`) +
      quotaNote,
    confirmText: rejected ? '放弃' : '取消认领',
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api(`/api/scripts/${id}/release`, { method: 'POST' });
    if (res && res.holdingUsed != null && state.limits) {
      state.limits.holdingUsed = res.holdingUsed;
    }
    toast(rejected ? '已放弃该剧本，剧本已重新释放' : '已取消认领，剧本已重新释放');
    // 「我的剧本」里这条会消失，回剧本大厅看更直观
    if (state.route === 'mine') {
      loadScripts('mine');
    } else {
      loadScripts(state.route);
    }
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function deleteScript(id, title) {
  const ok = await confirmDialog({
    title: '删除剧本',
    text: `确定要删除《${title}》吗？只有从未被认领、没有任何交稿记录的剧本才能删除，删除后不可恢复。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/scripts/${id}`, { method: 'DELETE' });
    toast('剧本已删除');
    loadScripts(state.route);
  } catch (e) {
    toast(e.message, 'error');
  }
}

function downloadScript(id, type, writerId, historyId) {
  let url = `/api/scripts/${id}/download?type=${type}`;
  if (writerId) url += `&writerId=${encodeURIComponent(writerId)}`;
  if (historyId) url += `&historyId=${encodeURIComponent(historyId)}`;
  const a = document.createElement('a');
  a.href = url;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ------------------------------ 浏览剧本 ------------------------------- */

/**
 * 在线阅读器的防复制。
 *
 * 能做到的：禁选中、拦右键、拦复制/剪切/拖拽、拦 Ctrl+C / Ctrl+A / Ctrl+S / Ctrl+P / Ctrl+U，
 *          并在正文上平铺「昵称 · 仅限阅读」水印，截图外传能追到人。
 * 做不到的：控制台里 `document.querySelector('.reader').innerText` 仍能拿到文本 ——
 *          浏览器端没有真正的防护，这里只是把搬运成本抬高，真要防外流得靠账号权限与线下约束。
 */
let copyWarnAt = 0;
function warnCopyBlocked() {
  const now = Date.now();
  if (now - copyWarnAt < 1500) return; // 连按不刷屏
  copyWarnAt = now;
  toast('内容受保护，不支持复制', 'error');
}

function initReaderGuard() {
  document.addEventListener(
    'keydown',
    (e) => {
      if (!document.querySelector('.reader')) return;
      const k = String(e.key || '').toLowerCase();
      if (!(e.ctrlKey || e.metaKey)) return;
      if (!['c', 'a', 's', 'p', 'u'].includes(k)) return;
      e.preventDefault();
      if (k === 'c' || k === 'a') warnCopyBlocked();
    },
    true,
  );

  document.addEventListener(
    'copy',
    (e) => {
      const reader = document.querySelector('.reader');
      if (!reader) return;
      const sel = window.getSelection();
      const node = sel && sel.anchorNode;
      const el = node && (node.nodeType === 3 ? node.parentNode : node);
      if (el && reader.contains(el)) {
        e.preventDefault();
        warnCopyBlocked();
      }
    },
    true,
  );
}

/** 给已经渲染好的阅读器加水印 + 拦掉右键与拖拽 */
function protectReader(wrap) {
  const reader = wrap.querySelector('.reader');
  if (!reader) return;

  const uname = (state.user && (state.user.name || state.user.username)) || '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="280" height="150"><text x="14" y="78" font-size="12" fill="#000" fill-opacity="0.055" transform="rotate(-18 140 75)">${uname} · 仅限阅读</text></svg>`;
  reader.classList.add('has-watermark');
  reader.style.backgroundImage = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;

  ['copy', 'cut', 'dragstart', 'selectstart'].forEach((t) => {
    reader.addEventListener(t, (e) => {
      e.preventDefault();
      return false;
    });
  });
  reader.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    toast('内容受保护，不支持复制或右键菜单', 'error');
  });
}

/**
 * 字数展示。
 * 剧本结算按字数谈价，所以十万以内给精确值（带千分位）；
 * 超过十万折成「万字」，免得一长串数字把弹窗顶开。
 */
function fmtChars(n) {
  const num = Math.max(0, Math.floor(Number(n) || 0));
  if (num >= 100000) {
    const wan = Math.round(num / 1000) / 10; // 保留 1 位小数，10.0 这种整数不带 .0
    return `${wan} 万字`;
  }
  return `${num.toLocaleString('zh-CN')} 字`;
}

/**
 * 只读阅读弹窗：原稿和稿件共用一套渲染（禁选中 + 水印 + 拦复制）。
 * metaHtml 是顶部那行标签，footerExtra 是额外的底部按钮。
 * chars 是全文字数（后端给），有值就在正文上方渲染一条统计条。
 */
function openReaderModal({ title, metaHtml, paragraphs, total, chars, shownChars, limit, truncated, footerExtra, onMount }) {
  const statHtml =
    chars == null
      ? ''
      : `<div class="reader-stat">
           <span class="reader-stat-dim">全文</span>
           <span class="reader-stat-num">${fmtChars(chars)}</span>
           <span class="reader-stat-dim">· ${Number(total) || 0} 段</span>
         </div>`;
  const body = `
    <div class="reader-meta">${metaHtml}</div>
    ${statHtml}
    ${truncated ? `<div class="notice" style="margin-bottom:12px">内容较长，只显示前 ${Number(limit) || 4000} 段（约 ${fmtChars(shownChars)}），完整内容请下载查看。</div>` : ''}
    <div class="reader" id="reader-scroll">
      ${(paragraphs || [])
        .map((t) => (String(t).trim() ? `<p>${esc(t)}</p>` : '<p class="rd-gap"></p>'))
        .join('')}
    </div>
  `;
  const footer = `<button class="btn" data-close>关闭</button>${footerExtra || ''}`;
  const wrap = openModal({ title, body, footer, wide: true });
  protectReader(wrap);
  if (onMount) onMount(wrap);
  return wrap;
}

/**
 * 认领前先在线看内容：把 docx 正文按段落渲染出来，不用下载、不用 Word。
 * 只读，不提供复制/下载按钮（原稿仍然只有管理员能下载）。
 */
async function openPreview(id) {
  let script;
  let preview;
  try {
    const [s, p] = await Promise.all([api(`/api/scripts/${id}`), api(`/api/scripts/${id}/preview`)]);
    script = s.script;
    preview = p;
  } catch (e) {
    return toast(e.message, 'error');
  }

  const metaHtml = `
    <span class="tag tag-outline">${esc(preview.type || '')}</span>
    <span class="tag tag-purple">${esc(preview.genre || '')}</span>
    ${script.phaseText ? `<span class="tag tag-phase">当前阶段：${esc(script.phaseText)}</span>` : ''}
    <span class="cell-muted">${esc(preview.fileName || '')}</span>
  `;

  const canClaim = !!(script.canClaim && state.user.role === 'writer');
  openReaderModal({
    title: `浏览剧本 · ${preview.title}`,
    metaHtml,
    paragraphs: preview.paragraphs,
    total: preview.total,
    chars: preview.chars,
    shownChars: preview.shownChars,
    limit: preview.limit,
    truncated: preview.truncated,
    footerExtra: canClaim ? `<button class="btn btn-primary" id="preview-claim">认领这个剧本</button>` : '',
    onMount: () => {
      if (!canClaim) return;
      $('#preview-claim').onclick = async () => {
        closeModal();
        await claimScript(id);
      };
    },
  });
}

/**
 * 在线浏览「稿件」（编剧交上来的那份），不用先下载。
 * 管理员审稿前先扫一眼正文；编剧也能回看自己交的版本。
 * opts.backLabel / opts.onBack：从「历史稿件」弹窗点进来时，给一个返回入口
 * （浏览用的是同一个弹窗容器，会把历史列表顶掉）。
 */
async function openSubmissionPreview(claimId, opts = {}) {
  let p;
  try {
    p = await api(`/api/submissions/${claimId}/preview`);
  } catch (e) {
    return toast(e.message, 'error');
  }

  const metaHtml = `
    <span class="tag tag-outline">${esc(p.writerName || '')}</span>
    <span class="tag tag-phase">${esc(p.phaseText || '-')}</span>
    <span class="tag tag-blue">V${p.version}</span>
    ${p.archived ? '<span class="tag tag-gray">已归档</span>' : ''}
    ${p.genre ? `<span class="tag tag-purple">${esc(p.genre)}</span>` : ''}
    <span class="cell-muted">${esc(p.fileName || '')}</span>
  `;

  openReaderModal({
    title: `浏览稿件 · ${p.title}`,
    metaHtml,
    paragraphs: p.paragraphs,
    total: p.total,
    chars: p.chars,
    shownChars: p.shownChars,
    limit: p.limit,
    truncated: p.truncated,
    footerExtra: `<button class="btn btn-primary" id="preview-download">下载这份稿件</button>${
      opts.backLabel ? `<button class="btn" id="preview-back">${esc(opts.backLabel)}</button>` : ''
    }`,
    onMount: () => {
      const back = $('#preview-back');
      if (back) back.onclick = () => opts.onBack && opts.onBack();
      const btn = $('#preview-download');
      if (!btn) return;
      btn.onclick = () => {
        const d = p.download || {};
        downloadScript(p.scriptId, d.type || 'submission', d.writerId, d.historyId);
      };
    },
  });
}

/* ------------------------------ 剧本弹窗 ------------------------------- */

function fileDropzoneHtml(idPrefix, hint) {
  return `
    <div class="dropzone" id="${idPrefix}-zone">
      <div class="dz-icon">
        <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 16V4M7.5 8.5 12 4l4.5 4.5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>
        </svg>
      </div>
      <div class="dz-main">点击上传或拖拽文件到此处，<b>支持 .docx / .doc</b></div>
      <div class="dz-sub">${hint || '单个文件不超过 60MB'}</div>
      <input type="file" id="${idPrefix}-file" accept=".docx,.doc" hidden />
    </div>
    <div id="${idPrefix}-file-preview" style="margin-top:10px"></div>
  `;
}

function bindDropzone(prefix, onPick) {
  const zone = $(`#${prefix}-zone`);
  const input = $(`#${prefix}-file`);
  zone.onclick = () => input.click();
  input.onchange = () => {
    if (input.files && input.files[0]) onPick(input.files[0]);
  };
  ['dragenter', 'dragover'].forEach((ev) =>
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.add('dragover');
    }),
  );
  ['dragleave', 'drop'].forEach((ev) =>
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.remove('dragover');
    }),
  );
  zone.addEventListener('drop', (e) => {
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) onPick(file);
  });
}

function showPickedFile(prefix, file) {
  $(`#${prefix}-file-preview`).innerHTML = `
    <div class="file-chip">
      <span class="fi">DOC</span>
      <span class="fname">${esc(file.name)}</span>
      <span class="fsize">${fmtSize(file.size)}</span>
    </div>`;
}

async function openScriptModal(id) {
  let script = null;
  if (id) {
    try {
      const data = await api(`/api/scripts/${id}`);
      script = data.script;
    } catch (e) {
      return toast(e.message, 'error');
    }
  }

  let pickedFile = null;
  const isEdit = !!script;
  const isWriter = state.user && state.user.role === 'writer';

  const body = `
    <div class="form-error" id="script-form-error" hidden></div>
    <div class="form-grid">
      <div class="form-item span2">
        <label>剧名<span class="req">*</span></label>
        <input class="input" id="s-title" placeholder="请输入剧名" value="${esc(script ? script.title : '')}" />
      </div>
      <div class="form-item">
        <label>类型</label>
        <select class="select" id="s-type">
          ${state.meta.types.map((t) => `<option value="${esc(t)}" ${script && script.type === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
        </select>
      </div>
      <div class="form-item">
        <label>题材</label>
        <select class="select" id="s-genre">
          <option value="" ${script && script.genre ? '' : 'selected'}>请选择题材</option>
          ${state.meta.genres.map((g) => `<option value="${esc(g)}" ${script && script.genre === g ? 'selected' : ''}>${esc(g)}</option>`).join('')}
        </select>
      </div>
      <div class="form-item">
        <label>标签 / CP</label>
        <input class="input" id="s-tags" placeholder="如：都市 / 甜宠" value="${esc(script ? script.tags : '')}" />
      </div>
      <div class="form-item">
        <label>认领人数上限</label>
        <input class="input" id="s-limit" type="number" min="1" max="20" value="${script ? script.claimLimit : 1}" />
        <div class="form-help">默认 1，即一本剧本只分配给一位编剧</div>
      </div>
      <div class="form-item span2">
        <label>备注</label>
        <textarea id="s-remark" placeholder="补充说明，例如交付时间、改编要求等">${esc(script ? script.remark : '')}</textarea>
      </div>
      ${
        // 原创剧本没有原稿，创意简介是唯一的判断依据，管理员可以顺手改错别字
        script && script.origin === 'original'
          ? `<div class="form-item span2">
              <label>创意简介</label>
              <textarea id="s-synopsis" maxlength="200" placeholder="原创剧本的创意简介">${esc(script.synopsis || '')}</textarea>
            </div>`
          : ''
      }
      <div class="form-item span2">
        <label>剧本文档${isEdit ? '' : '<span class="req">*</span>'}</label>
        ${
          isEdit && script.originalFile
            ? `<div class="file-chip" style="margin-bottom:10px">
                <span class="fi">DOC</span>
                <span class="fname">${esc(script.originalFile.originalName)}</span>
                <span class="fsize">${esc(script.originalFile.sizeText)}</span>
              </div>
              <div class="form-help" style="margin-bottom:10px">如需替换，请选择新的文件；不选则保留原文件。</div>`
            : ''
        }
        ${fileDropzoneHtml('s', isEdit ? '留空则保留原有文件' : '上传 docx 剧本文件，编剧认领后可下载')}
      </div>
    </div>
  `;

  const footer = `
    <button class="btn" data-close>取消</button>
    <button class="btn btn-primary" id="s-save">${isEdit ? '保存修改' : '确认上传'}</button>
  `;

  openModal({ title: isEdit ? '编辑剧本' : '新增剧本', body, footer, wide: true });

  bindDropzone('s', (file) => {
    pickedFile = file;
    showPickedFile('s', file);
  });

  $('#s-save').onclick = async () => {
    const err = $('#script-form-error');
    err.hidden = true;
    const title = $('#s-title').value.trim();
    if (!title) {
      err.textContent = '请填写剧名';
      err.hidden = false;
      return;
    }
    if (!isEdit && !pickedFile) {
      err.textContent = '请上传剧本文档（.docx）';
      err.hidden = false;
      return;
    }
    if (!$('#s-genre').value) {
      err.textContent = '请选择题材';
      err.hidden = false;
      return;
    }
    if (pickedFile && !/\.(docx|doc)$/i.test(pickedFile.name)) {
      err.textContent = '只支持 .docx / .doc 格式';
      err.hidden = false;
      return;
    }

    const form = new FormData();
    form.append('title', title);
    form.append('type', $('#s-type').value);
    form.append('genre', $('#s-genre').value);
    form.append('tags', $('#s-tags').value.trim());
    form.append('claimLimit', $('#s-limit').value);
    form.append('remark', $('#s-remark').value.trim());
    if ($('#s-synopsis')) form.append('synopsis', $('#s-synopsis').value.trim());
    if (pickedFile) form.append('file', pickedFile);

    const btn = $('#s-save');
    btn.disabled = true;
    btn.textContent = '提交中…';
    try {
      if (isEdit) {
        await api(`/api/scripts/${script.id}`, { method: 'PUT', form });
        toast('剧本信息已更新');
      } else {
        await api('/api/scripts', { method: 'POST', form });
        toast(
          isWriter
            ? '剧本已上传，进入「剧本大厅」待认领，你可以自己去认领'
            : '剧本上传成功',
        );
      }
      closeModal();
      // 编剧上传后不再自动归到自己名下，停在「我的剧本」会看不到，直接带去剧本大厅
      if (isWriter && !isEdit && state.route === 'mine') {
        navigate('hall');
      } else if (['scripts', 'hall', 'mine'].includes(state.route)) {
        loadScripts(state.route);
      }
      if (state.drawerId) openDrawer(state.drawerId, true);
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      btn.disabled = false;
      btn.textContent = isEdit ? '保存修改' : '确认上传';
    }
  };
}

/* -------------------------- 创建原创剧本（编剧） -------------------------- */

/**
 * 原创剧本 = 没有原稿的剧本。
 * 和「上传剧本」只差一件事：不上传文件，改填一段「创意简介」。
 * 创建完系统自动认领给创建者，直接进「策划案」阶段开始写。
 */
async function openOriginalModal() {
  const body = `
    <div class="form-error" id="original-form-error" hidden></div>
    <div class="form-grid">
      <div class="form-item span2">
        <label>剧名<span class="req">*</span></label>
        <input class="input" id="o-title" maxlength="60" placeholder="给你的原创剧本起个名字" />
      </div>
      <div class="form-item">
        <label>类型</label>
        <select class="select" id="o-type">
          ${state.meta.types.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}
        </select>
      </div>
      <div class="form-item">
        <label>题材</label>
        <select class="select" id="o-genre">
          <option value="" selected>请选择题材</option>
          ${state.meta.genres.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('')}
        </select>
      </div>
      <div class="form-item span2">
        <label>标签 / CP</label>
        <input class="input" id="o-tags" placeholder="如：都市 / 甜宠" />
      </div>
      <div class="form-item span2">
        <label>创意简介<span class="req">*</span></label>
        <textarea id="o-synopsis" maxlength="200" placeholder="一句话说清这个故事：主角是谁、遇到什么事、爽点在哪。管理员没有原稿可看，全靠这段判断。"></textarea>
        <div class="form-help">必填，最多 200 字。创建后会自动认领给你，进入「策划案」阶段。</div>
      </div>
    </div>
    <div class="form-note">
      <span class="fn-ico">i</span>
      <span>原创剧本没有原稿文件，所以不提供「下载原稿」和「调色板对比」。创建即自动认领，占 1 个「创作中」名额（同时最多 5 个）。</span>
    </div>
  `;

  const footer = `
    <button class="btn" data-close>取消</button>
    <button class="btn btn-primary" id="o-save">创建并开始写</button>
  `;

  openModal({ title: '创建原创剧本', body, footer, wide: true });

  const err = $('#original-form-error');
  const fail = (msg) => {
    err.textContent = msg;
    err.hidden = false;
  };

  $('#o-synopsis').addEventListener('input', (e) => {
    const left = 200 - e.target.value.length;
    const help = e.target.parentElement.querySelector('.form-help');
    if (help) help.textContent = `必填，最多 200 字，还可以写 ${left} 字`;
  });

  // 用户一动手就把上一次的报错收起来，避免「已经改了题材，红色提示还挂着」
  ['#o-title', '#o-genre', '#o-synopsis'].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener('input', () => {
      err.hidden = true;
    });
    el.addEventListener('change', () => {
      err.hidden = true;
    });
  });

  $('#o-save').onclick = async () => {
    err.hidden = true;
    const title = $('#o-title').value.trim();
    const synopsis = $('#o-synopsis').value.trim();
    const genre = $('#o-genre').value;
    if (!title) return fail('请填写剧名');
    if (!genre) return fail('请选择题材');
    if (!synopsis) return fail('请填写创意简介（原创剧本没有原稿，管理员靠它了解故事）');
    if (synopsis.length > 200) return fail('创意简介最多 200 字');

    const btn = $('#o-save');
    btn.disabled = true;
    btn.textContent = '创建中…';
    try {
      const d = await api('/api/scripts/original', {
        method: 'POST',
        body: {
          title,
          type: $('#o-type').value,
          genre,
          tags: $('#o-tags').value.trim(),
          synopsis,
        },
      });
      closeModal();
      toast('原创剧本已创建，已自动认领给你，可以开始交策划案了');
      // 创建后就在自己名下，直接带去「我的剧本」
      if (state.route !== 'mine') navigate('mine');
      else loadScripts('mine');
      if (d && d.script) openDrawer(d.script.id, true);
    } catch (e) {
      fail(e.message);
      btn.disabled = false;
      btn.textContent = '创建并开始写';
    }
  };
}

/* ---------------------------- 批量上传剧本 ---------------------------- */

// 一次最多选多少个文件（与服务端 BATCH_UPLOAD_LIMIT 保持一致）
const BATCH_LIMIT = 200;
// 200 个文件塞进一个请求体积太大、也容易超时，所以拆成多批串行发送。
// 每批同时受「文件数」和「总体积」两道限制，避免大文件把反向代理撑爆。
const BATCH_MAX_FILES = 20;
const BATCH_MAX_BYTES = 80 * 1024 * 1024;

function planBatches(files) {
  const out = [];
  let cur = [];
  let curSize = 0;
  files.forEach((f) => {
    if (cur.length && (cur.length >= BATCH_MAX_FILES || curSize + f.size > BATCH_MAX_BYTES)) {
      out.push(cur);
      cur = [];
      curSize = 0;
    }
    cur.push(f);
    curSize += f.size;
  });
  if (cur.length) out.push(cur);
  return out;
}

function openBatchUploadModal() {
  const isAdmin = state.user.role === 'admin';
  let picked = [];

  const body = `
    <div class="form-error" id="batch-error" hidden></div>
    <div class="form-grid">
      <div class="form-item">
        <label>类型</label>
        <select class="select" id="b-type">
          ${state.meta.types.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}
        </select>
      </div>
      <div class="form-item">
        <label>题材</label>
        <select class="select" id="b-genre">
          <option value="" selected>请选择题材</option>
          ${state.meta.genres.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('')}
        </select>
      </div>
      <div class="form-item span2">
        <label>标签 / CP</label>
        <input class="input" id="b-tags" placeholder="可留空，上传后再单独编辑" />
        <div class="form-help">剧名直接取文件名（去掉 .docx），认领上限统一为 1；上传后进入「待认领」，不会自动归到上传人名下</div>
      </div>
      <div class="form-item span2">
        <label>剧本文件<span class="req">*</span></label>
        <div class="dropzone" id="b-zone">
          <div class="dz-icon">
            <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 16V4M7.5 8.5 12 4l4.5 4.5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>
            </svg>
          </div>
          <div class="dz-main">点击选择或拖拽多个文件，<b>支持 .docx / .doc</b></div>
          <div class="dz-sub">一次最多 ${BATCH_LIMIT} 个，单个不超过 60MB${
            isAdmin ? '' : '；你最多同时持有 5 个创作中的剧本'
          }</div>
          <input type="file" id="b-file" accept=".docx,.doc" multiple hidden />
        </div>
      </div>
      <div class="form-item span2">
        <div class="batch-sum" id="b-sum" hidden></div>
        <div id="b-list" class="batch-list"></div>
      </div>
    </div>
  `;

  const wrap = openModal({
    title: '批量上传剧本',
    body,
    footer: `<button class="btn" data-close>取消</button>
             <button class="btn btn-primary" id="b-save" disabled>开始上传</button>`,
    wide: true,
  });

  const zone = wrap.querySelector('#b-zone');
  const input = wrap.querySelector('#b-file');
  const listEl = wrap.querySelector('#b-list');
  const sumEl = wrap.querySelector('#b-sum');
  const saveBtn = wrap.querySelector('#b-save');
  const errEl = wrap.querySelector('#batch-error');

  const renderList = () => {
    const totalSize = picked.reduce((sum, f) => sum + f.size, 0);
    const batchCount = picked.length ? planBatches(picked).length : 0;

    if (picked.length) {
      sumEl.hidden = false;
      sumEl.innerHTML = `已选 <b>${picked.length}</b> / ${BATCH_LIMIT} 个 · 合计 ${fmtSize(totalSize)}${
        batchCount > 1 ? ` · 将分 ${batchCount} 批上传` : ''
      }`;
    } else {
      sumEl.hidden = true;
      sumEl.innerHTML = '';
    }

    listEl.innerHTML = picked.length
      ? picked
          .map(
            (f, i) => `<div class="batch-item">
              <span class="fi">DOC</span>
              <span class="bi-name" title="${esc(f.name)}">${esc(f.name)}</span>
              <span class="bi-title">→ ${esc(f.name.replace(/\.(docx|doc)$/i, ''))}</span>
              <span class="bi-size">${fmtSize(f.size)}</span>
              <button class="bi-del" data-del="${i}" title="移除">×</button>
            </div>`,
          )
          .join('')
      : '<div class="batch-empty">还没有选择文件</div>';
    saveBtn.disabled = !picked.length;
    saveBtn.textContent = picked.length ? `上传 ${picked.length} 个剧本` : '开始上传';
  };

  const addFiles = (fileList) => {
    const all = Array.from(fileList);
    const incoming = all.filter((f) => /\.(docx|doc)$/i.test(f.name));
    const badType = all.length - incoming.length;
    const seen = new Set(picked.map((f) => f.name));
    let overflow = 0;

    incoming.forEach((f) => {
      if (seen.has(f.name)) return;
      if (picked.length >= BATCH_LIMIT) {
        overflow += 1;
        return;
      }
      picked.push(f);
      seen.add(f.name);
    });

    errEl.hidden = true;
    if (overflow) {
      errEl.textContent = `一次最多 ${BATCH_LIMIT} 个文件，已忽略多出的 ${overflow} 个`;
      errEl.hidden = false;
    } else if (badType > 0) {
      errEl.textContent = `已忽略 ${badType} 个非 .docx / .doc 文件`;
      errEl.hidden = false;
    }
    renderList();
  };

  zone.onclick = () => input.click();
  input.onchange = () => addFiles(input.files);
  ['dragenter', 'dragover'].forEach((ev) =>
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.add('dragover');
    }),
  );
  ['dragleave', 'drop'].forEach((ev) =>
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.remove('dragover');
    }),
  );
  zone.addEventListener('drop', (e) => {
    if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
  });

  listEl.onclick = (e) => {
    const del = e.target.closest('[data-del]');
    if (!del) return;
    picked.splice(Number(del.dataset.del), 1);
    renderList();
  };

  renderList();

  saveBtn.onclick = async () => {
    if (!picked.length) return;
    errEl.hidden = true;
    saveBtn.disabled = true;

    const type = wrap.querySelector('#b-type').value;
    const genre = wrap.querySelector('#b-genre').value;
    const tags = wrap.querySelector('#b-tags').value.trim();

    if (!genre) {
      errEl.textContent = '请选择题材';
      errEl.hidden = false;
      saveBtn.disabled = false;
      return;
    }

    // 拆批串行发送：单批体积可控，失败也只影响这一批
    const batches = planBatches(picked);

    const created = [];
    const failed = [];
    let sent = 0;

    for (let i = 0; i < batches.length; i += 1) {
      saveBtn.textContent =
        batches.length > 1
          ? `上传中… ${sent}/${picked.length}（第 ${i + 1}/${batches.length} 批）`
          : '上传中…';
      const form = new FormData();
      form.append('type', type);
      form.append('genre', genre);
      form.append('tags', tags);
      batches[i].forEach((f) => form.append('files', f));
      try {
        const res = await api('/api/scripts/batch', { method: 'POST', form });
        created.push(...res.created);
        failed.push(...res.failed);
      } catch (e) {
        // 这一批整体失败（例如某个文件超过 60MB），逐个记下来，继续传后面的批次
        batches[i].forEach((f) => failed.push({ name: f.name, reason: e.message }));
      }
      sent += batches[i].length;
    }

    if (!created.length) {
      // 一个都没成功：留在弹窗里让用户重试
      errEl.textContent = failed.length ? failed[0].reason : '上传失败，请重试';
      errEl.hidden = false;
      saveBtn.disabled = false;
      renderList();
      return;
    }

    closeModal();
    const isWriter = state.user && state.user.role === 'writer';
    toast(
      failed.length
        ? `成功上传 ${created.length} 个，${failed.length} 个未通过（如：${failed[0].reason}）`
        : `成功上传 ${created.length} 个剧本${isWriter ? '，已进入「剧本大厅」待认领' : ''}`,
      failed.length ? 'error' : 'success',
    );
    if (isWriter && state.route === 'mine') {
      navigate('hall');
    } else if (['scripts', 'hall', 'mine'].includes(state.route)) {
      loadScripts(state.route);
    }
  };
}

async function openSubmitModal(id) {
  let script;
  try {
    const data = await api(`/api/scripts/${id}`);
    script = data.script;
  } catch (e) {
    return toast(e.message, 'error');
  }
  if (!script.myClaim) return toast('请先认领该剧本', 'error');
  if (script.myClaim.stage === 'sold') return toast('该剧本已售出，不能再提交新版本', 'error');

  let pickedFile = null;
  const prev = script.myClaim.submission;
  const phaseText = script.myClaim.phaseText || PHASE_TEXT.plan;
  const nextText = script.myClaim.nextPhaseText || '';
  const isFinalPhase = script.myClaim.phase === LAST_PHASE;
  const isApproved = script.myClaim.stage === 'approved';

  const body = `
    <div class="notice">
      ${
        isApproved
          ? `《${esc(script.title)}》完本已通过${
              prev ? `（当前 V${prev.version}）` : ''
            }，可以继续上传新版本。提交后会标记为「新版本待复核」，不影响已通过的结论。`
          : `正在提交《${esc(script.title)}》的「${esc(phaseText)}」${
              prev ? `，当前 V${prev.version}（${esc(prev.originalName)}）` : '，本次为首次提交'
            }。审核通过后会进入${nextText ? `「${esc(nextText)}」` : '「已通过」'}，驳回则留在「${esc(
              phaseText,
            )}」继续修改。`
      }
    </div>
    <div class="form-error" id="sub-error" hidden></div>
    <div class="form-item" style="margin-bottom:14px">
      <label>${esc(phaseText)}稿件<span class="req">*</span></label>
      ${fileDropzoneHtml('sub', '仅支持 .docx / .doc，单个文件不超过 60MB')}
    </div>
    <div class="form-item">
      <label>交稿说明</label>
      <textarea id="sub-note" placeholder="可填写本版修改说明，便于管理员审核">${prev ? esc(prev.note) : ''}</textarea>
    </div>
  `;

  openModal({
    title: isApproved ? '继续上传后续内容' : `提交${phaseText}${isFinalPhase ? '' : ''}`,
    body,
    footer: `<button class="btn" data-close>取消</button>
             <button class="btn btn-primary" id="sub-save">确认交稿</button>`,
  });

  bindDropzone('sub', (file) => {
    pickedFile = file;
    showPickedFile('sub', file);
  });

  $('#sub-save').onclick = async () => {
    const err = $('#sub-error');
    err.hidden = true;
    if (!pickedFile) {
      err.textContent = '请选择要上传的剧本文件';
      err.hidden = false;
      return;
    }
    if (!/\.(docx|doc)$/i.test(pickedFile.name)) {
      err.textContent = '只支持 .docx / .doc 格式';
      err.hidden = false;
      return;
    }
    const form = new FormData();
    form.append('file', pickedFile);
    form.append('note', $('#sub-note').value.trim());
    const btn = $('#sub-save');
    btn.disabled = true;
    btn.textContent = '上传中…';
    try {
      await api(`/api/scripts/${id}/submit`, { method: 'POST', form });
      toast(
        isApproved
          ? '已上传新版本，等管理员复核'
          : `已提交「${phaseText}」，等管理员审核`,
      );
      closeModal();
      loadScripts(state.route);
      if (state.drawerId) openDrawer(state.drawerId, true);
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      btn.disabled = false;
      btn.textContent = '确认交稿';
    }
  };
}

/* ------------------------------ 详情抽屉 ------------------------------- */

async function openDrawer(id, silent) {
  let script;
  try {
    const data = await api(`/api/scripts/${id}`);
    script = data.script;
  } catch (e) {
    return toast(e.message, 'error');
  }
  state.drawerId = id;
  closeDrawer();

  const isAdmin = state.user.role === 'admin';
  const st = STATUS_TAG[script.status] || STATUS_TAG.open;

  const phaseSteps = (c) => {
    const cur = PHASE_KEYS.indexOf(c.phase);
    const done = c.stage === 'approved' || c.stage === 'sold';
    return `<div class="phase-steps">
      ${PHASES.map((p, i) => {
        const state = done || i < cur ? 'done' : i === cur ? 'current' : '';
        return `<span class="ps ${state}" title="${esc(p.desc)}">${esc(p.text)}</span>`;
      }).join('<i class="ps-line"></i>')}
    </div>`;
  };

  const historyHtml = (c) =>
    (c.phasesDone || []).length
      ? `<div class="ci-history">
          ${c.phasesDone
            .map(
              (h) => `<div class="ci-hrow">
                <span class="tag tag-green">${esc(h.phaseText)}</span>
                <span class="ci-htext">已通过 · ${fmtDate(h.approvedAt)}${h.reviewedByName ? ` · ${esc(h.reviewedByName)}` : ''}</span>
                ${
                  isAdmin || c.writerId === state.user.id
                    ? `<button class="btn-link" data-preview-sub="${esc(h.id || `${c.id}-${h.phase}`)}">浏览</button>
                       <button class="btn-link" data-dl-phase="${c.writerId}" data-history="${esc(
                         h.id || `${c.id}-${h.phase}`,
                       )}">下载</button>`
                    : ''
                }
              </div>`,
            )
            .join('')}
        </div>`
      : '';

  const claimsHtml = script.claims.length
    ? script.claims
        .map((c) => {
          const isMe = c.writerId === state.user.id;
          const cst = STATUS_TAG[c.stage] || STATUS_TAG.writing;
          const canReview =
            isAdmin && c.submission && (c.stage === 'pending' || c.stage === 'rejected' || c.needsReview);
          const canSell = isAdmin && c.stage === 'approved';
          if (canReview || canSell) indexClaimForReview(c.id, c.phase);
          return `<div class="claim-item">
            <div class="ci-head">
              <span class="avatar" style="width:24px;height:24px;font-size:11px">${esc(c.writerName.slice(0, 1))}</span>
              <span class="ci-name">${esc(c.writerName)}</span>
              ${isMe ? '<span class="tag tag-blue">我</span>' : ''}
              <span class="tag ${cst.cls}">${cst.text}</span>
              ${c.needsReview ? `<span class="tag tag-orange">新版本待复核</span>` : ''}
            </div>
            ${phaseSteps(c)}
            <div class="ci-meta">
              <span>认领于 ${fmtDate(c.claimedAt)}</span>
              ${c.submittedAt ? `<span>·</span><span>交稿于 ${fmtDate(c.submittedAt)}</span>` : ''}
              ${c.transferredFrom ? `<span>·</span><span>原编剧 ${esc(c.transferredFrom.name)}（账号已注销）</span>` : ''}
            </div>
            ${
              c.review && c.review.comment
                ? `<div class="ci-meta" style="margin-top:6px;color:${c.review.status === 'rejected' ? '#d4380d' : '#86909c'}">
                    ${c.review.status === 'rejected' ? '驳回原因' : '审核备注'}：${esc(c.review.comment)}
                  </div>`
                : ''
            }
            ${
              c.submission
                ? `<div class="ci-file">
                    <span class="fi" style="width:26px;height:26px;border-radius:4px;background:#e8f3ff;color:#1677ff;display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:600">DOC</span>
                    <span class="fname" title="${esc(c.submission.originalName)}">${esc(c.submission.originalName)}</span>
                    <span class="fsize" style="color:#86909c;font-size:11px">${esc(c.phaseText)} · V${c.submission.version} · ${esc(c.submission.sizeText)}</span>
                  </div>
                  ${c.submission.note ? `<div class="ci-meta" style="margin-top:6px">说明：${esc(c.submission.note)}</div>` : ''}
                  <div class="ci-actions">
                    ${
                      isAdmin || isMe
                        ? `${
                            // 原创剧本没有原稿，没得对比
                            script.originalFile
                              ? `<button class="btn-link" data-compare="${c.writerId}">对比原稿</button>`
                              : ''
                          }
                           <button class="btn-link" data-preview-sub="${esc(c.id)}">浏览稿件</button>
                           <button class="btn-link" data-dl="${c.writerId}">下载稿件</button>`
                        : ''
                    }
                    ${
                      canReview
                        ? `<button class="btn-link" data-review="approve" data-rv="${c.id}">通过</button>
                           <button class="btn-link danger" data-review="reject" data-rv="${c.id}">驳回</button>`
                        : ''
                    }
                    ${canSell ? `<button class="btn-link sold" data-review="sold" data-rv="${c.id}">标记已售</button>` : ''}
                    ${
                      isAdmin && c.canRemove
                        ? `<button class="btn-link danger" data-release="${c.writerId}">移除认领</button>`
                        : isMe && c.stage !== 'sold'
                          ? `<button class="btn-link" data-submit="${script.id}">${
                              c.stage === 'approved' ? '继续上传' : '重新交稿'
                            }</button>`
                          : ''
                    }
                    ${
                      isMe && c.canRelease
                        ? `<button class="btn-link danger" data-unclaim="${c.id}">${
                            c.stage === 'rejected' ? '放弃' : '取消认领'
                          }</button>`
                        : ''
                    }
                  </div>`
                : `<div class="ci-actions">
                    ${
                      isAdmin && c.canRemove
                        ? `<button class="btn-link danger" data-release="${c.writerId}">移除认领</button>`
                        : ''
                    }
                    ${
                      isMe
                        ? `<button class="btn-link" data-submit="${script.id}">上传${esc(c.phaseText)}</button>
                           ${
                             c.canRelease
                               ? `<button class="btn-link danger" data-unclaim="${c.id}">取消认领</button>`
                               : ''
                           }`
                        : ''
                    }
                  </div>`
            }
            ${historyHtml(c)}
          </div>`;
        })
        .join('')
    : `<div class="empty" style="padding:24px 0"><p>还没有编剧认领该剧本</p></div>`;

  const drawer = document.createElement('div');
  drawer.innerHTML = `
    <div class="drawer-overlay" data-close-drawer></div>
    <aside class="drawer" role="dialog" aria-label="剧本详情">
      <div class="drawer-head">
        <div>
          <h3>${esc(script.title)}</h3>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
            <span class="tag ${st.cls}">${st.text}</span>
            ${script.phaseText ? `<span class="tag tag-phase">${esc(script.phaseText)}</span>` : ''}
            ${script.origin === 'original' ? '<span class="tag tag-original" style="margin-left:0">原创</span>' : ''}
            <span class="tag tag-outline">${esc(script.type)}</span>
            <span class="tag tag-purple">${esc(script.genre)}</span>
          </div>
        </div>
        <button class="modal-close" data-close-drawer>×</button>
      </div>
      <div class="drawer-body">
        <dl class="kv-grid">
          <dt>标签 / CP</dt><dd>${esc(script.tags) || '-'}</dd>
          <dt>认领情况</dt><dd>${script.claimCount} / ${script.claimLimit} 人</dd>
          <dt>更新时间</dt><dd>${fmtDate(script.statusUpdatedAt)}<span class="cell-muted">（进入「${esc(st.text)}」的时间）</span></dd>
          <dt>备注</dt><dd>${esc(script.remark) || '-'}</dd>
        </dl>

        ${
          // 原创剧本没有原稿，创意简介就是管理员唯一的判断依据
          script.origin === 'original'
            ? `<div class="section-title">创意简介</div>
               <div class="synopsis-box">${esc(script.synopsis) || '<span class="cell-muted">编剧没有填写</span>'}</div>`
            : ''
        }

        <div class="section-title">原始剧本</div>
        ${
          script.originalFile
            ? `<div class="claim-item" style="background:#fff">
                <div class="ci-file" style="margin-top:0;border:0;background:#fafbfc">
                  <span class="fi" style="width:26px;height:26px;border-radius:4px;background:#e8f3ff;color:#1677ff;display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:600">DOC</span>
                  <span class="fname">${esc(script.originalFile.originalName)}</span>
                  <span class="fsize" style="color:#86909c;font-size:11px">${esc(script.originalFile.sizeText)}</span>
                </div>
                <div class="ci-actions">
                  <button class="btn-link" data-preview="${script.id}">浏览剧本</button>
                  ${
                    // 原稿下载入口：管理员常驻；编剧只有认领了这本才给（没认领只能在线浏览）
                    isAdmin || (FEATURE.writerOriginalDownload && script.myClaim)
                      ? `<button class="btn-link" data-dl-original="${script.id}">下载原稿</button>`
                      : ''
                  }
                  ${
                    !isAdmin && !script.myClaim
                      ? '<span class="cell-muted" style="font-size:11px">未认领，只能在线浏览</span>'
                      : ''
                  }
                  <span class="cell-muted" style="font-size:11px">上传于 ${fmtDate(script.originalFile.uploadedAt)}</span>
                </div>
              </div>`
            : script.origin === 'original'
              ? '<div class="notice" style="background:#f6f3ff;border-color:#ddd0fb;color:#6d3fc4">这是编剧创建的原创剧本，没有原稿文件。稿件从下方的「认领记录」里下载。</div>'
              : '<div class="notice" style="background:#fffbe6;border-color:#ffe58f;color:#ad6800">该剧本尚未上传文档文件</div>'
        }

        <div class="section-title" style="margin-top:20px">认领记录 <span class="hint" style="font-weight:400;color:#86909c;font-size:12px">${script.claimCount}/${script.claimLimit}</span></div>
        ${claimsHtml}
      </div>
      <div class="drawer-foot">
        ${isAdmin ? `<button class="btn" data-edit="${script.id}">编辑剧本</button>` : ''}
        ${
          !isAdmin && script.canClaim
            ? `<button class="btn btn-primary" data-claim="${script.id}">立即认领</button>`
            : !isAdmin && script.myClaim
              ? `<button class="btn btn-primary" data-submit="${script.id}">${
                  script.myClaim.stage === 'sold'
                    ? '已售出'
                    : script.myClaim.stage === 'approved'
                      ? '继续上传'
                      : script.myClaim.submission
                        ? '重新交稿'
                        : `提交${script.myClaim.phaseText || '稿件'}`
                }</button>`
              : ''
        }
        <button class="btn" data-close-drawer>关闭</button>
      </div>
    </aside>
  `;

  $('#modal-root').appendChild(drawer);
  document.body.style.overflow = 'hidden';

  drawer.addEventListener('click', async (e) => {
    const t = e.target;
    if (t.closest('[data-close-drawer]')) return closeDrawer();
    const cmp = t.closest('[data-compare]');
    if (cmp) return openCompare(script.id, cmp.dataset.compare);
    const dl = t.closest('[data-dl]');
    if (dl) return downloadScript(script.id, 'submission', dl.dataset.dl);
    const dlo = t.closest('[data-dl-original]');
    if (dlo) return downloadScript(script.id, 'original');
    const prevBtn = t.closest('[data-preview]');
    if (prevBtn) return openPreview(prevBtn.dataset.preview);
    const prevSub = t.closest('[data-preview-sub]');
    if (prevSub) return openSubmissionPreview(prevSub.dataset.previewSub);
    const dlPhase = t.closest('[data-dl-phase]');
    if (dlPhase) {
      return downloadScript(
        script.id,
        'phase',
        dlPhase.dataset.dlPhase,
        dlPhase.dataset.history,
      );
    }

    const rv = t.closest('[data-review]');
    if (rv) {
      const action = rv.dataset.review;
      const claimId = rv.dataset.rv;
      const refresh = () => {
        openDrawer(script.id, true);
        if (['scripts', 'hall', 'mine'].includes(state.route)) loadScripts(state.route);
      };
      if (action === 'reset') {
        const ok = await confirmDialog({
          title: '撤销审核结论',
          text: '撤销后该稿件会回到「待审核」，可以重新审阅。确定继续吗？',
          confirmText: '确定撤销',
        });
        if (!ok) return;
        return reviewSubmission(claimId, 'reset', '', refresh);
      }
      return openReviewModal(claimId, action, refresh, claimReviewInfo(claimId));
    }

    const unclaim = t.closest('[data-unclaim]');
    if (unclaim) {
      const target = script.claims.find((x) => String(x.id) === String(unclaim.dataset.unclaim));
      const rejected = target && target.stage === 'rejected';
      const ok = await confirmDialog({
        title: rejected ? '放弃剧本' : '取消认领',
        text: rejected
          ? `确定要放弃《${script.title}》吗？放弃后剧本会重新回到「待认领」，其他编剧可以认领。已交的稿件会留档，不会丢失。`
          : `确定要取消认领《${script.title}》吗？取消后剧本会重新回到「待认领」，其他编剧可以认领，你也可以再领回来。`,
        confirmText: rejected ? '放弃' : '取消认领',
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`/api/scripts/${script.id}/release`, { method: 'POST' });
        toast(rejected ? '已放弃该剧本，剧本已重新释放' : '已取消认领，剧本已重新释放');
        closeDrawer();
        if (['scripts', 'hall', 'mine'].includes(state.route)) loadScripts(state.route);
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    const release = t.closest('[data-release]');
    if (release) {
      const ok = await confirmDialog({
        title: '移除认领',
        text: '确定移除该编剧的认领记录吗？移除后剧本回到「待认领」，已交的稿件会归档留底，不会被删除。',
        confirmText: '移除',
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`/api/scripts/${script.id}/release`, {
          method: 'POST',
          body: { writerId: release.dataset.release },
        });
        toast('已移除认领');
        openDrawer(script.id, true);
        if (['scripts', 'hall', 'mine'].includes(state.route)) loadScripts(state.route);
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    const edit = t.closest('[data-edit]');
    if (edit) return openScriptModal(edit.dataset.edit);
    const claim = t.closest('[data-claim]');
    if (claim) {
      try {
        await api(`/api/scripts/${script.id}/claim`, { method: 'POST' });
        toast('认领成功，可在「我的剧本」中查看');
        closeDrawer();
        loadScripts(state.route);
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    const submit = t.closest('[data-submit]');
    if (submit) return openSubmitModal(script.id);
  });
}

function closeDrawer() {
  const overlay = $('.drawer-overlay');
  const drawer = $('.drawer');
  if (overlay) overlay.remove();
  if (drawer) drawer.remove();
  state.drawerId = null;
  if (!$('#modal-root').children.length) document.body.style.overflow = '';
}

/* ------------------------------ 交稿记录 ------------------------------- */

/** 把 blob 存成本地文件（a[download] 触发） */
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** 从 Content-Disposition 里取文件名（后端同时给了 filename* 和 filename） */
function fileNameFromHeader(cd, fallback) {
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd || '');
  if (star) return decodeURIComponent(star[1]);
  const plain = /filename="?([^";]+)"?/i.exec(cd || '');
  return plain ? plain[1] : fallback;
}

/**
 * 单条稿件下载（走 fetch 而不是 a[href]）。
 * 走 fetch 的原因：要确认服务端真的返回了文件，才把这一行标成「已下载」；
 * 用 <a href> 拿不到成功/失败信号，失败时会把行标错。
 */
async function downloadSubmissionTracked(scriptId, writerId, onDone) {
  const url = `/api/scripts/${scriptId}/download?type=submission&writerId=${encodeURIComponent(writerId)}`;
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) {
      let msg = `下载失败（${res.status}）`;
      try {
        const d = await res.json();
        if (d && d.error) msg = d.error;
      } catch {
        /* 非 JSON 响应 */
      }
      throw new Error(msg);
    }
    const blob = await res.blob();
    saveBlob(blob, fileNameFromHeader(res.headers.get('Content-Disposition'), '稿件.docx'));
    if (onDone) onDone();
  } catch (e) {
    toast(e.message, 'error');
  }
}

/** 把选中的稿件打包下载（后端用自研 zip 打包） */
async function downloadSubmissionsZip(claimIds) {
  const res = await fetch('/api/submissions/batch-download', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claimIds }),
  });
  if (!res.ok) {
    let msg = `打包下载失败（${res.status}）`;
    try {
      const d = await res.json();
      if (d && d.error) msg = d.error;
    } catch {
      /* 忽略非 JSON 响应 */
    }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const name = fileNameFromHeader(res.headers.get('Content-Disposition'), '剧本交稿.zip');
  // 后端回传「真的打进了 zip」的 claimId，前端据此把这几行标成已下载
  const packedHeader = res.headers.get('X-Packed-Ids') || '';
  const packedIds = packedHeader
    ? decodeURIComponent(packedHeader).split(',').filter(Boolean)
    : [];
  saveBlob(blob, name);
  return { name, packedIds };
}

const todayKey = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

function shiftDayKey(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 交稿记录的「下载状态」单元格内容 */
function downloadCellHtml(r) {
  // 归档行不参与下载状态（操作列已经标了「已归档」），这里给个占位
  if (r.archived) return '<span class="cell-muted">-</span>';
  if (!r.downloaded) return '<span class="tag tag-orange">未下载</span>';
  const tip = r.downloadedByName
    ? `${r.downloadedByName} 于 ${fmtDate(r.downloadedAt)} 下载`
    : '已下载';
  return `<span class="tag tag-gray" title="${esc(tip)}">已下载</span>`;
}

/**
 * 「历史稿件」弹窗。
 * 列表里一个「剧本 + 编剧」只留最后一版，更早的阶段归档 / 旧版本都在这里，
 * 能直接在线浏览、下载当时那一版。
 */
function openSubmissionHistory(row) {
  const list = row.history || [];
  const itemHtml = (h) => {
    const st = STATUS_TAG[h.stage] || STATUS_TAG.pending;
    return `<tr>
      <td><span class="tag tag-phase">${esc(h.phaseText || '-')}</span></td>
      <td><span class="tag tag-outline">V${h.version}</span></td>
      <td><span class="cell-ellipsis link-cell" style="max-width:220px" data-preview-sub="${esc(
        h.claimId,
      )}" title="${esc(h.fileName)}（点击在线浏览）">${esc(h.fileName)}</span></td>
      <td class="cell-muted">${esc(h.sizeText)}</td>
      <td class="cell-muted">${fmtDate(h.submittedAt)}</td>
      <td><span class="tag ${st.cls}">${st.text}</span></td>
      <td><span class="cell-ellipsis" style="max-width:130px" title="${esc(
        h.reviewComment || '',
      )}">${h.reviewComment ? esc(h.reviewComment) : '<span class="cell-muted">-</span>'}</span></td>
      <td><div class="row-actions">
        <button class="btn-link" data-preview-sub="${esc(h.claimId)}">浏览</button>
        <button class="btn-link" data-download="${esc(h.scriptId)}" data-writer="${esc(
          h.writerId,
        )}" data-claim-id="${esc(h.claimId)}">下载</button>
      </div></td>
    </tr>`;
  };

  const wrap = openModal({
    title: '历史稿件',
    xwide: true,
    body: `<div class="sh-head">《${esc(row.title)}》 · ${esc(row.writerName)} 一共交过 ${
      list.length + 1
    } 份稿件，列表里只显示最后一版（${esc(row.phaseText || '-')} V${
      row.version
    }），下面是更早的 ${list.length} 份。</div>
      <div class="table-scroll"><table class="data sh-table">
        <thead><tr>
          <th style="width:70px">阶段</th><th style="width:52px">版本</th><th>稿件文件</th>
          <th style="width:76px">大小</th><th style="width:132px">提交时间</th>
          <th style="width:74px">审核</th><th style="width:130px">备注</th><th style="width:96px">操作</th>
        </tr></thead>
        <tbody>${list.map(itemHtml).join('')}</tbody>
      </table></div>`,
    footer: '<button class="btn" data-close>关闭</button>',
  });

  wrap.querySelector('.modal-body').onclick = (e) => {
    const pv = e.target.closest('[data-preview-sub]');
    if (pv) {
      // 浏览会顶掉当前弹窗，给个「返回历史稿件」，免得看一份就回不去了
      return openSubmissionPreview(pv.dataset.previewSub, {
        backLabel: '返回历史稿件',
        onBack: () => openSubmissionHistory(row),
      });
    }
    const dl = e.target.closest('[data-download]');
    if (dl) {
      return downloadScript(dl.dataset.download, 'phase', dl.dataset.writer, dl.dataset.claimId);
    }
  };
  return wrap;
}

/**
 * 三个入口共用一张表，只是默认筛选不同：
 *   交稿记录  → 全部（不再默认只看「待审核 + 未下载」，容易误以为稿子丢了）
 *   未下载    → 下载状态 = 未下载
 *   待审核    → 审核状态 = 待审核
 */
const SUB_VIEWS = {
  submissions: { stage: '', dl: '' },
  'submissions-undl': { stage: '', dl: 'undownloaded' },
  'submissions-pending': { stage: 'pending', dl: '' },
};

async function renderSubmissions(route = state.route) {
  const content = $('#content');
  const writers = state.meta.writers || [];
  const view = SUB_VIEWS[route] || SUB_VIEWS.submissions;
  const opt = (val, label) =>
    `<option value="${val}"${view.stage === val ? ' selected' : ''}>${label}</option>`;
  const dlOpt = (val, label) =>
    `<option value="${val}"${view.dl === val ? ' selected' : ''}>${label}</option>`;
  content.innerHTML = `<div class="filter-bar">
      <select class="select" id="sub-writer" style="width:132px">
        <option value="">全部编剧</option>
        ${writers
          .map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`)
          .join('')}
      </select>
      <span class="range-group">
        <input class="input" type="date" id="sub-from" style="width:142px" title="提交日期起" />
        <span class="range-sep">至</span>
        <input class="input" type="date" id="sub-to" style="width:142px" title="提交日期止" />
      </span>
      <span class="quick-range">
        <button class="chip" data-range="today">今天</button>
        <button class="chip" data-range="7">近 7 天</button>
        <button class="chip" data-range="month">本月</button>
        <button class="chip" data-range="all">全部</button>
      </span>
      <input class="input" id="sub-keyword" style="width:180px" placeholder="搜索剧名 / 编剧" />
      <select class="select" id="sub-phase">
        <option value="">全部阶段</option>
        ${PHASES.map((p) => `<option value="${p.key}">${esc(p.text)}</option>`).join('')}
      </select>
      <select class="select" id="sub-stage" title="按审核状态筛选">
        ${opt('', '全部状态')}
        ${opt('pending', '待审核')}
        ${opt('approved', '已通过')}
        ${opt('rejected', '已驳回')}
        ${opt('sold', '已售')}
      </select>
      <select class="select" id="sub-dl" title="按管理员是否下载过筛选">
        ${dlOpt('', '全部下载状态')}
        ${dlOpt('undownloaded', '未下载')}
        ${dlOpt('downloaded', '已下载')}
      </select>
      <label class="chk-inline"><input type="checkbox" id="sub-recheck" /> 只看待复核</label>
      <span class="spacer"></span>
      <button class="btn btn-primary" id="sub-batch" disabled>批量下载</button>
    </div>
    <div class="table-card"><div class="table-scroll">
      <table class="data" style="min-width:1302px">
        <thead><tr>
          <th style="width:38px"><input type="checkbox" id="sub-all" title="全选当前结果" /></th>
          <th class="col-title">剧名</th><th style="width:62px">题材</th><th style="width:68px">编剧</th>
          <th style="width:78px">阶段</th><th style="width:50px">版本</th><th style="width:96px">稿件文件</th><th style="width:52px">大小</th>
          <th style="width:118px">提交时间</th><th style="width:74px">下载状态</th><th style="width:104px">审核状态</th>
          <th style="width:64px" title="审核备注（驳回原因 / 通过意见 / 售出备注）">备注</th><th style="width:288px">操作</th>
        </tr></thead>
        <tbody id="sub-body"><tr><td colspan="13" style="padding:40px 12px"><div class="skeleton-row"></div></td></tr></tbody>
      </table>
    </div><div class="pager" id="sub-pager"></div></div>`;

  let data;
  try {
    data = await api('/api/submissions');
  } catch (e) {
    $('#sub-body').innerHTML = `<tr><td colspan="12"><div class="empty"><p>${esc(e.message)}</p></div></td></tr>`;
    return;
  }

  const picked = new Set();
  let visible = [];

  const readFilters = () => ({
    writerId: $('#sub-writer').value,
    from: $('#sub-from').value,
    to: $('#sub-to').value,
    keyword: $('#sub-keyword').value.trim(),
    phase: $('#sub-phase').value,
    stage: $('#sub-stage').value,
    dl: $('#sub-dl').value,
    recheck: $('#sub-recheck').checked,
  });

  const applyFilters = (f) =>
    data.items.filter((r) => {
      if (f.writerId && String(r.writerId) !== f.writerId) return false;
      if (f.phase && r.phase !== f.phase) return false;
      if (f.stage && r.stage !== f.stage) return false;
      if (f.recheck && !r.needsReview) return false;
      // 下载状态：已归档的阶段稿件不参与（早就审完了，不该占着「未下载」清单）
      if (f.dl && r.archived) return false;
      if (f.dl === 'undownloaded' && r.downloaded) return false;
      if (f.dl === 'downloaded' && !r.downloaded) return false;
      if (f.keyword && !r.title.includes(f.keyword) && !String(r.writerName).includes(f.keyword))
        return false;
      // 日期区间按「提交日期」比较，含端点
      if (f.from && r.submittedDay < f.from) return false;
      if (f.to && r.submittedDay > f.to) return false;
      return true;
    });

  const emptyText = (f) => {
    if (!data.items.length) return '暂无交稿记录';
    if (f.stage === 'pending' && f.dl === 'undownloaded')
      return '当前没有「待审核 + 未下载」的稿件，可把状态或下载状态切到「全部」看看';
    if (f.stage === 'pending') return '当前没有待审核的稿件，可切换状态看其他';
    if (f.dl === 'undownloaded') return '当前没有未下载的稿件，可把下载状态切到「全部」看看';
    return '当前筛选条件下没有交稿记录';
  };

  const reviewActions = (r) => {
    const acts = [];
    if (r.archived) {
      // 已通过并归档的阶段稿件：只能下载 / 对比，不能再改结论
      acts.push(`<span class="tag tag-gray">已归档</span>`);
    } else if (r.stage === 'sold') {
      acts.push(`<button class="btn-link muted" data-review="reset" data-rv="${r.claimId}">撤销售出</button>`);
    } else if (r.needsReview) {
      acts.push(`<button class="btn-link" data-review="approve" data-rv="${r.claimId}">复核通过</button>`);
      acts.push(`<button class="btn-link danger" data-review="reject" data-rv="${r.claimId}">驳回</button>`);
    } else if (r.stage === 'approved') {
      acts.push(`<button class="btn-link sold" data-review="sold" data-rv="${r.claimId}">标记已售</button>`);
      acts.push(`<button class="btn-link muted" data-review="reset" data-rv="${r.claimId}">撤销</button>`);
    } else if (r.stage === 'rejected') {
      // 已经驳回了就别再挂一个「驳回」——重复驳回只会把原因重写一遍，很容易误点
      acts.push(`<button class="btn-link" data-review="approve" data-rv="${r.claimId}" title="改判为通过，进入下一阶段">改判通过</button>`);
      acts.push(`<button class="btn-link muted" data-review="reset" data-rv="${r.claimId}">撤销驳回</button>`);
    } else {
      acts.push(`<button class="btn-link" data-review="approve" data-rv="${r.claimId}">通过</button>`);
      acts.push(`<button class="btn-link danger" data-review="reject" data-rv="${r.claimId}">驳回</button>`);
    }
    // 这个剧本这个编剧交过的更早版本，列表里只留最后一版，历史都在弹窗里
    if (r.historyCount) {
      acts.push(
        `<button class="btn-link" data-history="${esc(r.claimId)}" title="查看更早提交的 ${r.historyCount} 份稿件">历史 ${r.historyCount}</button>`,
      );
    }
    // 原创剧本没有原稿，没得对比
    if (r.origin !== 'original') {
      acts.push(
        `<button class="btn-link" data-compare="${r.scriptId}" data-writer="${r.writerId}">对比</button>`,
      );
    }
    acts.push(
      `<button class="btn-link" data-preview-sub="${r.claimId}">浏览</button>`,
      `<button class="btn-link" data-download="${r.scriptId}" data-writer="${r.writerId}"${
        r.archived ? ` data-claim-id="${r.claimId}"` : ''
      }>下载</button>`,
    );
    return acts.join('');
  };

  const syncBatchBtn = () => {
    const btn = $('#sub-batch');
    if (!btn) return;
    btn.disabled = !picked.size;
    btn.textContent = picked.size ? `批量下载（${picked.size}）` : '批量下载';
    const all = $('#sub-all');
    if (all) {
      const allPicked = visible.length > 0 && visible.every((r) => picked.has(r.claimId));
      all.checked = allPicked;
      all.indeterminate = !allPicked && visible.some((r) => picked.has(r.claimId));
    }
  };

  const draw = () => {
    const f = readFilters();
    visible = applyFilters(f);
    // 登记阶段信息，审稿弹窗里要显示「通过后进入哪个阶段」
    visible.forEach((r) => {
      if (!r.archived) indexClaimForReview(r.claimId, r.phase);
    });
    $('#sub-body').innerHTML = visible.length
      ? visible
          .map((r) => {
            const st = STATUS_TAG[r.stage] || STATUS_TAG.pending;
            const noteTitle = r.reviewComment
              ? esc(r.reviewComment)
              : r.reviewedAt
                ? `${esc(r.reviewedByName)} 于 ${fmtDate(r.reviewedAt)} 审核`
                : '';
            const noteHtml = r.reviewComment
              ? esc(r.reviewComment)
              : r.needsReview
                ? '<span class="tag tag-orange">待复核</span>'
                : '<span class="cell-muted">-</span>';
            return `<tr class="${r.stage === 'sold' ? 'row-sold' : ''}">
              <td><input type="checkbox" class="sub-pick" data-claim="${r.claimId}" ${
                picked.has(r.claimId) ? 'checked' : ''
              } /></td>
              <td class="col-title"><span class="cell-title" data-open="${r.scriptId}">${esc(r.title)}</span></td>
              <td>${esc(r.genre)}</td>
              <td>${esc(r.writerName)}</td>
              <td><span class="tag tag-phase" title="${esc(PHASE_DESC[r.phase] || '')}">${esc(
                r.phaseText || '-',
              )}</span></td>
              <td><span class="tag tag-outline">V${r.version}</span></td>
              <td><span class="cell-ellipsis link-cell" style="max-width:180px" data-preview-sub="${esc(
                r.claimId,
              )}" title="${esc(r.fileName)}（点击在线浏览）">${esc(r.fileName)}</span></td>
              <td class="cell-muted">${esc(r.sizeText)}</td>
              <td class="cell-muted">${fmtDate(r.submittedAt)}</td>
              <td data-dl-cell="${esc(r.claimId)}">${downloadCellHtml(r)}</td>
              <td><span class="tag ${st.cls}">${st.text}</span>${
                r.needsReview ? '<span class="tag tag-orange" style="margin-left:4px">待复核</span>' : ''
              }</td>
              <td><span class="cell-ellipsis" style="max-width:110px" title="${noteTitle}">${noteHtml}</span></td>
              <td><div class="row-actions">${reviewActions(r)}</div></td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="13"><div class="empty"><p>${emptyText(f)}</p></div></td></tr>`;
    const totalSize = visible.filter((r) => picked.has(r.claimId)).length;
    const dlLabel = f.dl === 'undownloaded' ? '未下载' : f.dl === 'downloaded' ? '已下载' : '';
    const pendingDownload = data.items.filter((r) => !r.archived && !r.downloaded).length;
    $('#sub-pager').innerHTML = `<span>共 ${visible.length} 条${
      dlLabel ? `（${dlLabel}）` : ''
    }${totalSize ? `，已选 ${totalSize} 条` : ''}</span><span>${
      dlLabel === '已下载' && pendingDownload
        ? `另有 ${pendingDownload} 条未下载`
        : ''
    }</span>`;
    syncBatchBtn();
  };

  draw();

  const redraw = () => draw();

  // 审稿后只重新拉数据 + 重绘，保留当前筛选条件与勾选
  const refresh = async () => {
    try {
      data = await api('/api/submissions');
    } catch (e) {
      return toast(e.message, 'error');
    }
    // 已不存在的稿件（例如被撤销/删除）从勾选里剔除
    const alive = new Set(data.items.map((r) => r.claimId));
    Array.from(picked).forEach((id) => {
      if (!alive.has(id)) picked.delete(id);
    });
    draw();
  };

  /**
   * 下载成功后把这几行就地标成「已下载」。
   * 不整表重绘：管理员刚下完就想确认这一行变了，
   * 重绘会让人分不清是「下成功了」还是「筛选条件变了」。
   * 等下次切筛选 / 刷新时它才自然离开「未下载」列表。
   */
  const markDownloaded = (ids) => {
    const set = new Set((ids || []).filter(Boolean).map(String));
    if (!set.size) return;
    data.items.forEach((r) => {
      if (!set.has(String(r.claimId)) || r.archived) return;
      r.downloaded = true;
      r.downloadedAt = new Date().toISOString();
      r.downloadedByName = (state.user && (state.user.name || state.user.username)) || '';
      const td = $(`#sub-body td[data-dl-cell="${r.claimId}"]`);
      if (td) td.innerHTML = downloadCellHtml(r);
    });
  };

  $('#sub-writer').onchange = redraw;
  $('#sub-stage').onchange = redraw;
  $('#sub-phase').onchange = redraw;
  $('#sub-dl').onchange = redraw;
  $('#sub-recheck').onchange = redraw;
  $('#sub-from').onchange = redraw;
  $('#sub-to').onchange = redraw;
  let kwTimer = null;
  $('#sub-keyword').oninput = () => {
    clearTimeout(kwTimer);
    kwTimer = setTimeout(redraw, 180);
  };

  // 快捷日期：今天 / 近 7 天 / 本月 / 全部
  $$('.quick-range .chip', content).forEach((chip) => {
    chip.onclick = () => {
      const mode = chip.dataset.range;
      $$('.quick-range .chip', content).forEach((c) => c.classList.toggle('active', c === chip));
      if (mode === 'today') {
        $('#sub-from').value = todayKey();
        $('#sub-to').value = todayKey();
      } else if (mode === '7') {
        $('#sub-from').value = shiftDayKey(-6);
        $('#sub-to').value = todayKey();
      } else if (mode === 'month') {
        const d = new Date();
        $('#sub-from').value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
        $('#sub-to').value = todayKey();
      } else {
        $('#sub-from').value = '';
        $('#sub-to').value = '';
      }
      redraw();
    };
  });

  $('#sub-all').onchange = (e) => {
    if (e.target.checked) visible.forEach((r) => picked.add(r.claimId));
    else visible.forEach((r) => picked.delete(r.claimId));
    draw();
  };

  $('#sub-batch').onclick = async () => {
    const ids = Array.from(picked);
    if (!ids.length) return toast('请先勾选要下载的稿件', 'error');
    const btn = $('#sub-batch');
    btn.disabled = true;
    btn.textContent = '打包中…';
    try {
      const { name, packedIds } = await downloadSubmissionsZip(ids);
      markDownloaded(packedIds.length ? packedIds : ids);
      toast(`已打包 ${ids.length} 份稿件：${name}`);
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      syncBatchBtn();
    }
  };

  $('#sub-body').addEventListener('change', (e) => {
    const box = e.target.closest('.sub-pick');
    if (!box) return;
    const id = box.dataset.claim;
    if (box.checked) picked.add(id);
    else picked.delete(id);
    syncBatchBtn();
    const el = $('#sub-pager');
    if (el) {
      const n = visible.filter((r) => picked.has(r.claimId)).length;
      const dl = $('#sub-dl').value;
      const dlLabel = dl === 'undownloaded' ? '（未下载）' : dl === 'downloaded' ? '（已下载）' : '';
      el.innerHTML = `<span>共 ${visible.length} 条${dlLabel}${n ? `，已选 ${n} 条` : ''}</span><span></span>`;
    }
  });

  $('#sub-body').onclick = async (e) => {
    const pv = e.target.closest('[data-preview-sub]');
    if (pv) return openSubmissionPreview(pv.dataset.previewSub);
    const his = e.target.closest('[data-history]');
    if (his) {
      const row = visible.find((x) => String(x.claimId) === String(his.dataset.history));
      if (row) return openSubmissionHistory(row);
    }
    const cmp = e.target.closest('[data-compare]');
    if (cmp) return openCompare(cmp.dataset.compare, cmp.dataset.writer);
    const dl = e.target.closest('[data-download]');
    if (dl) {
      // 归档的阶段稿件走 type=phase + historyId
      if (dl.dataset.claimId) {
        return downloadScript(dl.dataset.download, 'phase', dl.dataset.writer, dl.dataset.claimId);
      }
      const cell = dl.closest('tr') && dl.closest('tr').querySelector('[data-dl-cell]');
      const claimId = cell ? cell.dataset.dlCell : '';
      return downloadSubmissionTracked(dl.dataset.download, dl.dataset.writer, () =>
        markDownloaded([claimId]),
      );
    }
    const rv = e.target.closest('[data-review]');
    if (rv) {
      const action = rv.dataset.review;
      const claimId = rv.dataset.rv;
      if (action === 'reset') {
        const ok = await confirmDialog({
          title: '撤销审核结论',
          text: '撤销后该稿件会回到「待审核」，可以重新审阅。确定继续吗？',
          confirmText: '确定撤销',
        });
        if (!ok) return;
        return reviewSubmission(claimId, 'reset', '', refresh);
      }
      return openReviewModal(claimId, action, refresh, claimReviewInfo(claimId));
    }
    const open = e.target.closest('[data-open]');
    if (open) return openDrawer(open.dataset.open);
  };
}

/* ------------------------------ 审稿 ------------------------------ */

/**
 * 审稿弹窗要显示「这次审的是哪个阶段、通过后进入哪个阶段」，
 * 两个入口（抽屉 / 交稿记录）在渲染时顺手把信息登记进来。
 */
const reviewIndex = new Map();

function indexClaimForReview(claimId, phase) {
  if (!claimId) return;
  reviewIndex.set(String(claimId), {
    phase,
    phaseText: PHASE_TEXT[phase] || '',
    nextText: nextPhaseText(phase),
  });
}

function claimReviewInfo(claimId) {
  return reviewIndex.get(String(claimId)) || {};
}

const REVIEW_META = {
  approve: {
    title: '审核通过',
    label: '审核备注（选填）',
    placeholder: '例如：节奏和冲突都到位，可以进入售出流程',
    ok: '确认通过',
    cls: 'btn-primary',
    done: '已通过审核',
  },
  reject: {
    title: '驳回稿件',
    label: '驳回原因（必填）',
    placeholder: '例如：第 8 集冲突不够、节奏拖沓，请重写前 10 集',
    ok: '确认驳回',
    cls: 'btn-danger',
    done: '已驳回，编剧可修改后重新交稿',
  },
  sold: {
    title: '标记为已售',
    label: '售出备注（选填）',
    placeholder: '例如：已售予红果短剧，保底 0.3 万',
    ok: '确认标记已售',
    cls: 'btn-sold',
    done: '已标记为售出',
  },
};

async function reviewSubmission(claimId, action, comment = '', onDone) {
  try {
    const res = await api(`/api/submissions/${claimId}/review`, {
      method: 'POST',
      body: { action, comment },
    });
    const meta = REVIEW_META[action];
    if (res && res.advanced) {
      toast(`「${res.advanced.fromText}」已通过，进入「${res.advanced.toText}」阶段`);
    } else {
      toast(action === 'reset' ? '已撤销审核，回到待审核' : (meta && meta.done) || '状态已更新');
    }
    if (typeof onDone === 'function') onDone();
    else renderSubmissions(state.route);
  } catch (e) {
    toast(e.message, 'error');
  }
}

function openReviewModal(claimId, action, onDone, info = {}) {
  const meta = REVIEW_META[action];
  if (!meta) return;
  const phaseText = info.phaseText || '';
  const hint =
    action === 'reject'
      ? `驳回后编剧仍停在「${phaseText || '当前阶段'}」，改完可以重新交稿，也可以选择放弃`
      : action === 'sold'
        ? '标记后剧本列表会显示为红色的「已售」，且不能再提交新版本'
        : info.nextText
          ? `通过后进入「${info.nextText}」阶段，编剧可以继续提交`
          : '完本通过后整本即为「已通过」，可以继续标记已售';
  const wrap = openModal({
    title: phaseText ? `${meta.title} · ${phaseText}` : meta.title,
    body: `<div class="field">
        <span class="field-label">${esc(meta.label)}</span>
        <textarea id="rv-comment" rows="4" placeholder="${esc(meta.placeholder)}"></textarea>
        <div class="field-hint" id="rv-hint">${esc(hint)}</div>
      </div>`,
    footer: `<button class="btn" data-close>取消</button>
             <button class="btn ${meta.cls}" id="rv-ok">${esc(meta.ok)}</button>`,
  });

  const submit = async () => {
    const comment = wrap.querySelector('#rv-comment').value.trim();
    if (action === 'reject' && !comment) {
      toast('请填写驳回原因', 'error');
      wrap.querySelector('#rv-comment').focus();
      return;
    }
    closeModal();
    await reviewSubmission(claimId, action, comment, onDone);
  };

  wrap.querySelector('#rv-ok').onclick = submit;
  wrap.querySelector('#rv-comment').onkeydown = (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
  };
}

/* ------------------------------ 消息通知 ------------------------------- */

/**
 * 通知走「定时拉未读数」的方案：
 *   · 每 2 分钟拉一次 /api/notices/unread（响应只有十几字节，几十人在线也是每秒零点几个请求）
 *   · 切回标签页时补拉一次，避免后台挂久了红点不更新
 *   · 点开面板才拉最近 20 条正文，并把这些通知标记为已读
 * 之所以不用长连接：单机单进程部署下 SSE 更实时，但一旦上多实例就要配 Redis 转发，
 * 而审核通知对实时性要求不高（2 分钟内到达足够），轮询在多实例下天然可用。
 */
const NOTICE_POLL_MS = 120000;

const noticeState = { unread: 0, timer: null, loading: false };

function setNoticeDot(n) {
  noticeState.unread = n;
  const dot = $('#notice-dot');
  if (!dot) return;
  dot.hidden = !n;
  dot.textContent = n > 99 ? '99+' : String(n);
}

async function refreshNoticeBadge() {
  if (!state.user) return;
  try {
    const d = await api('/api/notices/unread');
    setNoticeDot(d.unread || 0);
  } catch {
    /* 通知只是锦上添花，失败不打扰用户 */
  }
}

function noticeText(n) {
  // 管理员手动发的通知：直接显示标题
  if (n.kind === 'manual') return n.title || '系统通知';
  const title = `《${n.scriptTitle}》`;
  const phase = n.phaseText || '';
  if (n.result === 'rejected') return `${title}${phase}审核驳回`;
  if (n.result === 'sold') return `${title}已标记售出`;
  // 认领超时（N 天没交策划案）被系统自动收回
  if (n.result === 'expired') return `${title}${phase}超时未交，已自动取消认领`;
  // 驳回后 N 天没重新提交，也被系统收回
  if (n.result === 'rejected-expired') return `${title}${phase}驳回后超时未交，已自动取消认领`;
  return `${title}${phase}审核通过`;
}

// 手动通知点开看全文时要用到，按 id 存最近一次拉到的 20 条
const noticeCache = new Map();

function openManualNotice(n) {
  openModal({
    title: n.title || '通知',
    wide: true,
    body: `<div class="nt-read">${esc(n.content || '')}</div>
      <div class="nt-read-meta">${fmtDate(n.createdAt)}${
        n.sentByName ? ` · ${esc(n.sentByName)} 发送` : ''
      }</div>`,
    footer: '<button class="btn btn-primary" data-close>知道了</button>',
  });
}

function renderNotices(items) {
  const pop = $('#notice-pop');
  if (!pop) return;
  noticeCache.clear();
  if (!items.length) {
    pop.innerHTML = `<div class="np-head"><span>消息通知</span></div>
      <div class="np-empty">
        <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#c9cdd4" stroke-width="1.6"><path d="M18 8a6 6 0 1 0-12 0c0 6-2 7-2 7h16s-2-1-2-7"/><path d="M10.3 20a2 2 0 0 0 3.4 0"/></svg>
        <p>还没有消息</p>
      </div>`;
    return;
  }
  pop.innerHTML = `
    <div class="np-head"><span>消息通知</span><span class="np-hint">最近 ${items.length} 条</span></div>
    <div class="np-list">
      ${items
        .map((n) => {
          // 手动通知：标题 + 正文预览（换行保留），点开看全文
          if (n.kind === 'manual') {
            noticeCache.set(String(n.id), n);
            return `<div class="np-item np-manual ${n.readAt ? '' : 'unread'}" data-notice-id="${esc(
              n.id,
            )}" title="点击查看全文">
              <span class="np-ico note">✉</span>
              <div class="np-body">
                <div class="np-title">${esc(noticeText(n))}</div>
                <div class="np-text">${esc(n.content || '')}</div>
                <div class="np-more">查看全文</div>
                <div class="np-time">${fmtDate(n.createdAt)}</div>
              </div>
            </div>`;
          }
          const ok = n.result === 'approved';
          const sold = n.result === 'sold';
          // 两种超时（没交策划案 / 驳回后没重交）用同一个图标和颜色
          const expired = n.result === 'expired' || n.result === 'rejected-expired';
          const cls = ok ? 'ok' : sold ? 'sold' : expired ? 'warn' : 'no';
          const mark = ok ? '✓' : sold ? '¥' : expired ? '⏱' : '!';
          // 备注标签按结论区分：已售这条的 comment 是「售出备注」，别写成驳回原因
          const cLabel = ok ? '备注' : sold ? '售出备注' : expired ? '说明' : '驳回原因';
          return `<div class="np-item ${n.readAt ? '' : 'unread'}">
            <span class="np-ico ${cls}">${mark}</span>
            <div class="np-body">
              <div class="np-title">${esc(noticeText(n))}</div>
              ${n.comment ? `<div class="np-comment">${cLabel}：${esc(n.comment)}</div>` : ''}
              <div class="np-time">${fmtDate(n.createdAt)}</div>
            </div>
          </div>`;
        })
        .join('')}
    </div>`;
}

async function openNotices() {
  const pop = $('#notice-pop');
  if (!pop) return;
  if (!pop.hidden) {
    pop.hidden = true;
    return;
  }
  pop.hidden = false;
  pop.innerHTML = '<div class="np-empty"><p>加载中…</p></div>';
  try {
    const d = await api('/api/notices?limit=20');
    renderNotices(d.items || []);
    // 打开即视为已查看，红点消除
    if (d.unread) {
      await api('/api/notices/read', { method: 'POST', body: {} });
      setNoticeDot(0);
    }
  } catch (e) {
    pop.innerHTML = `<div class="np-empty"><p>${esc(e.message)}</p></div>`;
  }
}

function initNotices() {
  const wrap = $('#notice-wrap');
  if (!wrap) return;
  // 审核通知只发给编剧，管理员端不显示铃铛
  const isWriter = state.user && state.user.role === 'writer';
  wrap.hidden = !isWriter;
  if (!isWriter) return;

  $('#btn-notices').onclick = (e) => {
    e.stopPropagation();
    openNotices();
  };
  // 手动通知点开看全文（审核通知没有 data-notice-id，不受影响）
  $('#notice-pop').addEventListener('click', (e) => {
    const item = e.target.closest('[data-notice-id]');
    if (!item) return;
    const n = noticeCache.get(String(item.dataset.noticeId));
    if (!n) return;
    $('#notice-pop').hidden = true;
    openManualNotice(n);
  });
  document.addEventListener('click', (e) => {
    const pop = $('#notice-pop');
    if (!pop || pop.hidden) return;
    if (e.target.closest('#notice-wrap')) return;
    pop.hidden = true;
  });

  refreshNoticeBadge();
  if (noticeState.timer) clearInterval(noticeState.timer);
  noticeState.timer = setInterval(refreshNoticeBadge, NOTICE_POLL_MS);
  // 切回标签页 / 重新联网时立刻补一次，不用等下一个 2 分钟
  window.addEventListener('focus', refreshNoticeBadge);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshNoticeBadge();
  });
}



/* ------------------------------ 编剧账号 ------------------------------- */

async function renderWriters() {
  const content = $('#content');
  content.innerHTML = `
    <div class="filter-bar">
      <input class="input" id="w-keyword" style="width:240px" placeholder="搜索编剧姓名 / 账号 / 手机号" />
      <button class="btn btn-primary" id="w-search">查询</button>
      <button class="btn" id="w-reset">重置</button>
      <span class="spacer"></span>
      <button class="btn btn-primary" id="w-new">＋ 新增编剧账号</button>
    </div>
    <div class="table-card"><div class="table-scroll">
      <table class="data" style="min-width:1232px">
        <thead><tr>
          <th style="width:140px">编剧姓名</th><th style="width:120px">登录账号</th><th style="width:128px">手机号</th>
          <th style="width:76px">已认领</th><th style="width:76px">已交稿</th>
          <th style="width:88px" title="当天认领了几次（含领了又退），超过上限账号会被自动停用">今日认领</th>
          <th style="width:86px">状态</th><th style="width:148px">创建时间</th><th style="width:140px">最近登录</th>
          <th style="width:220px">操作</th>
        </tr></thead>
        <tbody id="w-body"><tr><td colspan="10" style="padding:40px 12px"><div class="skeleton-row"></div></td></tr></tbody>
      </table>
    </div><div class="pager" id="w-pager"></div></div>
  `;

  const load = async (keyword = '') => {
    try {
      const data = await api(`/api/writers?keyword=${encodeURIComponent(keyword)}`);
      $('#w-body').innerHTML = data.items.length
        ? data.items
            .map(
              (u) => `<tr>
                <td><div style="display:flex;align-items:center;gap:8px">
                  <span class="avatar" style="width:24px;height:24px;font-size:11px;background:${u.status === 'disabled' ? '#c9cdd4' : '#1677ff'}">${esc(u.name.slice(0, 1))}</span>
                  <span style="color:#1f2329;font-weight:500">${esc(u.name)}</span>
                </div></td>
                <td><span style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px">${esc(u.username)}</span></td>
                <td class="cell-muted">${esc(u.phone) || '-'}</td>
                <td>${u.claimedCount}</td>
                <td>${u.submittedCount}</td>
                <td title="手头持有 ${u.holdingCount}/${u.holdingLimit} 本">${
                  u.claimToday >= u.claimDaily
                    ? `<b style="color:#cf1322">${u.claimToday}/${u.claimDaily}</b>`
                    : u.claimToday >= u.claimDaily - 2
                      ? `<b style="color:#d46b08">${u.claimToday}/${u.claimDaily}</b>`
                      : `<span class="cell-muted">${u.claimToday}/${u.claimDaily}</span>`
                }</td>
                <td>${
                  u.status === 'active'
                    ? '<span class="tag tag-green">正常</span>'
                    : `<span class="tag ${u.autoDisabled ? 'tag-orange' : 'tag-gray'}" title="${esc(u.disabledReason || '')}">${u.autoDisabled ? '自动停用' : '已停用'}</span>`
                }</td>
                <td class="cell-muted">${fmtDate(u.createdAt)}</td>
                <td class="cell-muted">${u.lastLoginAt ? fmtDate(u.lastLoginAt) : '从未登录'}</td>
                <td><div class="row-actions">
                  <button class="btn-link" data-rename="${u.id}" data-name="${esc(u.name)}" title="修改显示姓名，历史稿件与审核记录会一起更新">改名</button>
                  <button class="btn-link" data-reset="${u.id}" data-name="${esc(u.name)}">重置密码</button>
                             <button class="btn-link ${u.status === 'active' ? 'danger' : ''}" data-toggle="${u.id}" data-status="${u.status}">${u.status === 'active' ? '停用' : '启用'}</button>
                             <button class="btn-link danger" data-del="${u.id}" data-name="${esc(u.name)}">删除</button>
                </div></td>
              </tr>`,
            )
            .join('')
        : `<tr><td colspan="10"><div class="empty"><p>还没有编剧账号，点击右上角新增</p></div></td></tr>`;
      $('#w-pager').innerHTML = `<span>共 ${data.total} 个编剧账号</span><span></span>`;
    } catch (e) {
      $('#w-body').innerHTML = `<tr><td colspan="10"><div class="empty"><p>${esc(e.message)}</p></div></td></tr>`;
    }
  };

  const currentKeyword = () => $('#w-keyword').value.trim();
  $('#w-search').onclick = () => load(currentKeyword());
  $('#w-keyword').onkeydown = (e) => {
    if (e.key === 'Enter') load(currentKeyword());
  };
  $('#w-reset').onclick = () => {
    $('#w-keyword').value = '';
    load('');
  };
  $('#w-new').onclick = () => openWriterModal(load);

  $('#w-body').onclick = async (e) => {
    // 改名：姓名是冗余存在认领记录 / 上传人 / 审核人里的，服务端会一起同步
    const rename = e.target.closest('[data-rename]');
    if (rename) {
      const oldName = rename.dataset.name;
      const name = await promptDialog({
        title: '修改编剧姓名',
        label: `当前姓名「${oldName}」。改成（不超过 20 字，不能与其他编剧重名；历史稿件与审核记录里的旧名字会一起更新）`,
        placeholder: '输入新的姓名',
        confirmText: '保存',
        value: oldName,
      });
      if (name == null) return;
      if (!name) return toast('姓名不能为空', 'error');
      if (name === oldName) return;
      try {
        await api(`/api/writers/${rename.dataset.rename}`, { method: 'PUT', body: { name } });
        toast('姓名已更新');
        load(currentKeyword());
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    const reset = e.target.closest('[data-reset]');
    if (reset) {
      const pwd = await promptDialog({
        title: '重置密码',
        label: `为「${reset.dataset.name}」设置新密码`,
        placeholder: '至少 6 位',
        confirmText: '确认重置',
      });
      if (!pwd) return;
      if (pwd.length < 6) return toast('密码至少 6 位', 'error');
      try {
        await api(`/api/writers/${reset.dataset.reset}`, { method: 'PUT', body: { password: pwd } });
        toast('密码已重置，请通知编剧');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const next = toggle.dataset.status === 'active' ? 'disabled' : 'active';
      try {
        await api(`/api/writers/${toggle.dataset.toggle}`, { method: 'PUT', body: { status: next } });
        toast(next === 'disabled' ? '账号已停用' : '账号已启用');
        load(currentKeyword());
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    const del = e.target.closest('[data-del]');
    if (del) {
      const ok = await confirmDialog({
        title: '删除编剧账号',
        text: `删除「${del.dataset.name}」后：该账号立即无法登录；名下没写完的剧本（创作中、待审核、已驳回，含已推进到完本阶段的）会退回「待领取」，该编剧在这些剧本上提交的稿件文件一并删除；已通过 / 已售的剧本保持原样，作品归属不变。`,
        confirmText: '删除账号',
        danger: true,
      });
      if (!ok) return;
      try {
        const res = await api(`/api/writers/${del.dataset.del}`, { method: 'DELETE' });
        toast((res && res.message) || '账号已删除');
        load(currentKeyword());
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  };

  load();
}

/* ------------------------------ 发送通知 ------------------------------- */

/**
 * 剧本创作规范模板。
 * 这八行是客户给定的固定格式，插入后不要改标点 —— 换行会原样发到编剧端。
 * 用数组拼 \n，避免文件行尾是 CRLF 时把 \r 带进内容里。
 */
const NOTICE_TEMPLATE = [
  '一、对标方案',
  '原剧:剧名+故事简述',
  '本剧:剧名+故事简述',
  '二、本剧故事简介（100-200字范围）',
  '三、故事梗概（500-1000字范围）',
  '四、人物小传',
  '五、故事简纲',
  '六、故事正文',
].join('\n');

const NOTICE_MAX = 5000;

async function renderNoticeAdmin() {
  const content = $('#content');
  content.innerHTML = `<div class="panel"><div class="panel-body"><div class="skeleton-row" style="width:180px"></div></div></div>`;

  let writers = [];
  try {
    const d = await api('/api/writers');
    writers = (d.items || []).filter((u) => u.status === 'active');
  } catch {
    /* 拿不到列表就只允许发全站 */
  }

  content.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h3>新建通知</h3>
        <span class="hint">复用审核通知，编剧在右上角「消息通知」里收到</span>
      </div>
      <div class="panel-body nt-form">
        <div class="form-item">
          <label>接收范围</label>
          <div class="nt-aud">
            <label class="nt-radio"><input type="radio" name="nt-aud" value="all" checked /> 全站编剧（${writers.length} 人）</label>
            <label class="nt-radio"><input type="radio" name="nt-aud" value="one" /> 指定编剧</label>
            <select class="input" id="nt-writer" disabled>
              ${
                writers.length
                  ? writers
                      .map((w) => `<option value="${esc(w.id)}">${esc(w.name)}（${esc(w.username)}）</option>`)
                      .join('')
                  : '<option value="">暂无正常状态的编剧</option>'
              }
            </select>
          </div>
          <div class="form-help">停用的账号收不到通知，需要先启用</div>
        </div>

        <div class="form-item">
          <label>通知标题</label>
          <input class="input" id="nt-title" maxlength="60" placeholder="如：剧本创作规范（对标方案模板）" />
        </div>

        <div class="form-item">
          <div class="nt-label-row">
            <label>通知内容</label>
            <button class="btn-link" id="nt-tpl" type="button">插入标准模板</button>
          </div>
          <textarea class="input nt-textarea" id="nt-content" maxlength="${NOTICE_MAX}" spellcheck="false" placeholder="换行、空行、缩进都会原样保留"></textarea>
          <div class="form-help"><span id="nt-count">0</span> / ${NOTICE_MAX} 字 · 换行和缩进原样保留</div>
        </div>

        <div>
          <div class="nt-preview-label">预览（编剧端看到的效果）</div>
          <div class="nt-preview" id="nt-preview"><span class="cell-muted">还没有内容</span></div>
        </div>

        <div class="nt-actions">
          <button class="btn btn-primary" id="nt-send">发送通知</button>
        </div>
      </div>
    </div>

    <div class="panel" style="margin-top:14px">
      <div class="panel-head">
        <h3>最近发送</h3>
        <span class="hint" id="nt-hist-hint"></span>
      </div>
      <div class="table-scroll">
        <table class="data" style="min-width:940px">
          <thead><tr>
            <th style="width:150px">发送时间</th>
            <th style="width:220px">标题</th>
            <th style="width:90px">范围</th>
            <th style="width:90px">接收</th>
            <th style="width:80px">已读</th>
            <th>内容</th>
          </tr></thead>
          <tbody id="nt-hist"><tr><td colspan="6" style="padding:30px 12px"><div class="skeleton-row"></div></td></tr></tbody>
        </table>
      </div>
    </div>`;

  const ta = $('#nt-content');
  const preview = $('#nt-preview');

  const normalize = (v) => v.replace(/\r\n?/g, '\n');
  const updatePreview = () => {
    const v = normalize(ta.value);
    $('#nt-count').textContent = v.trim().length;
    preview.innerHTML = v.trim()
      ? esc(v)
      : '<span class="cell-muted">还没有内容</span>';
  };

  ta.oninput = updatePreview;

  $$('input[name="nt-aud"]').forEach((r) => {
    r.onchange = () => {
      const one = document.querySelector('input[name="nt-aud"]:checked').value === 'one';
      $('#nt-writer').disabled = !one;
    };
  });

  $('#nt-tpl').onclick = () => {
    // 插在光标处：空白时等于整段填入，已有内容时接在光标后面
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    ta.setRangeText(NOTICE_TEMPLATE, start, end, 'end');
    ta.focus();
    updatePreview();
  };

  const loadHistory = async () => {
    try {
      const d = await api('/api/notices/manual');
      const items = d.items || [];
      $('#nt-hist-hint').textContent = items.length ? `最近 ${items.length} 批` : '';
      $('#nt-hist').innerHTML = items.length
        ? items
            .map(
              (b) => `<tr class="nt-hist-row" data-batch="${esc(b.batchId)}">
                <td class="cell-muted">${fmtDate(b.createdAt)}</td>
                <td>${esc(b.title || '系统通知')}</td>
                <td><span class="tag ${b.audience === 'all' ? 'tag-blue' : 'tag-gray'}">${b.audience === 'all' ? '全站' : '指定'}</span></td>
                <td class="cell-muted" title="${esc((b.recipients || []).join('、'))}">${b.count} 人</td>
                <td>${b.readCount}/${b.count}</td>
                <td><div class="nt-hist-text" title="点击查看全文">${esc(
                  normalize(b.content || '').replace(/\n+/g, ' / ').slice(0, 80),
                )}</div></td>
              </tr>`,
            )
            .join('')
        : `<tr><td colspan="6"><div class="empty"><p>还没有发送过通知</p></div></td></tr>`;

      $$('#nt-hist .nt-hist-row').forEach((tr) => {
        tr.onclick = () => {
          const b = items.find((x) => String(x.batchId) === tr.dataset.batch);
          if (b) openManualNotice(b);
        };
      });
    } catch (e) {
      $('#nt-hist').innerHTML = `<tr><td colspan="6"><div class="empty"><p>${esc(e.message)}</p></div></td></tr>`;
    }
  };

  $('#nt-send').onclick = async () => {
    const body = normalize(ta.value).trim();
    if (!body) return toast('请填写通知内容', 'error');
    if (body.length > NOTICE_MAX) return toast(`内容最多 ${NOTICE_MAX} 字`, 'error');
    const one = document.querySelector('input[name="nt-aud"]:checked').value === 'one';
    const select = $('#nt-writer');
    if (one && !select.value) return toast('请选择接收通知的编剧', 'error');
    const targetLabel = one
      ? `「${select.selectedOptions[0].textContent}」`
      : `全站 ${writers.length} 位编剧`;
    const ok = await confirmDialog({
      title: '确认发送通知',
      text: `将发送给${targetLabel}，发送后编剧的「消息通知」里立刻能看到。`,
      confirmText: '发送',
    });
    if (!ok) return;

    const btn = $('#nt-send');
    btn.disabled = true;
    btn.textContent = '发送中…';
    try {
      const res = await api('/api/notices/manual', {
        method: 'POST',
        body: {
          audience: one ? 'writer' : 'all',
          writerId: one ? select.value : '',
          title: $('#nt-title').value.trim(),
          content: body,
        },
      });
      toast(res.message || '已发送');
      ta.value = '';
      $('#nt-title').value = '';
      updatePreview();
      loadHistory();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '发送通知';
    }
  };

  updatePreview();
  loadHistory();
}

/* ------------------------------ 公告管理 ------------------------------- */

const ANNOUNCEMENT_MAX = 2000;

async function renderAnnouncementAdmin() {
  const content = $('#content');
  content.innerHTML = `<div class="panel"><div class="panel-body"><div class="skeleton-row" style="width:180px"></div></div></div>`;

  let current = null;
  try {
    const d = await api('/api/announcement');
    current = d.announcement || null;
  } catch {
    /* 读不到就当没有公告 */
  }

  content.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h3>首页公告</h3>
        <span class="hint" id="anno-state"></span>
      </div>
      <div class="panel-body nt-form">
        <div class="form-item">
          <label>公告标题（可选）</label>
          <input class="input" id="anno-title" maxlength="40" placeholder="如：本周创作要求" />
        </div>

        <div class="form-item">
          <label>公告内容</label>
          <textarea class="input nt-textarea" id="anno-content" maxlength="${ANNOUNCEMENT_MAX}" spellcheck="false"
            style="min-height:150px" placeholder="填写后点「保存并发布」，所有人首页顶部就能看到滚动通知"></textarea>
          <div class="form-help"><span id="anno-count">0</span> / ${ANNOUNCEMENT_MAX} 字 · 换行在滚动条里显示成「｜」，点开全文时原样保留</div>
        </div>

        <div>
          <div class="nt-preview-label">首页顶部效果预览（鼠标移上去会暂停）</div>
          <div id="anno-preview"></div>
        </div>

        <div class="nt-actions">
          <button class="btn" id="anno-off">下线公告</button>
          <button class="btn btn-primary" id="anno-publish">保存并发布</button>
        </div>
      </div>
    </div>`;

  const ta = $('#anno-content');
  const titleInput = $('#anno-title');
  const preview = $('#anno-preview');

  const updatePreview = () => {
    const text = ta.value.replace(/\r\n?/g, '\n').trim();
    $('#anno-count').textContent = text.length;
    preview.innerHTML = text
      ? announcementBarHtml({ content: text }, { preview: true })
      : '<div class="anno-empty">还没有内容，发布后这里会显示滚动条</div>';
  };

  const renderState = (a) => {
    const el = $('#anno-state');
    if (!a) {
      el.innerHTML = '<span class="tag tag-gray">未发布</span>';
      return;
    }
    el.innerHTML = a.active
      ? `<span class="tag tag-green">已发布</span><span class="anno-state-time">${fmtDate(a.updatedAt)} 更新${
          a.updatedByName ? ` · ${esc(a.updatedByName)}` : ''
        }</span>`
      : `<span class="tag tag-orange">已下线</span><span class="anno-state-time">内容已保留，可重新发布</span>`;
  };

  ta.value = current ? current.content : '';
  titleInput.value = current ? current.title : '';
  renderState(current);
  updatePreview();

  ta.oninput = updatePreview;
  titleInput.oninput = updatePreview;

  $('#anno-publish').onclick = async () => {
    const body = ta.value.replace(/\r\n?/g, '\n').trim();
    if (!body) return toast('请填写公告内容', 'error');
    if (body.length > ANNOUNCEMENT_MAX) return toast(`公告最多 ${ANNOUNCEMENT_MAX} 字`, 'error');
    const btn = $('#anno-publish');
    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      const res = await api('/api/announcement', {
        method: 'PUT',
        body: { title: titleInput.value.trim(), content: body, active: true },
      });
      current = res.announcement;
      renderState(current);
      toast('公告已发布，所有人首页顶部可见');
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '保存并发布';
    }
  };

  $('#anno-off').onclick = async () => {
    if (!current || !current.active) return toast('当前没有已发布的公告', 'error');
    const ok = await confirmDialog({
      title: '下线公告',
      text: '下线后所有人首页顶部不再显示这条公告，内容会保留，随时可以重新发布。',
      confirmText: '下线',
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await api('/api/announcement', {
        method: 'PUT',
        body: { title: titleInput.value.trim(), content: ta.value.replace(/\r\n?/g, '\n').trim(), active: false },
      });
      current = res.announcement;
      renderState(current);
      toast('公告已下线');
    } catch (e) {
      toast(e.message, 'error');
    }
  };
}

function openWriterModal(onDone) {
  const suggestPwd = `bj${Math.random().toString(36).slice(2, 8)}`;
  const body = `
    <div class="form-error" id="w-form-error" hidden></div>
    <div class="notice">账号由管理员创建后发放给编剧，编剧使用该账号登录即可认领剧本。</div>
    <div class="form-grid">
      <div class="form-item">
        <label>编剧姓名<span class="req">*</span></label>
        <input class="input" id="nw-name" placeholder="如：初七" />
      </div>
      <div class="form-item">
        <label>登录账号<span class="req">*</span></label>
        <input class="input" id="nw-username" placeholder="3-20 位字母/数字/下划线" />
      </div>
      <div class="form-item">
        <label>初始密码<span class="req">*</span></label>
        <input class="input" id="nw-password" value="${esc(suggestPwd)}" />
        <div class="form-help">建议使用随机密码，创建后请告知编剧</div>
      </div>
      <div class="form-item">
        <label>手机号</label>
        <input class="input" id="nw-phone" placeholder="选填" />
      </div>
      <div class="form-item span2">
        <label>备注</label>
        <input class="input" id="nw-note" placeholder="选填，例如擅长题材、合作方式" />
      </div>
    </div>
  `;

  openModal({
    title: '新增编剧账号',
    body,
    footer: `<button class="btn" data-close>取消</button>
             <button class="btn btn-primary" id="nw-save">创建账号</button>`,
  });

  $('#nw-save').onclick = async () => {
    const err = $('#w-form-error');
    err.hidden = true;
    const payload = {
      name: $('#nw-name').value.trim(),
      username: $('#nw-username').value.trim(),
      password: $('#nw-password').value.trim(),
      phone: $('#nw-phone').value.trim(),
      note: $('#nw-note').value.trim(),
    };
    if (!payload.name) {
      err.textContent = '请填写编剧姓名';
      err.hidden = false;
      return;
    }
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(payload.username)) {
      err.textContent = '登录账号需为 3-20 位字母、数字或下划线';
      err.hidden = false;
      return;
    }
    if (payload.password.length < 6) {
      err.textContent = '初始密码至少 6 位';
      err.hidden = false;
      return;
    }
    const btn = $('#nw-save');
    btn.disabled = true;
    try {
      const data = await api('/api/writers', { method: 'POST', body: payload });
      closeModal();
      toast('编剧账号创建成功');
      onDone && onDone();
      openCredentialModal(payload, data.initialPassword);
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      btn.disabled = false;
    }
  };
}

function openCredentialModal(payload, password) {
  openModal({
    title: '账号创建成功',
    body: `<div class="notice">请将以下账号信息发送给编剧，对方首次登录后可在「账号设置」中修改密码。</div>
      <dl class="kv-grid" style="margin-bottom:0">
        <dt>编剧姓名</dt><dd>${esc(payload.name)}</dd>
        <dt>登录账号</dt><dd style="font-family:ui-monospace,Menlo,Consolas,monospace">${esc(payload.username)}</dd>
        <dt>初始密码</dt><dd style="font-family:ui-monospace,Menlo,Consolas,monospace">${esc(password)}</dd>
      </dl>`,
    footer: `<button class="btn" data-close>关闭</button>
             <button class="btn btn-primary" id="copy-cred">复制账号信息</button>`,
  });
  $('#copy-cred').onclick = async () => {
    const text = `陌梓文化传媒账号\n姓名：${payload.name}\n账号：${payload.username}\n密码：${password}\n登录后请及时修改密码。`;
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制到剪贴板');
    } catch {
      toast('复制失败，请手动记录', 'error');
    }
  };
}

/* ------------------------------ 账号设置 ------------------------------- */

function openAccountModal() {
  const u = state.user;
  const canRename = FEATURE.selfRename;
  openModal({
    title: '账号设置',
    body: `
      <div class="form-error" id="acc-error" hidden></div>
      <div class="form-grid">
        <div class="form-item span2">
          <label>姓名</label>
          ${
            canRename
              ? `<input class="input" id="acc-name" maxlength="20" value="${esc(u.name)}" placeholder="显示在剧本列表、筛选和交稿记录里" />`
              : `<div class="readonly-field">${esc(u.name)}</div>`
          }
          <div class="form-help">${
            canRename ? '可以自己改；' : '姓名由管理员统一维护，需要修改请联系管理员；'
          }登录账号 ${esc(u.username)} 不可修改</div>
        </div>
      </div>
      <div class="section-title" style="margin-top:18px">修改密码 <span class="hint" style="font-weight:400;color:#86909c;font-size:12px">不改就留空</span></div>
      <div class="form-grid">
        <div class="form-item span2">
          <label>原密码</label>
          <input class="input" type="password" id="pwd-old" placeholder="请输入当前密码" autocomplete="current-password" />
        </div>
        <div class="form-item span2">
          <label>新密码</label>
          <input class="input" type="password" id="pwd-new" placeholder="至少 6 位" autocomplete="new-password" />
        </div>
      </div>
    `,
    footer: `<button class="btn btn-danger" id="btn-logout">退出登录</button>
             <span style="flex:1"></span>
             <button class="btn" data-close>取消</button>
             <button class="btn btn-primary" id="acc-save">保存</button>`,
  });

  $('#btn-logout').onclick = () => logout();
  $('#acc-save').onclick = async () => {
    const err = $('#acc-error');
    const btn = $('#acc-save');
    err.hidden = true;

    const nameEl = $('#acc-name');
    const name = nameEl ? nameEl.value.replace(/\s+/g, ' ').trim() : u.name;
    const oldPwd = $('#pwd-old').value;
    const newPwd = $('#pwd-new').value;
    const nameChanged = canRename && name !== (u.name || '');
    const pwdChanged = !!(oldPwd || newPwd);

    const showErr = (msg) => {
      err.textContent = msg;
      err.hidden = false;
    };

    if (canRename && !name) return showErr('请输入姓名');
    if (!nameChanged && !pwdChanged) return toast('没有需要保存的修改', 'info');
    if (pwdChanged) {
      if (!oldPwd || !newPwd) return showErr('修改密码需要同时填写原密码和新密码');
      if (newPwd.length < 6) return showErr('新密码至少 6 位');
    }

    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      if (nameChanged) {
        const res = await api('/api/auth/profile', { method: 'POST', body: { name } });
        state.user = res.user;
      }
      if (pwdChanged) {
        await api('/api/auth/password', {
          method: 'POST',
          body: { oldPassword: oldPwd, newPassword: newPwd },
        });
      }
      closeModal();
      if (nameChanged) {
        // 名字散落在侧栏、顶栏、编剧下拉、列表里，整体重绘最省事
        await boot();
        toast(pwdChanged ? '姓名和密码都已更新' : `姓名已改为「${state.user.name}」`);
      } else {
        toast('密码修改成功');
      }
    } catch (e) {
      showErr(e.message);
      btn.disabled = false;
      btn.textContent = '保存';
    }
  };
}

/* ------------------------------ 弹窗基础 ------------------------------- */

function openModal({ title, body, footer, wide, xwide }) {
  closeModal();
  const wrap = document.createElement('div');
  wrap.className = 'overlay';
  wrap.innerHTML = `<div class="modal ${xwide ? 'xwide' : wide ? 'wide' : ''}" role="dialog">
      <div class="modal-head"><h3>${esc(title)}</h3><button class="modal-close" data-close>×</button></div>
      <div class="modal-body">${body}</div>
      <div class="modal-foot">${footer || '<button class="btn" data-close>关闭</button>'}</div>
    </div>`;
  $('#modal-root').appendChild(wrap);
  document.body.style.overflow = 'hidden';

  wrap.addEventListener('mousedown', (e) => {
    if (e.target === wrap) closeModal();
    if (e.target.closest('[data-close]')) closeModal();
  });

  const firstInput = wrap.querySelector('.modal-body input:not([type=file]), .modal-body textarea');
  if (firstInput) setTimeout(() => firstInput.focus(), 80);
  return wrap;
}

function closeModal() {
  $('#modal-root').innerHTML = '';
  if (!$('.drawer')) document.body.style.overflow = '';
}

function confirmDialog({ title, text, confirmText = '确定', danger }) {
  return new Promise((resolve) => {
    openModal({
      title,
      body: `<div style="font-size:13px;color:#4e5969;line-height:1.8">${esc(text)}</div>`,
      footer: `<button class="btn" data-close>取消</button>
               <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="confirm-ok">${esc(confirmText)}</button>`,
    });
    $('#confirm-ok').onclick = () => {
      closeModal();
      resolve(true);
    };
    const overlay = $('.overlay');
    const observer = new MutationObserver(() => {
      if (!document.body.contains(overlay)) {
        observer.disconnect();
        resolve(false);
      }
    });
    observer.observe($('#modal-root'), { childList: true });
  });
}

function promptDialog({ title, label, placeholder, confirmText = '确定', value = '' }) {
  return new Promise((resolve) => {
    openModal({
      title,
      body: `<div class="form-item"><label>${esc(label)}</label>
        <input class="input" id="prompt-input" value="${esc(value)}" placeholder="${esc(placeholder || '')}" /></div>`,
      footer: `<button class="btn" data-close>取消</button>
               <button class="btn btn-primary" id="prompt-ok">${esc(confirmText)}</button>`,
    });
    const input = $('#prompt-input');
    const submit = () => {
      const v = input.value.trim();
      closeModal();
      resolve(v);
    };
    $('#prompt-ok').onclick = submit;
    input.onkeydown = (e) => {
      if (e.key === 'Enter') submit();
    };
    const overlay = $('.overlay');
    const observer = new MutationObserver(() => {
      if (!document.body.contains(overlay)) {
        observer.disconnect();
        resolve(null);
      }
    });
    observer.observe($('#modal-root'), { childList: true });
  });
}

/* ------------------------------ 启动 ---------------------------------- */

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if ($('.overlay')) closeModal();
    else if ($('.drawer')) closeDrawer();
  }
});

$('#login-form').addEventListener('submit', handleLogin);

$('#btn-help').onclick = () =>
  toast('管理员上传剧本并发放账号，编剧登录认领后交稿，管理员在「交稿记录」中下载', 'info');

$('#btn-refresh').onclick = () => {
  if (state.user) {
    render();
    toast('已刷新', 'info');
  }
};

(async function init() {
  try {
    const data = await api('/api/auth/me');
    state.user = data.user;
    await boot();
  } catch {
    showLogin();
  }
})();
