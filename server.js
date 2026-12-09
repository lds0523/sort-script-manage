'use strict';

/**
 * 剧本内容中台 —— 剧本分发 / 认领 / 交稿管理系统
 * 纯 Node.js + Express 实现，数据落盘为 JSON，文件落盘为 data/uploads。
 */

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { URLSearchParams } = require('url');
const { extractParagraphs } = require('./lib/docx');
const { compareParagraphs } = require('./lib/diff');
const { buildZip } = require('./lib/zip');
const hongguo = require('./lib/hongguo');
const douyin = require('./lib/douyin');

const ROOT = __dirname;
// 数据目录可通过环境变量指定（便于 Docker 挂载或多实例部署）
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const SAMPLE_DIR = fs.existsSync(path.join(DATA_DIR, 'samples'))
  ? path.join(DATA_DIR, 'samples')
  : path.join(ROOT, 'data', 'samples'); // 自定义 DATA_DIR 时仍用随包自带的示例剧本
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');

for (const dir of [DATA_DIR, UPLOAD_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

/* ------------------------------------------------------------------ */
/* 临时开关（2026-10-30）                                              */
/* ------------------------------------------------------------------ */
/**
 * 可恢复开关（客户要求「先去掉、以后还要改回来」的功能都放这里）。
 * 想恢复时，二选一即可，不用改任何业务代码：
 *   1) 改下面默认值为 true，重启服务；
 *   2) 或者不改代码，启动时带上环境变量：
 *        SHOW_DEMO_ACCOUNTS=1 WRITER_ORIGINAL_DOWNLOAD=1 WRITER_SELF_RENAME=1 ALLOW_SCRIPT_DELETE=1 node server.js
 */
const flag = (v, def) => (v == null || v === '' ? def : /^(1|true|yes|on)$/i.test(String(v)));

const FEATURE = {
  // 登录页是否显示「演示账号」提示块（admin/admin123、bianju01/123456）
  showDemoAccounts: flag(process.env.SHOW_DEMO_ACCOUNTS, false),
  // 编剧端是否允许下载「原始剧本」。默认开，但只有**认领了这本**的编剧能下；
  // 没认领的只能在线上浏览。需要彻底封死时设 WRITER_ORIGINAL_DOWNLOAD=0。
  writerOriginalDownload: flag(process.env.WRITER_ORIGINAL_DOWNLOAD, true),
  // 编剧能否自己改显示名称（false = 由管理员统一维护）
  selfRename: flag(process.env.WRITER_SELF_RENAME, false),
  // 是否允许删除剧本（false = 剧本数据只能流转、不能删除）
  scriptDelete: flag(process.env.ALLOW_SCRIPT_DELETE, false),
  // 工作台是否显示「行业榜单」（红果热播榜）。服务器访问不了外网时设 SHOW_RANKING=0 关掉
  ranking: flag(process.env.SHOW_RANKING, true),
};

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

const nowISO = () => new Date().toISOString();

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const calc = crypto.scryptSync(String(password), salt, 32).toString('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(calc, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function fixFileName(name) {
  if (!name) return 'unnamed.docx';
  // multer 以 latin1 解析 multipart 文件名，中文需要转回 utf8
  const buf = Buffer.from(name, 'latin1');
  const utf8 = buf.toString('utf8');
  if (utf8.includes('\uFFFD')) return name;
  return /[\u4e00-\u9fa5]/.test(utf8) ? utf8 : name;
}

function formatSize(bytes) {
  if (!bytes && bytes !== 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/* ------------------------------------------------------------------ */
/* 数据层（JSON 文件，原子写入）                                        */
/* ------------------------------------------------------------------ */

let db = null;

function emptyDB() {
  return {
    users: [],
    scripts: [],
    notices: [],
    // 首页公告：只保留当前这一条，所有人首页顶部滚动显示
    announcement: null,
    // 认领流水：用来统计「今天认领了几次」、以及事后追查谁在反复领了又退
    claimLogs: [],
    seq: { user: 0, script: 0 },
  };
}

function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    db = emptyDB();
    // SEED=0 时不写入演示剧本，只创建管理员账号（生产环境推荐）
    if (process.env.SEED === '0') {
      createAdminOnly();
    } else {
      seedDB();
    }
    saveDB();
    return;
  }
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db.users = db.users || [];
    db.scripts = db.scripts || [];
    db.notices = db.notices || [];
    db.announcement = db.announcement || null;
    db.claimLogs = db.claimLogs || [];
    db.seq = db.seq || { user: 0, script: 0 };

    // 兼容修复：老数据的认领记录没有 phase 字段，按状态推断一次并落盘
    let phasePicked = false;
    db.scripts.forEach((script) => {
      (script.claims || []).forEach((c) => {
        if (isPhase(c.phase)) return;
        c.phase = claimPhase(c);
        c.history = c.history || [];
        phasePicked = true;
      });
    });
    if (phasePicked) console.log('[db] 已为历史认领记录补齐创作阶段（' + PHASE_KEYS.map((k) => PHASE_TEXT[k]).join(' / ') + '）');

    // 兼容修复：历史数据若存在重复剧本 ID，重新分配并抬高序号
    const seen = new Set();
    let repaired = false;
    db.scripts.forEach((script) => {
      if (seen.has(script.id)) {
        db.seq.script = (db.seq.script || 0) + 1;
        script.id = `S${1000 + db.seq.script}`;
        repaired = true;
      }
      seen.add(script.id);
    });
    if ((db.seq.script || 0) < db.scripts.length) db.seq.script = db.scripts.length;

    // 兼容修复：老数据没有上传人信息，按 createdBy 反查补上
    let patched = false;
    db.scripts.forEach((script) => {
      if (script.createdByName) return;
      const u = db.users.find((x) => x.id === script.createdBy);
      script.createdByName = u ? u.name : '内容管理员';
      script.createdByRole = u ? u.role : 'admin';
      patched = true;
    });

    if (repaired || patched || phasePicked) {
      if (repaired) console.warn('[db] 检测到重复剧本 ID，已自动修复');
      saveDB();
    }
  } catch (err) {
    console.error('[db] 读取失败，使用空库：', err.message);
    db = emptyDB();
  }
}

let saveTimer = null;
function saveDB() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = `${DB_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(tmp, DB_FILE);
  }, 60);
}

function flushDB() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

function nextId(kind) {
  db.seq[kind] = (db.seq[kind] || 0) + 1;
  return db.seq[kind];
}

/* ------------------------------------------------------------------ */
/* 会话：签名 Cookie，无状态                                             */
/* ------------------------------------------------------------------ */

const SECRET = (() => {
  if (!fs.existsSync(SECRET_FILE)) {
    fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex'), 'utf8');
  }
  return fs.readFileSync(SECRET_FILE, 'utf8').trim();
})();

const SESSION_TTL = 7 * 24 * 3600 * 1000;

function signSession(userId) {
  const payload = Buffer.from(
    JSON.stringify({ uid: userId, exp: Date.now() + SESSION_TTL }),
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function readSession(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  raw.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx < 0) return;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

function attachUser(req, res, next) {
  const token = parseCookies(req).sid;
  const session = readSession(token);
  req.user = session ? db.users.find((u) => u.id === session.uid) || null : null;
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: '请先登录' });
  if (req.user.status === 'disabled') {
    return res.status(403).json({
      error: req.user.disabledReason ? `账号已停用：${req.user.disabledReason}` : '账号已停用',
      autoDisabled: !!req.user.autoDisabled,
    });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: '请先登录' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' });
  next();
}

/* ------------------------------------------------------------------ */
/* 上传                                                                 */
/* ------------------------------------------------------------------ */

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(fixFileName(file.originalname)).toLowerCase() || '.docx';
    const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
    // 记一笔：请求中途被 multer 打断（超数量 / 超体积 / 格式不符）时，
    // 靠这个列表把已经落盘的文件清掉，不留孤儿文件
    (req.savedFiles = req.savedFiles || []).push(name);
    cb(null, name);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 60 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const name = fixFileName(file.originalname);
    const ok = /\.(docx|doc)$/i.test(name);
    cb(ok ? null : new Error('只支持 .docx / .doc 格式的剧本文档'), ok);
  },
});

// 批量上传：一次最多 200 个文件（前端会分批发送，避免单个请求过大）
// 可用 BATCH_UPLOAD_LIMIT 环境变量覆盖，便于验收脚本用小限额跑通清理逻辑
const BATCH_UPLOAD_LIMIT = Math.max(1, parseInt(process.env.BATCH_UPLOAD_LIMIT, 10) || 200);

const uploadBatch = multer({
  storage,
  limits: { fileSize: 60 * 1024 * 1024, files: BATCH_UPLOAD_LIMIT },
  fileFilter: (req, file, cb) => {
    const name = fixFileName(file.originalname);
    const ok = /\.(docx|doc)$/i.test(name);
    cb(ok ? null : new Error('只支持 .docx / .doc 格式的剧本文档'), ok);
  },
});

/* ------------------------------------------------------------------ */
/* 业务逻辑                                                             */
/* ------------------------------------------------------------------ */

/**
 * 题材选项。数组顺序就是前端下拉的显示顺序：
 * 前 5 个是重点题材，排在最前面方便快速选中；后面是原有题材。
 * 前端所有题材下拉（大厅筛选 / 新增剧本 / 编辑剧本 / 创建原创剧本）都读这个列表。
 */
const GENRES = [
  '家庭伦理',
  '银发',
  '打脸虐渣',
  '身份互换',
  '系统',
  '甜宠',
  '都市',
  '古装',
  '悬疑',
  '逆袭',
  '复仇',
  '萌宝',
  '战神',
  '脑洞',
  '情感',
];
const TYPES = ['AI真人剧', '真人短剧', '动态漫', 'AI动漫'];

/**
 * 剧本创作阶段（认领后按顺序推进，审核通过即进入下一阶段，驳回留在当前阶段）
 *   策划案 → 一卡（前 10 集）→ 二卡（第 11-20 集）→ 完本（第 21 集到完本）
 * 完本审核通过后整本才算「已通过」，可以标记已售。
 *
 * 只加/减这里的项就能调整阶段数：阶段推进、进度条、筛选、通知文案都从这张表推导，
 * 不要在别处硬编码阶段名或阶段总数。
 */
const PHASES = [
  { key: 'plan', text: '策划案', desc: '故事策划、人设与分集大纲' },
  { key: 'card', text: '一卡', desc: '前 10 集正文' },
  { key: 'card2', text: '二卡', desc: '第 11-20 集正文' },
  { key: 'full', text: '完本', desc: '第 21 集至完本' },
];
const PHASE_KEYS = PHASES.map((p) => p.key);
const PHASE_TEXT = PHASES.reduce((acc, p) => Object.assign(acc, { [p.key]: p.text }), {});
const PHASE_DESC = PHASES.reduce((acc, p) => Object.assign(acc, { [p.key]: p.desc }), {});
const FIRST_PHASE = PHASE_KEYS[0];
const LAST_PHASE = PHASE_KEYS[PHASE_KEYS.length - 1];

const isPhase = (k) => PHASE_KEYS.includes(k);
const nextPhaseKey = (k) => {
  const i = PHASE_KEYS.indexOf(k);
  return i >= 0 && i < PHASE_KEYS.length - 1 ? PHASE_KEYS[i + 1] : null;
};

/**
 * 认领记录当前所处阶段。
 * 老数据没有 phase 字段：已通过 / 已售的按「完本」处理（否则会被误判成刚开头），
 * 其余按「策划案」起步。
 */
function claimPhase(claim) {
  if (claim && isPhase(claim.phase)) return claim.phase;
  const st = claim && claim.review && claim.review.status;
  if (st === 'approved' || st === 'sold') return LAST_PHASE;
  return FIRST_PHASE;
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    status: user.status,
    // 被自动停用时留下原因，管理员在账号列表里能直接看到
    disabledReason: user.disabledReason || '',
    disabledAt: user.disabledAt || null,
    autoDisabled: !!user.autoDisabled,
    phone: user.phone || '',
    note: user.note || '',
    createdAt: user.createdAt,
  };
}

/**
 * 单条认领记录所处的状态：
 *   领取 → 创作中 → 交稿 → 待审核 →（管理员审稿）→ 已驳回 / 已通过 → 已售
 * 审核结论存在 claim.review.status 上；未审核时按「有无交稿」推导。
 *
 * 四阶段（策划案 / 一卡 / 二卡 / 完本）与状态是两条线：
 *   非完本阶段审核通过 → 阶段推进到下一个、review 清空，状态回到「创作中」
 *   完本阶段审核通过   → 整本「已通过」，可以标记已售
 */
function claimStage(claim) {
  const st = claim.review && claim.review.status;
  if (st === 'sold') return 'sold';
  if (st === 'approved') return claimPhase(claim) === LAST_PHASE ? 'approved' : 'writing';
  if (st === 'rejected') return 'rejected';
  return claim.submission ? 'pending' : 'writing';
}

/**
 * 「进入当前状态」的那一刻。
 *
 * 列表里的「更新时间」用的是它，不是 script.updatedAt——改个备注、换个原稿都会刷新
 * updatedAt，但那不算状态变化。状态不同，取的时间点也不同：
 *   已售   → soldAt          （标记售出的时间）
 *   已通过 → approvedAt      （完本审核通过的时间）
 *   已驳回 → reviewedAt      （驳回的时间）
 *   待审核 → 稿件上传时间
 *   创作中 → 认领时间，或者上一阶段刚通过（稿件已归档进 history）的通过时间
 */
function claimStatusAt(claim) {
  if (!claim) return null;
  const r = claim.review || {};
  const stage = claimStage(claim);
  if (stage === 'sold') return r.soldAt || r.reviewedAt || claim.claimedAt || null;
  if (stage === 'approved') return r.approvedAt || r.reviewedAt || claim.claimedAt || null;
  if (stage === 'rejected') return r.reviewedAt || claim.claimedAt || null;
  if (stage === 'pending') {
    return (claim.submission && claim.submission.uploadedAt) || claim.claimedAt || null;
  }
  const history = claim.history || [];
  const h = history[history.length - 1];
  return (
    (h && (h.approvedAt || (h.review && h.review.reviewedAt))) || claim.claimedAt || null
  );
}

/**
 * 剧本来源。
 *  - upload  ：有原稿文件（管理员上传 / 编剧上传）
 *  - original：编剧自己「创建原创剧本」，没有原稿，原稿位永远为空
 * 老数据没有这个字段，一律按 upload 处理。
 */
function scriptOrigin(script) {
  if (!script) return 'upload';
  if (script.origin === 'original') return 'original';
  if (!script.originalFile) return 'original';
  return 'upload';
}

/** 原创剧本且当前没人认领 —— 只有创建者自己能再领回来，不进剧本大厅 */
function isOrphanOriginal(script) {
  return scriptOrigin(script) === 'original' && (script.claims || []).length === 0;
}

/* ---------- 编剧配额 ---------- */

// 编剧手头最多同时持有的剧本数量（含审核中、已驳回、已通过未售；已售出的不再占名额）
const HOLDING_LIMIT = 5;
/**
 * 一天内最多认领几次（含创建原创剧本）。
 * 取消认领不限次数，但「领了又退」会让认领次数快速累积 ——
 * 超过这个数就把账号自动停用，留下记录方便管理员查是谁在刷。
 */
const CLAIM_DAILY_LIMIT = 10;
// 认领流水保留条数（超出后从最旧的开始丢）
const CLAIM_LOG_KEEP = 5000;

/**
 * 手头持有的剧本数：认领了但还没卖掉的都算。
 * 用 claimStage !== 'sold' 判断，而不是只看「创作中」——
 * 否则编剧把 5 本都交上去（待审核）就能再领 5 本，等于没有上限。
 */
function holdingCountOf(writerId) {
  return db.scripts.reduce(
    (n, s) =>
      n +
      s.claims.filter((c) => String(c.writerId) === String(writerId) && claimStage(c) !== 'sold').length,
    0,
  );
}

/** 今天（自然日）该编剧认领了几次（含已经取消掉的） */
function claimCountToday(writerId) {
  const today = localDateKey(nowISO());
  return (db.claimLogs || []).filter(
    (l) => String(l.userId) === String(writerId) && localDateKey(l.at) === today,
  ).length;
}

/** 记一条认领流水：谁、哪本、什么时候 */
function pushClaimLog(user, script) {
  db.claimLogs = db.claimLogs || [];
  db.claimLogs.push({
    userId: user.id,
    userName: user.name || user.username,
    scriptId: script.id,
    scriptTitle: script.title,
    at: nowISO(),
  });
  if (db.claimLogs.length > CLAIM_LOG_KEEP) {
    db.claimLogs = db.claimLogs.slice(-CLAIM_LOG_KEEP);
  }
}

/**
 * 自动停用账号，并留下原因（管理员在「编剧账号」里能看到，也能一键恢复）。
 * 注意：requireAuth 每次请求都会查库里的 status，所以停用对已登录的会话立即生效。
 */
function autoDisableWriter(user, reason) {
  user.status = 'disabled';
  user.disabledAt = nowISO();
  user.disabledReason = reason;
  user.autoDisabled = true;
}

/* ---------- 认领超时：N 天没交策划案 / 驳回后 N 天没重交，自动取消认领 ---------- */

/**
 * 认领后多少天还没提交策划案，就自动把认领收回（剧本回到「待认领」）。
 * 只卡「策划案」这一关：交过策划案的（在审 / 被驳回 / 已推进到后续阶段）不受影响，
 * 否则编剧辛辛苦苦写的一卡、二卡、完本会被误收走。
 */
const CLAIM_PLAN_DEADLINE_DAYS = Number(process.env.CLAIM_PLAN_DEADLINE_DAYS || 5);

/**
 * 稿件被驳回后，多少天没重新提交也自动收回。
 * 只算「已驳回」这一种状态：重新交稿后状态会回到待审核 / 已通过，就不在清理范围内了。
 * 完本阶段除外 —— 完本一律不能释放（见 /release），稿子已经写到最后一步，
 * 收走等于把成果丢掉；管理员要调整得先撤销审核结论。
 */
const CLAIM_REJECT_DEADLINE_DAYS = Number(process.env.CLAIM_REJECT_DEADLINE_DAYS || 5);
// 每天几点跑一次（本地时间 0-23），默认凌晨 3 点，避开使用高峰
const CLAIM_SWEEP_HOUR = Math.min(23, Math.max(0, Number(process.env.CLAIM_SWEEP_HOUR || 3)));
// 自动任务总开关（0 = 只保留管理员手动触发）
const CLAIM_AUTO_RELEASE = flag(process.env.CLAIM_AUTO_RELEASE, true);

const DAY_MS = 24 * 3600 * 1000;

/**
 * 认领还剩几天到期（只有「策划案阶段 + 还没交过稿」才有意义）。
 * 返回 null 表示这条认领不受超时规则约束；0 表示已经过期（等下一次扫描释放）。
 */
function planDaysLeft(claim, now = Date.now()) {
  if (!claim) return null;
  if (claimPhase(claim) !== FIRST_PHASE) return null;
  if (claim.submission) return null;
  const at = Date.parse(claim.claimedAt || '');
  if (!at) return null;
  return Math.max(0, Math.ceil(CLAIM_PLAN_DEADLINE_DAYS - (now - at) / DAY_MS));
}

/**
 * 驳回后还剩几天到期（只有「已驳回 + 非完本阶段」才有意义）。
 * 从管理员驳回的时间点算，不是从认领时间算 —— 编剧可能写了很久才被驳回。
 */
function rejectDaysLeft(claim, now = Date.now()) {
  if (!claim) return null;
  if (claimStage(claim) !== 'rejected') return null;
  if (claimPhase(claim) === LAST_PHASE) return null;
  const at = Date.parse((claim.review && claim.review.reviewedAt) || '');
  if (!at) return null;
  return Math.max(0, Math.ceil(CLAIM_REJECT_DEADLINE_DAYS - (now - at) / DAY_MS));
}

/**
 * 找出所有「认领超过 N 天、还没交过策划案」的认领。
 * 三个条件缺一不可：
 *   1. 当前阶段还是策划案（已经推进到一卡 / 二卡 / 完本的不管）
 *   2. 这个阶段没交过稿（交过被驳回的不算 —— 那是编剧在改，不是没动静）
 *   3. 认领时间超过 N 天（老数据没有 claimedAt 的跳过，宁可不清也不误清）
 */
function findExpiredPlanClaims(now = Date.now()) {
  const out = [];
  (db.scripts || []).forEach((script) => {
    (script.claims || []).forEach((claim) => {
      if (claimPhase(claim) !== FIRST_PHASE) return;
      if (claim.submission) return;
      if (claimStage(claim) === 'sold') return;
      const at = Date.parse(claim.claimedAt || '');
      if (!at) return;
      const days = (now - at) / DAY_MS;
      if (days < CLAIM_PLAN_DEADLINE_DAYS) return;
      out.push({ script, claim, days });
    });
  });
  return out;
}

/**
 * 找出所有「被驳回超过 N 天、还没重新提交」的认领。
 * 四个条件缺一不可：
 *   1. 当前状态是「已驳回」（重新交稿后会变回待审核 / 已通过，自然出局）
 *   2. 不是完本阶段（完本一律不释放）
 *   3. 有驳回时间（老数据没有 reviewedAt 的跳过，宁可不清也不误清）
 *   4. 距驳回时间超过 N 天
 */
function findExpiredRejectedClaims(now = Date.now()) {
  const out = [];
  (db.scripts || []).forEach((script) => {
    (script.claims || []).forEach((claim) => {
      if (claimStage(claim) !== 'rejected') return;
      const phase = claimPhase(claim);
      if (phase === LAST_PHASE) return;
      const reviewedAt = (claim.review && claim.review.reviewedAt) || '';
      const at = Date.parse(reviewedAt);
      if (!at) return;
      const days = (now - at) / DAY_MS;
      if (days < CLAIM_REJECT_DEADLINE_DAYS) return;
      out.push({ script, claim, days, phase, reviewedAt });
    });
  });
  return out;
}

/**
 * 跑一次扫描：把「超时未交策划案」和「驳回后超时没重交」的认领释放掉，各发一条通知。
 * 幂等 —— 释放过的认领已经不挂在剧本上了，重复跑不会重复归档。
 *
 * 返回结构按规则分开报，方便运维看是哪条规则清的：
 *   { plan: { deadlineDays, released[] }, rejected: { deadlineDays, released[] } }
 */
function sweepExpiredClaims({ dryRun = false, now = Date.now() } = {}) {
  const planExpired = findExpiredPlanClaims(now);
  const rejectedExpired = findExpiredRejectedClaims(now);
  const report = {
    checkedAt: new Date(now).toISOString(),
    dryRun,
    plan: { deadlineDays: CLAIM_PLAN_DEADLINE_DAYS, released: [] },
    rejected: { deadlineDays: CLAIM_REJECT_DEADLINE_DAYS, released: [] },
  };

  planExpired.forEach(({ script, claim, days }) => {
    report.plan.released.push({
      scriptId: script.id,
      scriptTitle: script.title,
      writerId: claim.writerId,
      writerName: claim.writerName,
      claimedAt: claim.claimedAt,
      days: Math.floor(days),
    });
    if (dryRun) return;

    const reason = `认领 ${CLAIM_PLAN_DEADLINE_DAYS} 天未提交策划案，系统自动取消认领`;
    releaseClaimRecord(script, claim, {
      releasedBy: null,
      releasedByName: '系统自动任务',
      byAdmin: true,
      auto: true,
      reason,
    });
    // 通知编剧：不然他登录后发现本子没了，只会以为系统出问题
    pushNotice({
      userId: claim.writerId,
      script,
      claim,
      phase: FIRST_PHASE,
      result: 'expired',
      comment: reason,
    });
  });

  rejectedExpired.forEach(({ script, claim, days, phase, reviewedAt }) => {
    const phaseText = PHASE_TEXT[phase] || '';
    report.rejected.released.push({
      scriptId: script.id,
      scriptTitle: script.title,
      writerId: claim.writerId,
      writerName: claim.writerName,
      phase,
      phaseText,
      reviewedAt,
      days: Math.floor(days),
    });
    if (dryRun) return;

    const reason = `${phaseText}稿件驳回后 ${CLAIM_REJECT_DEADLINE_DAYS} 天未重新提交，系统自动取消认领`;
    releaseClaimRecord(script, claim, {
      releasedBy: null,
      releasedByName: '系统自动任务',
      byAdmin: true,
      auto: true,
      reason,
    });
    pushNotice({
      userId: claim.writerId,
      script,
      claim,
      phase,
      result: 'rejected-expired',
      comment: reason,
    });
  });

  if (planExpired.length || rejectedExpired.length) saveDB();
  return report;
}

/**
 * 每天跑一次（默认凌晨 3 点，本地时间）。
 * 启动后先补跑一次：服务可能停过几天，开机后立刻把该清的清掉。
 * 扫描是幂等的，多跑几次没有副作用。
 */
function scheduleClaimSweep() {
  if (!CLAIM_AUTO_RELEASE) {
    console.log('[认领超时] 自动释放已关闭（CLAIM_AUTO_RELEASE=0）');
    return;
  }

  const startup = setTimeout(() => {
    try {
      const r = sweepExpiredClaims();
      const n = r.plan.released.length + r.rejected.released.length;
      if (n) {
        console.log(
          `[认领超时] 启动检查：释放 ${r.plan.released.length} 个未交策划案、${r.rejected.released.length} 个驳回后未重交的认领`,
        );
      }
    } catch (e) {
      console.error('[认领超时] 启动检查失败', e);
    }
  }, 15 * 1000);
  if (startup.unref) startup.unref();

  const tick = () => {
    try {
      const r = sweepExpiredClaims();
      console.log(
        `[认领超时] 每日检查完成，释放 ${r.plan.released.length} 个未交策划案、${r.rejected.released.length} 个驳回后未重交的认领`,
      );
    } catch (e) {
      console.error('[认领超时] 每日检查失败', e);
    }
    arm();
  };

  function arm() {
    const now = new Date();
    const next = new Date(now);
    next.setHours(CLAIM_SWEEP_HOUR, 0, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    const timer = setTimeout(tick, next - now);
    if (timer.unref) timer.unref();
    console.log(
      `[认领超时] 下次检查 ${localDateKey(next.toISOString())} ${String(CLAIM_SWEEP_HOUR).padStart(2, '0')}:00（满 ${CLAIM_PLAN_DEADLINE_DAYS} 天未交策划案 / 驳回后满 ${CLAIM_REJECT_DEADLINE_DAYS} 天未重交自动释放，完本除外）`,
    );
  }

  arm();
}

const STAGE_TEXT = {
  open: '待认领',
  writing: '创作中',
  pending: '待审核',
  rejected: '已驳回',  approved: '已通过',
  sold: '已售',
};

// 剧本级状态按优先级聚合：已售 > 已通过 > 待审核 > 已驳回 > 创作中
const STAGE_PRIORITY = ['sold', 'approved', 'pending', 'rejected', 'writing'];

function scriptStatus(script) {
  const claims = script.claims || [];
  if (!claims.length) return 'open';
  const stages = claims.map(claimStage);
  return STAGE_PRIORITY.find((s) => stages.includes(s)) || 'writing';
}

/**
 * 剧本级的「状态更新时间」：
 *   待认领（没人认领）→ 最后一次释放的时间，从没被领过就是创建时间
 *   其余 → 处在当前状态的那条认领的状态时间（多编剧取最新的那条）
 */
function statusUpdatedAt(script) {
  const status = scriptStatus(script);
  const claims = script.claims || [];
  if (!claims.length) {
    const rel = (script.releases || [])
      .map((r) => r.releasedAt)
      .filter(Boolean)
      .sort();
    return rel.length ? rel[rel.length - 1] : script.createdAt || null;
  }
  const times = claims
    .filter((c) => claimStage(c) === status)
    .map(claimStatusAt)
    .filter(Boolean)
    .sort();
  return times.length ? times[times.length - 1] : script.updatedAt || script.createdAt || null;
}

const STATUS_TEXT = STAGE_TEXT;

/**
 * 列表排序的状态分组（数字小的排前面）：
 *   1 进行中：创作中 / 待审核 / 已驳回 / 已通过
 *     —— 已通过就是「完本审完了、还没标记售出」，项目还没收尾，算进行中
 *   2 待认领：还没人接，等分配
 *   3 已售  ：真正结束的，沉到最底
 * 组内再按「更新时间」倒序，最近有动静的靠上。
 */
const STATUS_GROUP = { writing: 1, pending: 1, rejected: 1, approved: 1, open: 2, sold: 3 };

/**
 * 初审通过后编剧还可以继续上传后续内容，这时稿件版本会大于「已审版本」，
 * 需要管理员复核一次。用于在列表里打「新版本待复核」标记。
 */
function claimNeedsReview(claim) {
  const r = claim.review;
  if (!r || !claim.submission) return false;
  if (r.status !== 'approved') return false;
  return (claim.submission.version || 1) > (r.reviewedVersion || 1);
}

/** 已完成的阶段（审核通过后被归档进 history） */
function phaseHistoryOf(claim) {
  return (claim.history || []).map((h) => ({
    id: h.id || `${claim.id}-${h.phase}`,
    phase: h.phase,
    phaseText: PHASE_TEXT[h.phase] || h.phase,
    approvedAt: h.approvedAt || (h.review && h.review.reviewedAt) || null,
    reviewedByName: (h.review && h.review.reviewedByName) || '',
    comment: (h.review && h.review.comment) || '',
    fileName: (h.submission && h.submission.originalName) || '',
    version: (h.submission && h.submission.version) || 1,
    uploadedAt: (h.submission && h.submission.uploadedAt) || null,
  }));
}

/**
 * 剧本级的当前阶段（列表里展示用）。
 * 多个编剧同时认领时，优先展示「最需要处理」的那条认领的阶段：
 * 待审核 > 已驳回 > 创作中 > 已通过 > 已售。
 */
const PHASE_FOCUS_ORDER = ['pending', 'rejected', 'writing', 'approved', 'sold'];

function scriptPhase(script) {
  const claims = script.claims || [];
  if (!claims.length) return null;
  const sorted = claims
    .slice()
    .sort(
      (a, b) =>
        PHASE_FOCUS_ORDER.indexOf(claimStage(a)) - PHASE_FOCUS_ORDER.indexOf(claimStage(b)),
    );
  const c = sorted[0];
  const key = claimPhase(c);
  return { key, text: PHASE_TEXT[key], desc: PHASE_DESC[key] };
}

function publicScript(script, viewer) {
  const isAdmin = viewer && viewer.role === 'admin';
  const claims = script.claims.map((c) => {
    const phase = claimPhase(c);
    const stage = claimStage(c);
    return {
      id: c.id,
      writerId: c.writerId,
      writerName: c.writerName,
      claimedAt: c.claimedAt,
      submittedAt: c.submission ? c.submission.uploadedAt : null,
      // 策划案交稿期限：还剩几天（null = 不受限，比如已经交过策划案）
      planDeadlineDays: CLAIM_PLAN_DEADLINE_DAYS,
      planDaysLeft: planDaysLeft(c),
      // 驳回后重新交稿期限：还剩几天（null = 不是已驳回 / 完本阶段不受限）
      rejectDeadlineDays: CLAIM_REJECT_DEADLINE_DAYS,
      rejectDaysLeft: rejectDaysLeft(c),
      stage,
      stageText: STAGE_TEXT[stage],
      // 当前阶段（策划案 / 一卡 / 二卡 / 完本）与进度
      phase,
      phaseText: PHASE_TEXT[phase],
      phaseDesc: PHASE_DESC[phase],
      phaseIndex: PHASE_KEYS.indexOf(phase) + 1,
      phaseTotal: PHASE_KEYS.length,
      nextPhaseText: PHASE_TEXT[nextPhaseKey(phase)] || '',
      phasesDone: phaseHistoryOf(c),
      // 编剧能不能自己取消认领：创作中 / 已驳回，且还没到完本阶段
      canRelease:
        stage !== 'sold' && phase !== LAST_PHASE && (stage === 'writing' || stage === 'rejected'),
      // 管理员能不能移除认领：完本阶段和已售都不行
      canRemove: stage !== 'sold' && phase !== LAST_PHASE,
      // 账号被删除后由管理员接手的认领
      transferredFrom: c.transferredFrom
        ? { name: c.transferredFrom.writerName || '', at: c.transferredFrom.at || null }
        : null,
      // 初审通过后又有新版本上来，等待管理员复核
      needsReview: claimNeedsReview(c),
      reviewedVersion: (c.review && c.review.reviewedVersion) || 0,
      review: c.review
        ? {
            status: c.review.status,
            comment: c.review.comment || '',
            reviewedAt: c.review.reviewedAt || null,
            reviewedByName: c.review.reviewedByName || '',
            approvedAt: c.review.approvedAt || null,
            soldAt: c.review.soldAt || null,
          }
        : null,
      submission: c.submission
        ? {
            originalName: c.submission.originalName,
            size: c.submission.size,
            sizeText: formatSize(c.submission.size),
            uploadedAt: c.submission.uploadedAt,
            note: c.submission.note || '',
            version: c.submission.version,
            // 下载状态记在「这一版稿件」上：编剧交了新版就是一个新 submission，
            // 下载状态自然回到未下载，管理员必须重新看一遍
            downloaded: !!c.submission.downloadedAt,
            downloadedAt: c.submission.downloadedAt || null,
            downloadedByName: c.submission.downloadedByName || '',
          }
        : null,
    };
  });
  const sp = scriptPhase(script);
  return {
    id: script.id,
    title: script.title,
    type: script.type,
    genre: script.genre,
    tags: script.tags,
    remark: script.remark,
    claimLimit: script.claimLimit,
    createdAt: script.createdAt,
    updatedAt: script.updatedAt,
    // 列表里显示的「更新时间」：进入当前状态的时间，前端优先用这个
    statusUpdatedAt: statusUpdatedAt(script),
    // 剧本来源：upload = 上传了原稿；original = 编剧创建的空原稿原创剧本
    origin: scriptOrigin(script),
    originText: scriptOrigin(script) === 'original' ? '原创' : '上传',
    // 原创剧本的创意简介（没有原稿，靠这段文字判断题材与故事走向）
    synopsis: script.synopsis || '',
    status: scriptStatus(script),
    statusText: STATUS_TEXT[scriptStatus(script)],
    // 列表里的「阶段」列
    phase: sp ? sp.key : null,
    phaseText: sp ? sp.text : '',
    phaseDesc: sp ? sp.desc : '',
    claimCount: script.claims.length,
    claims,
    // 上传人：管理员上传显示「管理员」，编剧自传显示编剧名
    uploader: {
      id: script.createdBy,
      name: script.createdByName || '内容管理员',
      role: script.createdByRole || 'admin',
    },
    originalFile: script.originalFile
      ? {
          originalName: script.originalFile.originalName,
          size: script.originalFile.size,
          sizeText: formatSize(script.originalFile.size),
          uploadedAt: script.originalFile.uploadedAt,
        }
      : null,
    mine: viewer ? script.claims.some((c) => c.writerId === viewer.id) : false,
    // 用映射后的版本，前端才能读到 stage / review
    myClaim: viewer ? claims.find((c) => c.writerId === viewer.id) || null : null,
    // 释放记录：剧本只流转不删除，被取消认领的稿件都归档在这里（管理员可见）
    releaseCount: (script.releases || []).length,
    // 创建者已注销的原创剧本：没有原稿、没人能再认领，管理员可直接删除
    orphaned: !!script.orphanedAt,
    orphanedReason: script.orphanedReason || '',
    // 只有「没人认领过、也没有任何记录」的空剧本才允许删（纠正误传用）；
    // 创建者已注销的原创剧本没人能再认领，也放行删除
    canDelete:
      isAdmin &&
      (FEATURE.scriptDelete ||
        (script.claims.length === 0 && (script.releases || []).length === 0) ||
        !!script.orphanedAt),
    releases: isAdmin
      ? (script.releases || []).map((r) => ({
          claimId: r.claimId,
          writerName: r.writerName,
          claimedAt: r.claimedAt,
          phase: r.phase,
          phaseText: PHASE_TEXT[r.phase] || '',
          stage: r.stage,
          releasedAt: r.releasedAt,
          releasedBy: r.releasedBy || null,
          releasedByName: r.releasedByName || '',
          byAdmin: !!r.releasedByAdmin,
          // 系统自动取消认领（超时未交策划案）与人工取消区分开
          auto: !!r.auto,
          reason: r.reason || '',
          // 因编剧账号注销而释放（稿件文件已删）
          accountDeleted: !!r.accountDeleted,
          filesDeleted: !!r.filesDeleted,
          hadSubmission: !!r.submission,
          fileName: (r.submission && r.submission.originalName) || '',
        }))
      : [],
    canClaim:
      !!viewer &&
      viewer.role === 'writer' &&
      !script.claims.some((c) => c.writerId === viewer.id) &&
      script.claims.length < script.claimLimit &&
      // 手头已满 5 本（含审核中）就不能再领，按钮直接置灰，不用等提交才报错
      holdingCountOf(viewer.id) < HOLDING_LIMIT &&
      // 原创剧本（原稿为空）只有创建者能认领，别人领了也无从下手
      (scriptOrigin(script) !== 'original' ||
        String(script.createdBy) === String(viewer.id)),
    // 我创建的（用于「我的剧本」显示自己创建但已释放的原创剧本）
    createdByMe: !!viewer && String(script.createdBy) === String(viewer.id),
    // 没有原稿 = 不能对比、不能下载原稿、不能在线浏览
    hasOriginal: !!script.originalFile,
  };
}

function sanitizeScriptPayload(body) {
  const claimLimit = Math.min(20, Math.max(1, parseInt(body.claimLimit, 10) || 1));
  return {
    title: String(body.title || '').trim(),
    type: String(body.type || 'AI真人剧').trim(),
    genre: String(body.genre || '都市').trim(),
    tags: String(body.tags || '').trim(),
    remark: String(body.remark || '').trim(),
    claimLimit,
  };
}

/* ------------------------------------------------------------------ */
/* 审核消息通知                                                         */
/* ------------------------------------------------------------------ */

/**
 * 给编剧发一条审核通知（只发给编剧，管理员不需要）。
 * 通知文案在前端拼（这里存结构化的剧本名 / 阶段 / 结论），方便以后改措辞。
 */
function pushNotice({ userId, script, claim, phase, result, comment }) {
  if (!userId) return;
  const user = db.users.find((u) => String(u.id) === String(userId));
  if (!user || user.role !== 'writer') return;
  const key = isPhase(phase) ? phase : FIRST_PHASE;
  db.notices.unshift({
    id: `N${Date.now()}${Math.floor(Math.random() * 1000)}`,
    userId: user.id,
    scriptId: script.id,
    scriptTitle: script.title,
    claimId: claim.id,
    phase: key,
    phaseText: PHASE_TEXT[key],
    result, // approved / rejected
    comment: String(comment || ''),
    createdAt: nowISO(),
    readAt: null,
  });
  // 只留最近 2000 条，避免 JSON 无限膨胀
  if (db.notices.length > 2000) db.notices.length = 2000;
}

function myNotices(userId) {
  return db.notices.filter((n) => String(n.userId) === String(userId));
}

/* ------------------------------------------------------------------ */
/* 种子数据                                                             */
/* ------------------------------------------------------------------ */

const SEED_SCRIPTS = [
  ['七零娇妻：末世里的掌珠', 'AI真人剧', '甜宠', '都市 / 女强', '红果短剧：0.3 万', '', 3],
  ['六零六媳妇一胎两宝', 'AI真人剧', '都市', '都市 / 家庭', '红果短剧：10 万', '头部项目，优先分配', 3],
  ['坏娇娘觉醒后杀疯了', 'AI真人剧', '古装', '古装 / 复仇', '红果短剧：0.5 万', '', 3],
  ['纪子修好总裁做奶奶', 'AI真人剧', '甜宠', '都市 / 甜宠', '抖音短剧：15 万', '', 3],
  ['千金偷听我心声后', 'AI真人剧', '都市', '都市 / 脑洞', '红果短剧：0.5 万', '', 2],
  ['The Big Shot Chains: The Tuna and the Twins', 'AI真人剧', '逆袭', '男频 / 战神', '红果短剧：0.3 万', '', 3],
  ['The Wolf King’s Secret Triplets', 'AI真人剧', '萌宝', '男频 / 萌宝', '抖音短剧：20 万', '', 3],
  ['三岁小祖宗，手撕三块渣', 'AI真人剧', '萌宝', '都市 / 萌宝', '红果短剧：0.5 万', '', 3],
  ['睡完就走？傅爷，我怀了双胞胎', 'AI真人剧', '甜宠', '都市 / 甜宠', '红果短剧：8 万', '需重写前 10 集', 3],
  ['流放路上，我靠空间养活全家', 'AI真人剧', '古装', '古装 / 种田', '红果短剧：0.5 万', '', 3],
  ['一纸婚书成真夫妻', 'AI真人剧', '甜宠', '都市 / 甜宠', '红果短剧：1.2 万', '', 2],
  ['前夫跪求我复婚那天', 'AI真人剧', '复仇', '都市 / 复仇', '红果短剧：0.8 万', '', 3],
  ['退婚后我成了大佬白月光', 'AI真人剧', '逆袭', '都市 / 逆袭', '红果短剧：0.6 万', '', 3],
  ['全家读我心声后赢麻了', 'AI真人剧', '脑洞', '都市 / 脑洞', '红果短剧：0.5 万', '', 3],
  ['穿越成反派他娘', 'AI真人剧', '古装', '古装 / 脑洞', '红果短剧：0.4 万', '', 2],
  ['离婚后前夫天天蹲我家门口', 'AI真人剧', '情感', '都市 / 情感', '红果短剧：0.5 万', '', 3],
];

// 演示数据：前几条交稿分别停在流转的不同环节（null 表示停在「待审核」）
// phase 表示当前所处创作阶段；history: true 表示造一条「策划案已通过」的归档记录
const DEMO_REVIEWS = [
  null,
  { status: 'approved', phase: 'full', history: true },
  { status: 'sold', phase: 'full', history: true },
  { status: 'rejected', phase: 'card', history: true, comment: '第 8 集冲突不够，节奏拖沓，请重写前 10 集' },
  { status: null, phase: 'card', history: true },
];

function createAdminOnly() {
  const username = process.env.ADMIN_USERNAME || 'admin';
  const password = process.env.ADMIN_PASSWORD || 'admin123';
  db.users.push({
    id: nextId('user'),
    username,
    name: '内容管理员',
    role: 'admin',
    status: 'active',
    password: hashPassword(password),
    phone: '',
    note: '初始管理员',
    createdAt: nowISO(),
  });
  console.log(
    `[init] 已创建管理员账号 ${username}，初始密码：${password}（请登录后立即在账号设置中修改）`,
  );
}

function seedDB() {
  const admin = {
    id: nextId('user'),
    username: 'admin',
    name: '内容管理员',
    role: 'admin',
    status: 'active',
    password: hashPassword('admin123'),
    phone: '13800000000',
    note: '系统内置管理员',
    createdAt: nowISO(),
  };
  db.users.push(admin);

  const writers = [
    ['bianju01', '初七', '13900000001'],
    ['bianju02', '三月', '13900000002'],
    ['bianju03', '姜子', '13900000003'],
    ['bianju04', '江舟', '13900000004'],
    ['bianju05', '宋瑶', '13900000005'],
    ['bianju06', 'Melody', '13900000006'],
  ].map(([username, name, phone]) => ({
    id: nextId('user'),
    username,
    name,
    role: 'writer',
    status: 'active',
    password: hashPassword('123456'),
    phone,
    note: '',
    createdAt: nowISO(),
  }));
  db.users.push(...writers);

  const sampleFiles = fs.existsSync(SAMPLE_DIR)
    ? fs.readdirSync(SAMPLE_DIR).filter((f) => /\.docx$/i.test(f))
    : [];

  const claimPlan = [
    [0, 1, 2],
    [0],
    [1, 3],
    [2],
    [],
    [1],
    [0, 4],
    [],
    [5],
    [2, 3],
    [0],
    [],
    [4],
    [],
    [1],
    [],
  ];

  let usedRevised = false;
  let subSeq = 0;
  SEED_SCRIPTS.forEach((row, index) => {
    const [title, type, genre, tags, , remark] = row;
    const claimLimit = 1; // 默认一本剧本只分配给一位编剧
    // 种子剧本的创建/认领时间都压在最近 4 天内：
    // 认领满 5 天没交策划案会被自动释放（见 CLAIM_PLAN_DEADLINE_DAYS），
    // 种子数据要是造在几周前，一启动就会被清光，演示效果全没了。
    const created = new Date(Date.now() - (SEED_SCRIPTS.length - index) * 6 * 3600 * 1000);
    const sample = sampleFiles.length ? sampleFiles[index % sampleFiles.length] : null;
    let originalFile = null;
    if (sample) {
      const storedName = `${Date.now()}-${index}-${crypto.randomBytes(4).toString('hex')}.docx`;
      fs.copyFileSync(path.join(SAMPLE_DIR, sample), path.join(UPLOAD_DIR, storedName));
      originalFile = {
        storedName,
        originalName: `${title}.docx`,
        size: fs.statSync(path.join(UPLOAD_DIR, storedName)).size,
        uploadedAt: created.toISOString(),
      };
    }

    const claims = (claimPlan[index] || []).slice(0, claimLimit).map((writerIdx, i) => {
      const writer = writers[writerIdx];
      const claimedAt = new Date(created.getTime() + (i + 1) * 3600 * 1000).toISOString();
      return {
        id: `C${index + 1}-${i + 1}`,
        writerId: writer.id,
        writerName: writer.name,
        claimedAt,
        phase: FIRST_PHASE,
        history: [],
        submission: null,
      };
    });

    // 给前几条剧本造交稿记录；若有配套的「修改稿」样本，就用它，开箱即可看到对比效果
    const revised = sample
      ? path.join(SAMPLE_DIR, 'diff', sample.replace(/\.docx$/i, '-修改稿.docx'))
      : null;
    const hasRevised = !!revised && fs.existsSync(revised);
    // 只给第一个有配套修改稿的剧本造差异交稿，其余保持「原样交稿」
    const useRevised = hasRevised && !usedRevised;
    if (useRevised) usedRevised = true;

    if (claims[0] && sample && subSeq < DEMO_REVIEWS.length) {
      const demo = DEMO_REVIEWS[subSeq] || {};
      const writer = claims[0];
      const subAt = new Date(created.getTime() + 6 * 3600 * 1000).toISOString();
      const reviewedAt = new Date(created.getTime() + 12 * 3600 * 1000).toISOString();

      // 阶段：策划案 / 一卡 / 二卡 / 完本
      writer.phase = demo.phase || FIRST_PHASE;

      // 已经过了「策划案」的，造一条归档记录，抽屉里能看到阶段进度
      if (demo.history) {
        const hName = `${Date.now()}-his-${crypto.randomBytes(4).toString('hex')}.docx`;
        fs.copyFileSync(path.join(SAMPLE_DIR, sample), path.join(UPLOAD_DIR, hName));
        writer.history.push({
          id: `H${index + 1}-plan`,
          phase: 'plan',
          phaseText: PHASE_TEXT.plan,
          submission: {
            storedName: hName,
            originalName: `${title}-策划案-${writer.writerName}.docx`,
            size: fs.statSync(path.join(UPLOAD_DIR, hName)).size,
            uploadedAt: new Date(created.getTime() + 3 * 3600 * 1000).toISOString(),
            note: '策划案与人设大纲，请审阅',
            version: 1,
          },
          review: {
            status: 'approved',
            phase: 'plan',
            comment: '方向没问题，可以开始写一卡',
            reviewedAt,
            reviewedBy: admin.id,
            reviewedByName: admin.name,
            reviewedVersion: 1,
          },
          approvedAt: reviewedAt,
        });
      }

      const subName = `${Date.now()}-sub-${crypto.randomBytes(4).toString('hex')}.docx`;
      fs.copyFileSync(useRevised ? revised : path.join(SAMPLE_DIR, sample), path.join(UPLOAD_DIR, subName));
      writer.submission = {
        storedName: subName,
        originalName: `${title}-${PHASE_TEXT[writer.phase]}-${writer.writerName}.docx`,
        size: fs.statSync(path.join(UPLOAD_DIR, subName)).size,
        uploadedAt: subAt,
        note: useRevised ? '改了一版，标了重点段落' : `${PHASE_TEXT[writer.phase]}已完成，麻烦审阅`,
        version: 1,
      };
      // 演示数据：前几条交稿分别停在流转的不同环节
      if (demo.status) {
        writer.review = {
          status: demo.status,
          phase: writer.phase,
          comment: demo.comment || '',
          reviewedAt,
          reviewedBy: admin.id,
          reviewedByName: admin.name,
          reviewedVersion: 1,
          approvedAt: demo.status === 'approved' ? reviewedAt : null,
          soldAt: demo.status === 'sold' ? reviewedAt : null,
        };
      }
      subSeq += 1;
    }

    db.scripts.push({
      id: `S${1000 + nextId('script')}`,
      ...{ title, type, genre, tags, remark, claimLimit },
      createdAt: created.toISOString(),
      updatedAt: created.toISOString(),
      createdBy: admin.id,
      createdByName: admin.name,
      createdByRole: admin.role,
      originalFile,
      claims,
    });
  });
}

/* ------------------------------------------------------------------ */
/* Express 应用                                                         */
/* ------------------------------------------------------------------ */

const app = express();
app.disable('x-powered-by');
// 反向代理（Nginx）后运行，需要信任 X-Forwarded-* 才能识别 https 与真实 IP
app.set('trust proxy', process.env.TRUST_PROXY === '0' ? false : 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(attachUser);

/* ---------- 静态资源 ---------- */

const PUBLIC_DIR = path.join(ROOT, 'public');

/**
 * 资源版本号：取 app.js / styles.css / compare.js 的大小与修改时间算一个短 hash。
 * index.html 里用 `?v=__V__` 引用资源，服务端注入真实值。
 * 这样浏览器可以长期缓存 JS/CSS（省掉每次访问的条件请求），
 * 而一旦改了代码重启，URL 就变了，客户端会自动拉新版本。
 */
const ASSET_VERSION = (() => {
  const parts = ['app.js', 'styles.css', 'compare.js'].map((name) => {
    try {
      const st = fs.statSync(path.join(PUBLIC_DIR, name));
      return `${name}:${st.size}:${Math.round(st.mtimeMs)}`;
    } catch {
      return name;
    }
  });
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 8);
})();

/* ---------- 站点入口：首页是个人日志页，业务系统在 /console ---------- */

/**
 * 备案口径：个人备案的网站内容不能涉及企业 / 团体 / 经营性质。
 * 所以首页（`/`）是一个纯静态的工作日志页，不放任何业务系统入口；
 * 内部使用的剧本管理在 `/console`，不在首页露出链接。
 *
 * 站点名用环境变量 LANDING_SITE_NAME 覆盖，必须与备案时填的「网站名称」一致。
 */
const LANDING_SITE_NAME = process.env.LANDING_SITE_NAME || '工作日志';
// 业务系统入口路径，默认 /console；想更隐蔽可以改成一段随机字符串
const CONSOLE_PATH = ('/' + String(process.env.CONSOLE_PATH || 'console')).replace(/\/+$/, '');

/**
 * ICP 备案号。
 * 号是固定的（管局审核通过后下发就不会变），所以直接内置成默认值，
 * 覆盖安装 / 重启后页脚自动就有，不需要额外配环境变量。
 * 万一以后换主体或换网站序号，用 ICP_NUMBER 环境变量覆盖即可。
 */
const ICP_NUMBER = String(process.env.ICP_NUMBER || '赣ICP备2026029846号-1').trim();
// 工信部备案查询页，页脚备案号统一指向这里
const ICP_LINK = 'https://beian.miit.gov.cn/';

function escapeHtmlText(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

/**
 * 页脚备案号片段：`·` + 指向工信部的链接。
 * 首页和业务系统页脚共用，没有备案号（ICP_NUMBER 被置空）时返回空串，
 * 页脚就只剩版权行，不会留下一个孤零零的分隔点。
 */
function icpFooterHtml() {
  if (!ICP_NUMBER) return '';
  return `<span>·</span><a href="${ICP_LINK}" target="_blank" rel="noopener">${escapeHtmlText(ICP_NUMBER)}</a>`;
}

let indexHtmlCache = null;
function renderIndexHtml() {
  if (indexHtmlCache == null) {
    const raw = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    // index.html 里有两处 __ICP__（登录页 + 主界面页脚），必须全局替换
    indexHtmlCache = raw.replace(/__V__/g, ASSET_VERSION).replace(/__ICP__/g, icpFooterHtml());
  }
  return indexHtmlCache;
}

let landingHtmlCache = null;
function renderLandingHtml() {
  if (landingHtmlCache == null) {
    const raw = fs.readFileSync(path.join(PUBLIC_DIR, 'landing.html'), 'utf8');
    landingHtmlCache = raw
      .replace(/__SITE_NAME__/g, escapeHtmlText(LANDING_SITE_NAME))
      .replace(/__ICP__/g, icpFooterHtml())
      // 用 JSON 形式注入，路径里带引号也不会把脚本写坏
      .replace(/__CONSOLE_PATH_JSON__/g, JSON.stringify(CONSOLE_PATH));
  }
  return landingHtmlCache;
}

/**
 * 业务系统入口的可选口令保护（HTTP Basic）。
 * 只设 CONSOLE_USER / CONSOLE_PASS 时才生效，不设就是原来的样子。
 * 用途：备案审核期间挡住随手点进来的审核员，不让看到后台内容。
 */
const CONSOLE_USER = process.env.CONSOLE_USER || '';
const CONSOLE_PASS = process.env.CONSOLE_PASS || '';

function consoleGuard(req, res, next) {
  if (!CONSOLE_USER || !CONSOLE_PASS) return next();
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Basic ')) {
    const raw = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const idx = raw.indexOf(':');
    if (idx > 0 && raw.slice(0, idx) === CONSOLE_USER && raw.slice(idx + 1) === CONSOLE_PASS) {
      return next();
    }
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="console", charset="UTF-8"');
  return res.status(401).type('text').send('Unauthorized');
}


/**
 * 前端能力开关。
 * 单独出一个小脚本（而不是塞进 index.html 缓存里），
 * 这样改开关重启后立即生效，也不会因为内联脚本影响 HTML 的缓存策略。
 */
app.get('/__feature.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`window.__FEATURE__ = ${JSON.stringify(FEATURE)};`);
});

/**
 * 静态资源预压缩。
 * 启动时把 app.js / styles.css / compare.js 压好放内存：app.js 84KB → 约 21KB。
 * 好处是不依赖反向代理：直接访问 Node 端口（例如 http://IP:5178）也能拿到压缩版。
 * 走 Nginx 时，Nginx 看到已有 Content-Encoding: gzip 不会重复压缩。
 */
const gzAssets = new Map();

const ASSET_TYPES = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

for (const name of ['app.js', 'styles.css', 'compare.js']) {
  try {
    const buf = fs.readFileSync(path.join(PUBLIC_DIR, name));
    gzAssets.set(`/${name}`, {
      raw: buf,
      gz: zlib.gzipSync(buf, { level: 6 }),
      type: ASSET_TYPES[path.extname(name)] || 'application/octet-stream',
    });
  } catch {
    /* 文件不存在就跳过，交给 express.static 兜底 */
  }
}

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const asset = gzAssets.get(req.path);
  if (!asset) return next();

  const etag = `W/"v${ASSET_VERSION}-${asset.raw.length}"`;
  // 用协商缓存而不是强缓存：URL 里的 ?v= 已经能让新版本换地址，
  // 但用户可能直接停在旧标签页 / 旧 URL 上，强缓存 30 天会一直跑旧代码。
  // no-cache + ETag 的结果是：没改动只回 304（几乎不耗流量），改了立刻拿到新文件。
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('ETag', etag);
  res.setHeader('Content-Type', asset.type);

  if (req.headers['if-none-match'] === etag) return res.status(304).end();

  const useGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  const body = useGzip ? asset.gz : asset.raw;
  if (useGzip) res.setHeader('Content-Encoding', 'gzip');
  res.setHeader('Content-Length', body.length);
  if (req.method === 'HEAD') return res.end();
  return res.end(body);
});

// 入口 HTML 不允许直接访问：landing.html 要注入站点名，index.html 要注入资源版本号
app.get('/landing.html', (req, res) => res.redirect(301, '/'));
app.get('/index.html', (req, res) => res.redirect(301, CONSOLE_PATH));

app.use(
  express.static(PUBLIC_DIR, {
    // 关掉默认的 index 处理，让 "/" 走下面的动态渲染（要注入版本号）
    index: false,
    maxAge: '30d',
    setHeaders: (res, filePath) => {
      // 入口 HTML 永远不缓存，保证一上线就是新版本
      if (/\.html$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    },
  }),
);

app.get('/healthz', (req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), scripts: db.scripts.length });
});

/* ---------- 鉴权 ---------- */

// 登录失败限流：同一 IP 10 分钟内最多 8 次失败
const LOGIN_WINDOW = 10 * 60 * 1000;
const LOGIN_MAX_FAIL = 8;
const loginFails = new Map();

function loginBlocked(ip) {
  const entry = loginFails.get(ip);
  if (!entry) return 0;
  if (Date.now() - entry.firstAt > LOGIN_WINDOW) {
    loginFails.delete(ip);
    return 0;
  }
  return entry.count >= LOGIN_MAX_FAIL ? Math.ceil((LOGIN_WINDOW - (Date.now() - entry.firstAt)) / 60000) : 0;
}

function recordLoginFail(ip) {
  const entry = loginFails.get(ip);
  if (!entry || Date.now() - entry.firstAt > LOGIN_WINDOW) {
    loginFails.set(ip, { count: 1, firstAt: Date.now() });
  } else {
    entry.count += 1;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginFails) {
    if (now - entry.firstAt > LOGIN_WINDOW) loginFails.delete(ip);
  }
}, 5 * 60 * 1000).unref();

/**
 * 校验显示名称（姓名）。
 * 名称会出现在「编剧」列、筛选下拉、上传人、审核人里，所以要求：非空、不超 20 字、不与他人重名。
 */
function validateDisplayName(raw, selfId) {
  const name = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!name) return { error: '请输入名称' };
  if (name.length > 20) return { error: '名称最多 20 个字' };
  const dup = db.users.find(
    (u) => String(u.id) !== String(selfId) && String(u.name || '').trim().toLowerCase() === name.toLowerCase(),
  );
  if (dup) return { error: '该名称已被占用，请换一个' };
  return { name };
}

/**
 * 改显示名称，并同步所有「冗余存了名字」的地方。
 * claims[].writerName / script.createdByName / review.reviewedByName 都是当初拷贝进去的，
 * 不同步的话列表里会残留旧名字（筛选走的是 id，所以不会错人，但显示会前后不一致）。
 */
function renameUser(user, rawName) {
  const name = String(rawName || '').replace(/\s+/g, ' ').trim();
  user.name = name;
  for (const script of db.scripts) {
    if (String(script.createdBy) === String(user.id)) script.createdByName = name;
    for (const c of script.claims || []) {
      if (String(c.writerId) === String(user.id)) c.writerName = name;
      if (c.review && String(c.review.reviewedBy) === String(user.id)) c.review.reviewedByName = name;
    }
  }
  return name;
}

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '请输入账号和密码' });

  const ip = req.ip || 'unknown';
  const blockedFor = loginBlocked(ip);
  if (blockedFor) {
    return res.status(429).json({ error: `尝试次数过多，请 ${blockedFor} 分钟后再试` });
  }

  const user = db.users.find((u) => u.username.toLowerCase() === String(username).trim().toLowerCase());
  if (!user || !verifyPassword(password, user.password)) {
    recordLoginFail(ip);
    return res.status(401).json({ error: '账号或密码不正确' });
  }
  if (user.status === 'disabled') {
    return res.status(403).json({
      error: user.disabledReason
        ? `账号已停用：${user.disabledReason}。请联系管理员处理`
        : '账号已停用，请联系管理员',
      disabledReason: user.disabledReason || '',
    });
  }

  loginFails.delete(ip);
  user.lastLoginAt = nowISO();
  saveDB();

  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader(
    'Set-Cookie',
    `sid=${encodeURIComponent(signSession(user.id))}; HttpOnly; Path=/; Max-Age=${SESSION_TTL / 1000}; SameSite=Lax${secure ? '; Secure' : ''}`,
  );
  res.json({ user: publicUser(user) });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  if (!req.user) return res.status(401).json({ error: '未登录' });
  res.json({ user: publicUser(req.user) });
});

app.post('/api/auth/password', requireAuth, (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!verifyPassword(oldPassword || '', req.user.password)) {
    return res.status(400).json({ error: '原密码不正确' });
  }
  if (!newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ error: '新密码至少 6 位' });
  }
  req.user.password = hashPassword(newPassword);
  saveDB();
  res.json({ ok: true });
});

/**
 * 修改自己的显示名称已按客户要求关闭（姓名由管理员在「编剧账号」里维护），
 * 需要临时放开时把 FEATURE.selfRename 置为 true 即可，前端会自动恢复输入框。
 */
app.post('/api/auth/profile', requireAuth, (req, res) => {
  if (!FEATURE.selfRename) {
    return res.status(403).json({ error: '姓名由管理员统一维护，如需修改请联系管理员' });
  }
  const { name } = req.body || {};
  const checked = validateDisplayName(name, req.user.id);
  if (checked.error) return res.status(400).json({ error: checked.error });
  if (checked.name === req.user.name) {
    return res.json({ user: publicUser(req.user), unchanged: true });
  }
  renameUser(req.user, checked.name);
  saveDB();
  res.json({ user: publicUser(req.user) });
});

/* ---------- 审核消息通知 ---------- */

app.get('/api/notices', requireAuth, (req, res) => {
  const mine = myNotices(req.user.id);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  res.json({
    items: mine.slice(0, limit),
    total: mine.length,
    unread: mine.filter((n) => !n.readAt).length,
  });
});

app.get('/api/notices/unread', requireAuth, (req, res) => {
  res.json({ unread: myNotices(req.user.id).filter((n) => !n.readAt).length });
});

/** 打开消息面板即视为「已查看」，红点消除 */
app.post('/api/notices/read', requireAuth, (req, res) => {
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String) : null;
  const at = nowISO();
  let n = 0;
  myNotices(req.user.id).forEach((item) => {
    if (item.readAt) return;
    if (ids && !ids.includes(String(item.id))) return;
    item.readAt = at;
    n += 1;
  });
  if (n) saveDB();
  res.json({ ok: true, marked: n, unread: myNotices(req.user.id).filter((x) => !x.readAt).length });
});

/* ---------- 管理员手动发通知 ---------- */

const MANUAL_NOTICE_MAX = 5000;
const MANUAL_TITLE_MAX = 60;

/**
 * 手动通知复用审核通知的同一套数据（db.notices + 铃铛 + 未读轮询），
 * 只是多了 kind='manual' 和 title / content，不带剧本与阶段。
 */
function pushManualNotice({ userId, title, content, audience, batchId, sentBy, sentByName }) {
  db.notices.unshift({
    id: `N${Date.now()}${Math.floor(Math.random() * 10000)}`,
    kind: 'manual',
    userId,
    title,
    content,
    audience,
    batchId,
    sentBy,
    sentByName,
    createdAt: nowISO(),
    readAt: null,
  });
}

/**
 * 发一条手动通知。
 * body: { audience: 'all' | 'writer', writerId, title, content }
 *   - all   ：发给所有「正常状态」的编剧（停用账号登录不了，不占未读）
 *   - writer：只发给指定编剧
 * 内容只统一换行符、去掉首尾空白，缩进和空行原样保留 —— 模板格式不能被打乱。
 */
app.post('/api/notices/manual', requireAdmin, (req, res) => {
  const body = req.body || {};
  const raw = String(body.content || '');
  const content = raw.replace(/\r\n?/g, '\n').trim();
  if (!content) return res.status(400).json({ error: '请填写通知内容' });
  if (content.length > MANUAL_NOTICE_MAX) {
    return res
      .status(400)
      .json({ error: `通知内容最多 ${MANUAL_NOTICE_MAX} 字（当前 ${content.length} 字）` });
  }
  const title = String(body.title || '').trim().slice(0, MANUAL_TITLE_MAX) || '系统通知';
  const audience = body.audience === 'all' ? 'all' : 'writer';

  let targets = [];
  if (audience === 'all') {
    targets = db.users.filter((u) => u.role === 'writer' && u.status !== 'disabled');
    if (!targets.length) return res.status(400).json({ error: '还没有正常状态的编剧账号' });
  } else {
    const user = db.users.find(
      (u) => String(u.id) === String(body.writerId || '') && u.role === 'writer',
    );
    if (!user) return res.status(400).json({ error: '请选择接收通知的编剧' });
    if (user.status === 'disabled') {
      return res.status(400).json({ error: '该编剧账号已停用，先启用再发送' });
    }
    targets = [user];
  }

  const batchId = `B${Date.now()}`;
  const sentByName = req.user.name || req.user.username;
  targets.forEach((u) => {
    pushManualNotice({
      userId: u.id,
      title,
      content,
      audience,
      batchId,
      sentBy: req.user.id,
      sentByName,
    });
  });
  if (db.notices.length > 2000) db.notices.length = 2000;
  saveDB();
  res.json({
    ok: true,
    batchId,
    count: targets.length,
    recipients: targets.map((u) => u.name),
    message: `已发送给 ${targets.length} 位编剧`,
  });
});

/** 最近发送记录（按批次聚合，管理员查看送达/已读情况） */
app.get('/api/notices/manual', requireAdmin, (req, res) => {
  const batches = new Map();
  db.notices.forEach((n) => {
    if (n.kind !== 'manual' || !n.batchId) return;
    let b = batches.get(n.batchId);
    if (!b) {
      b = {
        batchId: n.batchId,
        title: n.title,
        content: n.content,
        audience: n.audience,
        createdAt: n.createdAt,
        sentByName: n.sentByName || '',
        count: 0,
        readCount: 0,
        recipients: [],
      };
      batches.set(n.batchId, b);
    }
    b.count += 1;
    if (n.readAt) b.readCount += 1;
    const u = db.users.find((x) => String(x.id) === String(n.userId));
    b.recipients.push(u ? u.name : '已注销编剧');
  });
  res.json({ items: Array.from(batches.values()).slice(0, 20) });
});

/* ---------- 首页公告 ---------- */

const ANNOUNCEMENT_MAX = 2000;
const ANNOUNCEMENT_TITLE_MAX = 40;

/**
 * 首页公告只保留一条（db.announcement），所有人首页顶部滚动显示，点开看全文。
 * 内容格式与手动通知一致：只统一换行符 + 去首尾空白，缩进/空行原样保留。
 */
function publicAnnouncement(a) {
  if (!a) return null;
  return {
    id: a.id,
    title: a.title || '',
    content: a.content || '',
    active: !!a.active,
    updatedAt: a.updatedAt || null,
    updatedByName: a.updatedByName || '',
  };
}

app.get('/api/announcement', requireAuth, (req, res) => {
  const a = db.announcement;
  // 管理员能看到草稿/已下线的内容（用于继续编辑），其他人只能看到已发布的
  if (req.user.role === 'admin') return res.json({ announcement: publicAnnouncement(a) });
  res.json({ announcement: a && a.active ? publicAnnouncement(a) : null });
});

app.put('/api/announcement', requireAdmin, (req, res) => {
  const body = req.body || {};
  const title = String(body.title || '').trim().slice(0, ANNOUNCEMENT_TITLE_MAX);
  const content = String(body.content || '').replace(/\r\n?/g, '\n').trim();
  const active = body.active !== false;

  if (!content) {
    if (active) return res.status(400).json({ error: '请填写公告内容' });
    // 下线且内容为空 = 直接清掉
    db.announcement = null;
    saveDB();
    return res.json({ ok: true, announcement: null });
  }
  if (content.length > ANNOUNCEMENT_MAX) {
    return res.status(400).json({
      error: `公告内容最多 ${ANNOUNCEMENT_MAX} 字（当前 ${content.length} 字）`,
    });
  }

  db.announcement = {
    id: (db.announcement && db.announcement.id) || `A${Date.now()}`,
    title,
    content,
    active,
    updatedAt: nowISO(),
    updatedBy: req.user.id,
    updatedByName: req.user.name || req.user.username,
  };
  saveDB();
  res.json({ ok: true, announcement: publicAnnouncement(db.announcement) });
});

app.delete('/api/announcement', requireAdmin, (req, res) => {
  db.announcement = null;
  saveDB();
  res.json({ ok: true });
});

/* ---------- 元数据 ---------- */

app.get('/api/meta', (req, res) => {
  res.json({
    genres: GENRES,
    types: TYPES,
    statuses: STATUS_TEXT,
    // 创作阶段：策划案 → 一卡 → 二卡 → 完本
    phases: PHASES,
    feature: FEATURE,
    // 筛选栏的「编剧」下拉数据源
    writers: db.users
      .filter((u) => u.role === 'writer' && u.status !== 'disabled')
      .map((u) => ({ id: u.id, name: u.name, username: u.username })),
  });
});

/* ---------- 剧本列表 ---------- */

// 列表按「状态更新时间」倒序：最近有动静的排最前面（不再按状态分组）

app.get('/api/scripts', requireAuth, (req, res) => {
  const {
    keyword = '',
    genre = '',
    writerId = '',
    status = '',
    mine = '',
    page = '1',
    pageSize = '20',
  } = req.query;

  let list = db.scripts.slice();
  const kw = String(keyword).trim().toLowerCase();
  if (kw) {
    list = list.filter(
      (s) =>
        s.title.toLowerCase().includes(kw) ||
        (s.tags || '').toLowerCase().includes(kw) ||
        (s.remark || '').toLowerCase().includes(kw),
    );
  }
  if (genre) list = list.filter((s) => s.genre === genre);
  // 按编剧筛选：只留该编剧认领的剧本
  if (writerId) {
    const wid = String(writerId);
    list = list.filter((s) => s.claims.some((c) => String(c.writerId) === wid));
  }
  if (mine === '1' && req.user.role === 'writer') {
    // 「我的剧本」= 我认领的 + 我自己创建但已经释放的原创剧本（要能再领回来）
    list = list.filter(
      (s) =>
        s.claims.some((c) => c.writerId === req.user.id) ||
        (isOrphanOriginal(s) && String(s.createdBy) === String(req.user.id)),
    );
  }

  // 无主的原创剧本（创建者已释放）不进剧本大厅：没有原稿，别人领了无从下手。
  // 只在「我的剧本」里还给创建者本人，他可以从那里再领回来。
  if (req.user.role !== 'admin' && mine !== '1') {
    list = list.filter((s) => !isOrphanOriginal(s));
  }

  // 关注某位编剧时（按编剧筛选 / 编剧看自己的本子），状态与排序都以「他这条认领」为准，
  // 否则多编剧剧本会被别人的状态盖住
  const focusId =
    writerId ? String(writerId) : mine === '1' && req.user.role === 'writer' ? String(req.user.id) : null;
  const focusStageOf = (s) => {
    if (!focusId) return null;
    const c = s.claims.find((x) => String(x.writerId) === focusId);
    return c ? claimStage(c) : null;
  };
  const statusOf = (s) => focusStageOf(s) || scriptStatus(s);

  if (status) list = list.filter((s) => statusOf(s) === status);

  // 先按状态分组（进行中 → 待认领 → 已通过 → 已售），组内再按「状态更新时间」倒序。
  // 看单个编剧时以他这条认领为准，否则多编剧剧本会被别人的状态和时间盖住
  const updatedOf = (s) => {
    const fc = focusId ? s.claims.find((x) => String(x.writerId) === focusId) : null;
    const at = fc ? claimStatusAt(fc) : statusUpdatedAt(s);
    return Date.parse(at || '') || 0;
  };
  list.sort((a, b) => {
    const d = (STATUS_GROUP[statusOf(a)] || 9) - (STATUS_GROUP[statusOf(b)] || 9);
    if (d) return d;
    return updatedOf(b) - updatedOf(a);
  });

  const size = Math.min(100, Math.max(5, parseInt(pageSize, 10) || 20));
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(totalPages, Math.max(1, parseInt(page, 10) || 1));
  const start = (current - 1) * size;
  const items = list.slice(start, start + size).map((s) => {
    const obj = publicScript(s, req.user);
    // 关注视角的状态：按编剧筛选 / 编剧看自己的本子时，前端优先用它
    const fs2 = focusStageOf(s);
    if (fs2) {
      obj.focusStage = fs2;
      obj.focusStageText = STAGE_TEXT[fs2];
      const fc = s.claims.find((x) => String(x.writerId) === focusId);
      obj.focusNeedsReview = fc ? claimNeedsReview(fc) : false;
      if (fc) {
        const fp = claimPhase(fc);
        obj.focusPhase = fp;
        obj.focusPhaseText = PHASE_TEXT[fp];
        // 「更新时间」也跟着这个编剧走，否则行里显示的可能是别人的状态时间
        obj.statusUpdatedAt = claimStatusAt(fc) || obj.statusUpdatedAt;
      }
    }
    return obj;
  });

  res.json({
    items,
    total,
    page: current,
    pageSize: size,
    totalPages,
    // 编剧端的配额：前端用来提示「还能领几本 / 今天已经认领几次」
    limits:
      req.user.role === 'writer'
        ? {
            holding: HOLDING_LIMIT,
            holdingUsed: holdingCountOf(req.user.id),
            claimDaily: CLAIM_DAILY_LIMIT,
            claimToday: claimCountToday(req.user.id),
          }
        : null,
  });
});

app.get('/api/scripts/:id', requireAuth, (req, res) => {
  const script = db.scripts.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: '剧本不存在' });
  res.json({ script: publicScript(script, req.user) });
});

/* ---------- 管理员：新增 / 编辑 / 删除 ---------- */

/* ---------- 管理员 / 编剧：新增剧本 ---------- */

/**
 * 由上传请求构造一条剧本记录。
 * 注意：不管谁上传（管理员 / 编剧），剧本都进入「待认领」，
 * 不会自动归到上传人名下 —— 上传者想写自己传的本子，需要像别人一样去认领。
 */
function buildScript(user, payload, file) {
  let newId = `S${1000 + nextId('script')}`;
  while (db.scripts.some((s) => s.id === newId)) {
    newId = `S${1000 + nextId('script')}`;
  }
  const { origin, synopsis, ...rest } = payload;
  return {
    id: newId,
    ...rest,
    createdAt: nowISO(),
    updatedAt: nowISO(),
    createdBy: user.id,
    createdByName: user.name || user.username,
    createdByRole: user.role,
    // 原创剧本没有原稿，这里就是 null；后续所有「原稿」相关能力都要判空
    origin: origin === 'original' ? 'original' : 'upload',
    synopsis: String(synopsis || '').trim(),
    originalFile: file
      ? {
          storedName: file.filename,
          originalName: fixFileName(file.originalname),
          size: file.size,
          uploadedAt: nowISO(),
        }
      : null,
    claims: [],
  };
}

app.post('/api/scripts', requireAuth, upload.single('file'), (req, res) => {
  const payload = sanitizeScriptPayload(req.body);
  if (!payload.title) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: '请填写剧名' });
  }
  if (!req.file) return res.status(400).json({ error: '请上传剧本文档（.docx）' });

  // 上传不再产生认领记录，所以不受「创作中上限」约束（上限只在认领时校验）
  const script = buildScript(req.user, payload, req.file);
  db.scripts.push(script);
  saveDB();
  res.json({ script: publicScript(script, req.user) });
});

/**
 * 编剧创建原创剧本：没有原稿，完全新创。
 *
 * 和「上传剧本」的区别只有一点 —— 没有原稿文件。所以：
 *  - 不需要上传 docx，改为必填一段「创意简介」（管理员没有原稿可看，只能靠这段判断）
 *  - 创建即自动认领给创建者，直接进入「策划案」阶段、状态「创作中」
 *  - 占一个「创作中」配额（因为自动认领就是认领）
 *  - 如果创建者之后取消认领，剧本会变成「无主原创」，只有他自己能再领回来，
 *    不会进剧本大厅（别人领了也没有任何内容可参考）
 */
app.post('/api/scripts/original', requireAuth, (req, res) => {
  if (req.user.role !== 'writer') {
    return res.status(403).json({ error: '原创剧本由编剧创建；管理员请用「新增剧本」上传原稿' });
  }

  const payload = sanitizeScriptPayload(req.body);
  if (!payload.title) return res.status(400).json({ error: '请填写剧名' });

  const synopsis = String(req.body.synopsis || '').trim();
  if (!synopsis) return res.status(400).json({ error: '请填写创意简介（原创剧本没有原稿，管理员靠它了解故事）' });
  if (synopsis.length > 200) return res.status(400).json({ error: '创意简介最多 200 字' });

  if (holdingCountOf(req.user.id) >= HOLDING_LIMIT) {
    return res
      .status(400)
      .json({ error: `你手上已有 ${HOLDING_LIMIT} 个剧本（含审核中），先交稿或取消认领再开新的` });
  }
  // 创建原创 = 一次认领，同样计入每日认领次数
  const claimedToday = claimCountToday(req.user.id);
  if (claimedToday >= CLAIM_DAILY_LIMIT) {
    autoDisableWriter(
      req.user,
      `一天内认领 ${claimedToday} 次，超过上限 ${CLAIM_DAILY_LIMIT} 次（多次领了又取消），系统自动停用`,
    );
    saveDB();
    return res.status(403).json({
      error: `今天已经认领 ${claimedToday} 次，超过上限（每天 ${CLAIM_DAILY_LIMIT} 次），账号已被自动停用，请联系管理员`,
      autoDisabled: true,
    });
  }

  const script = buildScript(
    req.user,
    // 原创剧本只归创建者一个人写，认领上限固定 1
    { ...payload, claimLimit: 1, origin: 'original', synopsis },
    null,
  );
  script.claims.push({
    id: `C${Date.now()}`,
    writerId: req.user.id,
    writerName: req.user.name,
    claimedAt: nowISO(),
    phase: FIRST_PHASE,
    history: [],
    submission: null,
    // 标记：这条认领是「创建时自动认领」，不是从大厅抢来的
    autoClaimed: true,
  });
  db.scripts.push(script);
  pushClaimLog(req.user, script);
  saveDB();
  res.json({ script: publicScript(script, req.user) });
});

/* ---------- 批量上传：一次多个 docx，剧名取文件名 ---------- */

app.post('/api/scripts/batch', requireAuth, uploadBatch.array('files', BATCH_UPLOAD_LIMIT), (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: '请选择要上传的剧本文件' });

  const created = [];
  const failed = [];
  const base = {
    type: String(req.body.type || 'AI真人剧').trim() || 'AI真人剧',
    genre: String(req.body.genre || '都市').trim() || '都市',
    tags: String(req.body.tags || '').trim(),
    remark: String(req.body.remark || '').trim(),
    claimLimit: 1,
  };

  for (const file of files) {
    const originalName = fixFileName(file.originalname);
    // 剧名直接取文件名（去掉扩展名）
    const title = originalName.replace(/\.(docx|doc)$/i, '').trim();
    if (!title) {
      fs.unlink(file.path, () => {});
      failed.push({ name: originalName, reason: '文件名为空' });
      continue;
    }
    // 批量上传同样不自动认领，全部进入待认领
    const script = buildScript(req.user, { ...base, title }, file);
    db.scripts.push(script);
    created.push({ id: script.id, title: script.title, fileName: originalName });
  }

  if (created.length) saveDB();
  res.json({ created, failed, total: files.length });
});

app.put('/api/scripts/:id', requireAdmin, upload.single('file'), (req, res) => {
  const script = db.scripts.find((s) => s.id === req.params.id);
  if (!script) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(404).json({ error: '剧本不存在' });
  }
  const payload = sanitizeScriptPayload({ ...script, ...req.body });
  // 创意简介只属于原创剧本，管理员可以顺手修正错别字
  if (req.body.synopsis !== undefined) {
    payload.synopsis = String(req.body.synopsis || '').trim().slice(0, 200);
  }
  if (!payload.title) return res.status(400).json({ error: '请填写剧名' });
  if (payload.claimLimit < script.claims.length) {
    return res.status(400).json({ error: `认领上限不能小于当前已认领人数（${script.claims.length}）` });
  }
  Object.assign(script, payload);
  if (req.file) {
    script.originalFile = {
      storedName: req.file.filename,
      originalName: fixFileName(req.file.originalname),
      size: req.file.size,
      uploadedAt: nowISO(),
    };
    // 原创剧本被管理员补了原稿，就当成普通上传剧本处理（可以对比、可以被别人认领）
    script.origin = 'upload';
  }
  script.updatedAt = nowISO();
  saveDB();
  res.json({ script: publicScript(script, req.user) });
});

/**
 * 删除剧本。
 * 按客户要求「剧本数据不能随意删除」，这里加了一道硬门槛：
 *   只有「从来没人认领过、也没有任何交稿/释放记录」的空剧本才能删（用于纠正误传），
 *   一旦有人碰过（认领 / 交稿 / 释放归档），就只能流转、不能删除。
 * 确实需要清理历史数据时，用 ALLOW_SCRIPT_DELETE=1 启动服务临时放开。
 */
app.delete('/api/scripts/:id', requireAdmin, (req, res) => {
  const idx = db.scripts.findIndex((s) => s.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '剧本不存在' });
  const script = db.scripts[idx];
  const touched =
    (script.claims || []).length > 0 || (script.releases || []).length > 0;

  // 创建者已注销的原创剧本是例外：没人能再认领，允许管理员清掉
  if (!FEATURE.scriptDelete && touched && !script.orphanedAt) {
    return res.status(403).json({
      error: '该剧本已经有人认领或交过稿，数据不允许删除，只能流转（待认领 / 创作中 / 审核 / 已售）',
    });
  }

  db.scripts.splice(idx, 1);
  // 归档里可能只剩文件名（storedName 已置空，比如账号注销时删过稿），这里必须过滤空值
  const files = [];
  const addFile = (name) => {
    if (name) files.push(name);
  };
  if (script.originalFile) addFile(script.originalFile.storedName);
  script.claims.forEach((c) => c.submission && addFile(c.submission.storedName));
  (script.releases || []).forEach((r) => r.submission && addFile(r.submission.storedName));
  files.forEach((f) => fs.unlink(path.join(UPLOAD_DIR, f), () => {}));
  saveDB();
  res.json({ ok: true });
});

/* ---------- 编剧：认领 / 交稿 ---------- */

app.post('/api/scripts/:id/claim', requireAuth, (req, res) => {
  if (req.user.role !== 'writer') return res.status(403).json({ error: '仅编剧账号可认领剧本' });
  const script = db.scripts.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: '剧本不存在' });
  if (script.claims.some((c) => c.writerId === req.user.id)) {
    return res.status(400).json({ error: '你已经认领过该剧本' });
  }
  // 原创剧本（没有原稿）释放后只有创建者能领回来：别人领了手里没有任何内容可参考
  if (isOrphanOriginal(script) && String(script.createdBy) !== String(req.user.id)) {
    return res.status(403).json({ error: '这是别人的原创剧本，没有原稿，只有创建者可以认领' });
  }
  if (script.claims.length >= script.claimLimit) {
    return res.status(400).json({ error: '该剧本认领名额已满' });
  }
  if (holdingCountOf(req.user.id) >= HOLDING_LIMIT) {
    return res
      .status(400)
      .json({ error: `你手上已有 ${HOLDING_LIMIT} 个剧本（含审核中），先交稿或取消认领再领新的` });
  }
  // 一天认领次数上限：取消不限次数，但「领了又退」会累积认领次数，
  // 超过上限直接停用账号，把记录留给管理员查（第 11 次触发）
  const claimedToday = claimCountToday(req.user.id);
  if (claimedToday >= CLAIM_DAILY_LIMIT) {
    autoDisableWriter(
      req.user,
      `一天内认领 ${claimedToday} 次，超过上限 ${CLAIM_DAILY_LIMIT} 次（多次领了又取消），系统自动停用`,
    );
    saveDB();
    return res.status(403).json({
      error: `今天已经认领 ${claimedToday} 次，超过上限（每天 ${CLAIM_DAILY_LIMIT} 次），账号已被自动停用，请联系管理员`,
      autoDisabled: true,
    });
  }
  script.claims.push({
    id: `C${Date.now()}`,
    writerId: req.user.id,
    writerName: req.user.name,
    claimedAt: nowISO(),
    // 认领后从「策划案」开始，每通过一次审核推进一个阶段
    phase: FIRST_PHASE,
    history: [],
    submission: null,
  });
  pushClaimLog(req.user, script);
  script.updatedAt = nowISO();
  saveDB();
  res.json({ script: publicScript(script, req.user) });
});

/**
 * 把一条认领从剧本上摘下来，并归档进 script.releases（不删任何文件）。
 *
 * 两种释放都走这里，保证留下的痕迹一致：
 *   1. 手动取消认领（编剧自己放弃 / 管理员释放）
 *   2. 超时未交策划案，系统自动取消认领（auto=true，releasedBy 为空）
 */
function releaseClaimRecord(script, claim, meta = {}) {
  const idx = script.claims.indexOf(claim);
  if (idx < 0) return null;

  const phase = claimPhase(claim);
  const stage = claimStage(claim);
  script.claims.splice(idx, 1);

  script.releases = script.releases || [];
  const entry = {
    claimId: claim.id,
    writerId: claim.writerId,
    writerName: claim.writerName,
    claimedAt: claim.claimedAt,
    phase,
    stage,
    submission: claim.submission || null,
    review: claim.review || null,
    history: claim.history || [],
    releasedAt: nowISO(),
    releasedBy: meta.releasedBy || null,
    releasedByName: meta.releasedByName || '',
    releasedByAdmin: !!meta.byAdmin,
    // 系统自动释放（超时未交策划案）单独标出来，管理员一眼能分清是谁取消的
    auto: !!meta.auto,
    reason: meta.reason || '',
    // 因编剧账号注销而释放：稿件文件已删除，归档里只保留文件名
    accountDeleted: !!meta.accountDeleted,
    filesDeleted: !!meta.filesDeleted,
  };
  script.releases.push(entry);
  script.updatedAt = nowISO();
  return entry;
}

/**
 * 取消认领 / 释放剧本。
 *  - 编剧：只能取消自己的认领。创作中、已驳回都可以放弃（被驳回后不想改了也能释放）；
 *          稿件正在审核（待审核）或已通过时不能自行取消，避免把在审/已收的活丢掉。
 *  - 管理员：可以释放任意编剧的认领（body.writerId 指定），用于处理误领、离职接手。
 * 释放后认领名额回到池子里，剧本重新变成「待认领」，别人可以再认领。
 *
 * 注意：释放不会删除任何文件 —— 认领记录连同稿件、审核结论一起归档进 script.releases，
 * 剧本数据只流转、不销毁。
 */
const RELEASABLE_STAGES = new Set(['writing', 'rejected']);

app.post('/api/scripts/:id/release', requireAuth, (req, res) => {
  const script = db.scripts.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: '剧本不存在' });

  const isAdmin = req.user.role === 'admin';
  const targetId = isAdmin ? String(req.body.writerId || '') : String(req.user.id);
  if (!targetId) return res.status(400).json({ error: '请指定要释放的编剧' });

  const realIdx = script.claims.findIndex((c) => String(c.writerId) === targetId);
  if (realIdx < 0) {
    return res.status(400).json({ error: isAdmin ? '该编剧未认领此剧本' : '你未认领该剧本' });
  }

  const claim = script.claims[realIdx];
  const stage = claimStage(claim);
  const phase = claimPhase(claim);

  if (stage === 'sold') {
    return res.status(400).json({ error: '已售出的剧本不能取消认领' });
  }
  // 完本阶段一律不能释放（编剧、管理员都不行）：稿子已经写到完本，释放等于把成果丢掉
  if (phase === LAST_PHASE) {
    return res.status(400).json({
      error: '完本阶段不能取消认领（编剧和管理员都一样），如需调整请先撤销审核结论',
    });
  }
  if (!isAdmin && !RELEASABLE_STAGES.has(stage)) {
    return res.status(400).json({
      error:
        stage === 'pending'
          ? '稿件正在审核中，等审核结果出来后再操作'
          : '该阶段已经通过，不能自行取消认领，请联系管理员',
    });
  }

  // 取消认领本身不限制次数；防刷靠「一天认领次数上限」，见认领接口

  // 归档，不删文件：稿件与审核结论都留在 releases 里，需要时可以追溯
  releaseClaimRecord(script, claim, {
    releasedBy: req.user.id,
    releasedByName: req.user.name || req.user.username,
    byAdmin: isAdmin,
  });
  saveDB();
  res.json({
    script: publicScript(script, req.user),
    released: {
      writerName: claim.writerName,
      phaseText: PHASE_TEXT[claimPhase(claim)],
      hadSubmission: !!claim.submission,
    },
    // 取消不设次数上限；这里只回当前持有数，前端好刷新配额条
    holdingUsed: isAdmin ? null : holdingCountOf(req.user.id),
  });
});

app.post('/api/scripts/:id/submit', requireAuth, upload.single('file'), (req, res) => {
  if (req.user.role !== 'writer') {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(403).json({ error: '仅编剧账号可交稿' });
  }
  const script = db.scripts.find((s) => s.id === req.params.id);
  if (!script) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(404).json({ error: '剧本不存在' });
  }
  const claim = script.claims.find((c) => c.writerId === req.user.id);
  if (!claim) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: '请先认领该剧本' });
  }
  if (!req.file) return res.status(400).json({ error: '请上传修改后的剧本文档（.docx）' });

  const stage = claimStage(claim);
  if (stage === 'sold') {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: '该剧本已售出，不能再提交新版本' });
  }

  if (claim.submission) {
    fs.unlink(path.join(UPLOAD_DIR, claim.submission.storedName), () => {});
  }
  const version = (claim.submission ? claim.submission.version : 0) + 1;
  claim.submission = {
    storedName: req.file.filename,
    originalName: fixFileName(req.file.originalname),
    size: req.file.size,
    uploadedAt: nowISO(),
    note: String(req.body.note || '').slice(0, 200),
    version,
  };
  // 完本已通过后继续上传新版本：保留通过结论，标记「新版本待复核」；
  // 其余情况（待审核 / 已驳回 / 创作中）重新交稿都回到「待审核」，上一轮结论作废
  const approvedFinal = claim.review && claim.review.status === 'approved';
  if (!approvedFinal) delete claim.review;
  script.updatedAt = nowISO();
  saveDB();
  res.json({ script: publicScript(script, req.user) });
});

/* ---------- 管理员：审稿（通过 / 驳回）与标记已售 ---------- */

const REVIEW_ACTIONS = { approve: 'approved', reject: 'rejected', sold: 'sold' };

app.post('/api/submissions/:claimId/review', requireAdmin, (req, res) => {
  const action = String(req.body.action || '');
  const target = REVIEW_ACTIONS[action];

  let script = null;
  let claim = null;
  for (const s of db.scripts) {
    const c = (s.claims || []).find((x) => String(x.id) === String(req.params.claimId));
    if (c) {
      script = s;
      claim = c;
      break;
    }
  }
  if (!claim) return res.status(404).json({ error: '找不到该交稿记录' });

  // 撤回审核结论，回到待审核
  if (action === 'reset') {
    delete claim.review;
    script.updatedAt = nowISO();
    saveDB();
    return res.json({ script: publicScript(script, req.user) });
  }

  if (!target) return res.status(400).json({ error: '未知的审核动作' });
  if (!claim.submission) return res.status(400).json({ error: '该编剧还没有交稿，无法审核' });

  const current = claimStage(claim);
  if (current === 'sold' && target !== 'sold') {
    return res.status(400).json({ error: '已售出的剧本不能再改回其他状态' });
  }
  if (target === 'sold' && current !== 'approved') {
    return res.status(400).json({ error: '只有「完本已通过」的剧本才能标记为已售' });
  }

  const comment = String(req.body.comment || '').trim().slice(0, 200);
  if (target === 'rejected' && !comment) {
    return res.status(400).json({ error: '请填写驳回原因，方便编剧知道怎么改' });
  }

  const phase = claimPhase(claim);
  const phaseText = PHASE_TEXT[phase];
  const reviewedAt = nowISO();
  const reviewer = { reviewedBy: req.user.id, reviewedByName: req.user.name || req.user.username };
  const reviewedVersion = claim.submission ? claim.submission.version || 1 : 1;

  // 非完本阶段审核通过 = 进入下一阶段：把这一阶段的稿件归档进 history（文件保留，不删）
  if (target === 'approved' && phase !== LAST_PHASE) {
    claim.history = claim.history || [];
    claim.history.push({
      id: `H${claim.id}-${phase}-${Date.now()}`,
      phase,
      phaseText,
      submission: claim.submission,
      review: { status: 'approved', phase, comment, reviewedAt, ...reviewer, reviewedVersion },
      approvedAt: reviewedAt,
    });
    claim.phase = nextPhaseKey(phase);
    delete claim.submission;
    delete claim.review;
    pushNotice({
      userId: claim.writerId,
      script,
      claim,
      phase,
      result: 'approved',
      comment,
    });
    script.updatedAt = nowISO();
    saveDB();
    return res.json({
      script: publicScript(script, req.user),
      advanced: { from: phase, fromText: phaseText, to: claim.phase, toText: PHASE_TEXT[claim.phase] },
    });
  }

  const prev = claim.review || {};
  claim.review = {
    status: target,
    phase,
    comment,
    reviewedAt,
    ...reviewer,
    // 记录这次审的是第几版，用于判断之后有没有新版本上来
    reviewedVersion,
    approvedAt: target === 'approved' ? reviewedAt : prev.approvedAt || null,
    soldAt: target === 'sold' ? reviewedAt : prev.soldAt || null,
  };
  if (target === 'approved' || target === 'rejected' || target === 'sold') {
    pushNotice({ userId: claim.writerId, script, claim, phase, result: target, comment });
  }
  script.updatedAt = nowISO();
  saveDB();
  res.json({ script: publicScript(script, req.user) });
});

/* ---------- 原稿 / 交稿对比 ---------- */

const paragraphCache = new Map();

function readParagraphs(absPath) {
  const stat = fs.statSync(absPath);
  const key = `${absPath}:${stat.mtimeMs}:${stat.size}`;
  const cached = paragraphCache.get(key);
  if (cached) return cached;
  const { paragraphs } = extractParagraphs(fs.readFileSync(absPath));
  if (paragraphCache.size > 40) paragraphCache.clear();
  paragraphCache.set(key, paragraphs);
  return paragraphs;
}

/**
 * 字数统计。
 * 「字数」按剧本行业习惯算**不计空白的字符数**（一个汉字算 1，标点也算 1），
 * 口径等同 Word 的「字符数（不计空格）」，结算按字数谈价时能对上。
 * 段数只数有内容的段落（readParagraphs 已经把空行过滤掉了）。
 */
function countChars(paragraphs) {
  let chars = 0;
  for (const p of paragraphs) chars += String(p).replace(/\s/g, '').length;
  return chars;
}

app.get('/api/scripts/:id/compare', requireAuth, (req, res) => {
  const script = db.scripts.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: '剧本不存在' });

  const claim = script.claims.find((c) => String(c.writerId) === String(req.query.writerId));
  if (!claim) return res.status(404).json({ error: '找不到该编剧的认领记录' });
  if (!claim.submission) return res.status(400).json({ error: '该编剧还没有交稿，暂无可对比的稿件' });

  const isAdmin = req.user.role === 'admin';
  const isOwner = String(claim.writerId) === String(req.user.id);
  if (!isAdmin && !isOwner) return res.status(403).json({ error: '无权查看他人稿件' });

  if (!script.originalFile) {
    return res.status(400).json({
      error:
        scriptOrigin(script) === 'original'
          ? '这是原创剧本，没有原稿可对比'
          : '原剧本没有文件，无法对比',
    });
  }

  const origPath = path.join(UPLOAD_DIR, script.originalFile.storedName);
  const subPath = path.join(UPLOAD_DIR, claim.submission.storedName);
  if (!fs.existsSync(origPath) || !fs.existsSync(subPath)) {
    return res.status(404).json({ error: '文件已丢失，无法对比' });
  }

  const badExt = [origPath, subPath].find((p) => !/\.docx$/i.test(p));
  if (badExt) {
    return res.status(400).json({ error: '在线对比仅支持 .docx 格式，请将 .doc 另存为 .docx 后重新上传' });
  }

  try {
    const original = readParagraphs(origPath);
    const submitted = readParagraphs(subPath);
    if (!original.length || !submitted.length) {
      return res.status(400).json({ error: '文档中没有可对比的文字内容' });
    }
    const result = compareParagraphs(original, submitted);
    res.json({
      scriptId: script.id,
      title: script.title,
      genre: script.genre,
      writer: { id: claim.writerId, name: claim.writerName },
      version: claim.submission.version,
      submittedAt: claim.submission.uploadedAt,
      originalName: script.originalFile.originalName,
      submittedName: claim.submission.originalName,
      paragraphs: { original: original.length, submitted: submitted.length },
      stats: result.stats,
      rows: result.rows,
    });
  } catch (err) {
    res.status(400).json({ error: `文档解析失败：${err.message}` });
  }
});

/* ---------- 下载 ---------- */

/** 文件名里不能出现的字符（Windows 限制） */
const safeFilePart = (v) => String(v || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();

/** 原稿下载名：`剧名-原稿.docx` */
function originalNameFor(script) {
  return `${safeFilePart(script.title) || '未命名剧本'}-原稿.docx`;
}

/**
 * 稿件下载名：`稿件原名-编剧-阶段.docx`
 *
 * - **稿件原名**取编剧上传时的文件名（去掉扩展名），管理员下载后一眼对得上是编剧交的那一份，
 *   而不是被系统改成一个跟原文件对不上的名字。
 * - 老数据（种子 / 早期交稿）的稿件名本身就叫「剧名-策划案-江舟」，先把尾部重复的
 *   「-编剧」「-阶段」剥掉再拼，避免拼成「…-江舟-江舟-策划案」。
 * - 不带 V1 / V2 —— 版本号只在列表里显示，文件名里既难看又容易和原稿混淆。
 */
function submissionNameFor(script, claim, file, phase) {
  const who = safeFilePart(claim && claim.writerName) || '编剧';
  const ph = PHASE_TEXT[phase] || '';
  let base = safeFilePart(String((file && file.originalName) || '').replace(/\.(docx|doc)$/i, ''));
  if (!base) base = safeFilePart(script.title) || '未命名剧本';
  if (who && base.endsWith(`-${who}`)) base = base.slice(0, -(who.length + 1)).trim();
  if (ph && base.endsWith(`-${ph}`)) base = base.slice(0, -(ph.length + 1)).trim();
  return `${base}-${[who, ph].filter(Boolean).join('-')}.docx`;
}

app.get('/api/scripts/:id/download', requireAuth, (req, res) => {
  const script = db.scripts.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: '剧本不存在' });
  const type = req.query.type || 'original';
  const writerId = req.query.writerId;

  let file = null;
  let name = '';
  if (type === 'original') {
    // 编剧端：只有认领了这本的编剧能下载原稿，没认领的只能在线浏览（防止批量拖走剧本库）。
    // 管理员始终可下。需要彻底关掉编剧下载时设 WRITER_ORIGINAL_DOWNLOAD=0。
    if (req.user.role !== 'admin') {
      if (!FEATURE.writerOriginalDownload) {
        return res.status(403).json({ error: '原稿下载已关闭，请联系管理员' });
      }
      const mine = script.claims.some((c) => String(c.writerId) === String(req.user.id));
      if (!mine) {
        return res.status(403).json({ error: '只有认领后才能下载原稿，未认领的剧本只能在线浏览' });
      }
    }
    if (!script.originalFile) {
      return res.status(404).json({ error: '这是原创剧本，没有原稿文件，稿件请到「交稿记录」下载' });
    }
    file = script.originalFile;
    name = originalNameFor(script);
  } else if (type === 'submission') {
    // 必须明确指定编剧，避免漏参数时悄悄退回成原稿
    if (!writerId) return res.status(400).json({ error: '请指定要下载哪位编剧的稿件' });
    const claim = script.claims.find((c) => String(c.writerId) === String(writerId));
    if (!claim || !claim.submission) return res.status(404).json({ error: '稿件不存在' });
    const isOwner = String(claim.writerId) === String(req.user.id);
    if (req.user.role !== 'admin' && !isOwner) {
      return res.status(403).json({ error: '无权下载他人稿件' });
    }
    file = claim.submission;
    name = submissionNameFor(script, claim, claim.submission, claimPhase(claim));
    // 管理员下载过就标记为「已下载」。标记记在这一版稿件上，
    // 编剧再交新版时 submission 是全新对象，状态自然回到「未下载」。
    if (req.user.role === 'admin' && !claim.submission.downloadedAt) {
      claim.submission.downloadedAt = nowISO();
      claim.submission.downloadedBy = req.user.id;
      claim.submission.downloadedByName = req.user.name || req.user.username;
      saveDB();
    }
  } else if (type === 'phase') {
    // 历史阶段稿件（策划案 / 一卡 / 二卡 已通过后归档的那份）
    const claim = script.claims.find((c) => String(c.writerId) === String(writerId));
    if (!claim) return res.status(404).json({ error: '找不到该编剧的认领记录' });
    const isOwner = String(claim.writerId) === String(req.user.id);
    if (req.user.role !== 'admin' && !isOwner) {
      return res.status(403).json({ error: '无权下载他人稿件' });
    }
    const entry = (claim.history || []).find(
      (h) => String(h.id) === String(req.query.historyId) || `${claim.id}-${h.phase}` === String(req.query.historyId),
    );
    if (!entry || !entry.submission) return res.status(404).json({ error: '阶段稿件不存在' });
    file = entry.submission;
    name = submissionNameFor(script, claim, entry.submission, entry.phase);
  } else {
    return res.status(400).json({ error: '下载类型不正确' });
  }

  if (!file) return res.status(404).json({ error: '该剧本暂无文件' });
  const abs = path.join(UPLOAD_DIR, file.storedName);
  if (!fs.existsSync(abs)) return res.status(404).json({ error: '文件已丢失，请重新上传' });
  res.download(abs, name);
});

/* ---------- 在线浏览剧本正文（认领前先看内容） ---------- */

// 段落上限，避免超长剧本把浏览器卡住。可用 PREVIEW_LIMIT 覆盖（验收脚本要造截断场景）
const PREVIEW_LIMIT = Math.max(1, Number(process.env.PREVIEW_LIMIT) || 4000);

app.get('/api/scripts/:id/preview', requireAuth, (req, res) => {
  const script = db.scripts.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: '剧本不存在' });
  if (!script.originalFile) {
    return res.status(400).json({
      error:
        scriptOrigin(script) === 'original'
          ? '这是原创剧本，没有原稿可浏览，请等编剧交稿后在「交稿记录」里看'
          : '该剧本还没有上传文档，无法浏览',
    });
  }

  const abs = path.join(UPLOAD_DIR, script.originalFile.storedName);
  if (!fs.existsSync(abs)) return res.status(404).json({ error: '文件已丢失，请联系管理员重新上传' });
  if (!/\.docx$/i.test(abs)) {
    return res.status(400).json({ error: '在线浏览仅支持 .docx，.doc 请先用 Word 另存为 .docx' });
  }

  let paragraphs;
  try {
    paragraphs = readParagraphs(abs);
  } catch (err) {
    return res.status(400).json({ error: `文档解析失败：${err.message}` });
  }
  if (!paragraphs.length) return res.status(400).json({ error: '文档里没有可显示的文字内容' });

  const shown = paragraphs.slice(0, PREVIEW_LIMIT);
  res.json({
    id: script.id,
    title: script.title,
    genre: script.genre,
    type: script.type,
    tags: script.tags,
    fileName: script.originalFile.originalName,
    total: paragraphs.length,
    // 字数是**全文**的，不受下面 4000 段截断影响
    chars: countChars(paragraphs),
    shownChars: countChars(shown),
    limit: PREVIEW_LIMIT,
    truncated: paragraphs.length > shown.length,
    paragraphs: shown,
  });
});

/* ---------- 在线浏览稿件正文（审稿 / 复核前先看，不用下载） ---------- */

app.get('/api/submissions/:claimId/preview', requireAuth, (req, res) => {
  const ref = findSubmissionRef(req.params.claimId);
  if (!ref) return res.status(404).json({ error: '稿件不存在' });
  const { script, claim, submission, phase, history } = ref;

  // 权限和下载保持一致：管理员全看，编剧只看自己交的
  const isOwner = String(claim.writerId) === String(req.user.id);
  if (req.user.role !== 'admin' && !isOwner) {
    return res.status(403).json({ error: '无权浏览他人稿件' });
  }

  const abs = path.join(UPLOAD_DIR, submission.storedName);
  if (!fs.existsSync(abs)) return res.status(404).json({ error: '文件已丢失，请让编剧重新交稿' });
  if (!/\.docx$/i.test(abs)) {
    return res.status(400).json({ error: '在线浏览仅支持 .docx，.doc 请先用 Word 另存为 .docx' });
  }

  let paragraphs;
  try {
    paragraphs = readParagraphs(abs);
  } catch (err) {
    return res.status(400).json({ error: `文档解析失败：${err.message}` });
  }
  if (!paragraphs.length) return res.status(400).json({ error: '文档里没有可显示的文字内容' });

  const shown = paragraphs.slice(0, PREVIEW_LIMIT);
  // 归档的阶段稿件走 type=phase，当前这一版走 type=submission（下载接口的分支不一样）
  const archived = !!history;
  res.json({
    kind: 'submission',
    claimId: claim.id,
    scriptId: script.id,
    title: script.title,
    type: script.type,
    genre: script.genre,
    tags: script.tags,
    writerId: claim.writerId,
    writerName: claim.writerName,
    phase,
    phaseText: PHASE_TEXT[phase] || '',
    version: submission.version || 1,
    submittedAt: submission.uploadedAt || null,
    note: submission.note || '',
    archived,
    fileName: submission.originalName,
    // 下载这份稿件用的参数（前端拼 downloadScript）
    download: {
      type: archived ? 'phase' : 'submission',
      writerId: claim.writerId,
      historyId: archived ? history.id || `${claim.id}-${history.phase}` : null,
      name: submissionNameFor(script, claim, submission, phase),
    },
    total: paragraphs.length,
    // 字数是全文口径，和「共 N 段」一样反映整份文档的规模
    chars: countChars(paragraphs),
    shownChars: countChars(shown),
    limit: PREVIEW_LIMIT,
    truncated: paragraphs.length > shown.length,
    paragraphs: shown,
  });
});

/* ---------- 编剧账号管理（管理员） ---------- */

app.get('/api/writers', requireAdmin, (req, res) => {
  const kw = String(req.query.keyword || '').trim();
  let list = db.users.filter((u) => u.role === 'writer');
  if (kw) {
    list = list.filter((u) => u.name.includes(kw) || u.username.includes(kw) || (u.phone || '').includes(kw));
  }
  const withStats = list.map((u) => {
    const claimed = db.scripts.filter((s) => s.claims.some((c) => c.writerId === u.id));
    const submitted = claimed.filter((s) =>
      s.claims.some((c) => c.writerId === u.id && c.submission),
    );
    return {
      ...publicUser(u),
      claimedCount: claimed.length,
      submittedCount: submitted.length,
      // 今天认领了几次 —— 管理员一眼看出谁在反复领了又退
      claimToday: claimCountToday(u.id),
      claimDaily: CLAIM_DAILY_LIMIT,
      holdingCount: holdingCountOf(u.id),
      holdingLimit: HOLDING_LIMIT,
      lastLoginAt: u.lastLoginAt || null,
    };
  });
  res.json({ items: withStats, total: withStats.length });
});

app.post('/api/writers', requireAdmin, (req, res) => {
  const { username, name, password, phone = '', note = '' } = req.body || {};
  const uname = String(username || '').trim();
  const display = String(name || '').trim();
  if (!uname || !/^[a-zA-Z0-9_]{3,20}$/.test(uname)) {
    return res.status(400).json({ error: '登录账号需为 3-20 位字母、数字或下划线' });
  }
  if (!display) return res.status(400).json({ error: '请填写编剧姓名' });
  const nameChecked = validateDisplayName(display, null);
  if (nameChecked.error) return res.status(400).json({ error: nameChecked.error });
  if (db.users.some((u) => u.username.toLowerCase() === uname.toLowerCase())) {
    return res.status(400).json({ error: '该登录账号已存在' });
  }
  const pwd = String(password || '').trim() || '123456';
  if (pwd.length < 6) return res.status(400).json({ error: '初始密码至少 6 位' });

  const user = {
    id: nextId('user'),
    username: uname,
    name: display,
    role: 'writer',
    status: 'active',
    password: hashPassword(pwd),
    phone: String(phone).trim(),
    note: String(note).trim(),
    createdAt: nowISO(),
  };
  db.users.push(user);
  saveDB();
  res.json({ user: publicUser(user), initialPassword: pwd });
});

app.put('/api/writers/:id', requireAdmin, (req, res) => {
  const user = db.users.find((u) => String(u.id) === String(req.params.id) && u.role === 'writer');
  if (!user) return res.status(404).json({ error: '编剧账号不存在' });
  const { name, phone, note, status, password } = req.body || {};
  if (name !== undefined) {
    const checked = validateDisplayName(name, user.id);
    if (checked.error) return res.status(400).json({ error: checked.error });
    // 同步认领记录 / 上传人 / 审核人里的旧名字
    if (checked.name !== user.name) renameUser(user, checked.name);
  }
  if (phone !== undefined) user.phone = String(phone).trim();
  if (note !== undefined) user.note = String(note).trim();
  if (status !== undefined) {
    user.status = status === 'disabled' ? 'disabled' : 'active';
    // 管理员手动恢复账号时，把「自动停用」的痕迹清掉
    if (user.status === 'active') {
      delete user.disabledReason;
      delete user.disabledAt;
      delete user.autoDisabled;
    }
  }
  if (password) {
    if (String(password).length < 6) return res.status(400).json({ error: '密码至少 6 位' });
    user.password = hashPassword(password);
  }
  saveDB();
  res.json({ user: publicUser(user) });
});

/**
 * 删除一条认领名下所有稿件文件（当前版本 + 各阶段已归档的版本）。
 * 账号注销时用：剧本退回待领取后，这些稿件已经和剧本无关，留着只是垃圾文件。
 * 返回实际删掉的文件数（文件早就不在了也不报错）。
 */
function purgeClaimSubmissions(claim) {
  const names = [];
  if (claim.submission && claim.submission.storedName) names.push(claim.submission.storedName);
  (claim.history || []).forEach((h) => {
    if (h.submission && h.submission.storedName) names.push(h.submission.storedName);
  });
  let removed = 0;
  names.forEach((n) => {
    try {
      fs.unlinkSync(path.join(UPLOAD_DIR, n));
      removed += 1;
    } catch {
      /* 文件已经不在了，跳过 */
    }
  });
  return removed;
}

/**
 * 删除编剧账号。
 *
 * 按客户要求（2026-11 调整，原先是「全部转归管理员」）：
 *   - 没写完的（创作中 / 待审核 / 已驳回，含已经推进到完本阶段的）→ 认领退回，
 *     剧本重新变成「待领取」，该编剧在这些剧本上提交的稿件文件一并删除；
 *   - 已经完成的（完本已通过 / 已售）→ 原样保留，作品归属、稿件、审核结论都不动；
 *   - 释放痕迹归档进 script.releases（accountDeleted=true），保留原编剧名字便于追溯。
 *
 * 注意：这里刻意绕过了「完本阶段不能取消认领」的限制 —— 账号都注销了，
 * 认领留在管理员名下只会永远卡住（管理员不能交稿），不如放回池子。
 */
app.delete('/api/writers/:id', requireAdmin, (req, res) => {
  const idx = db.users.findIndex((u) => String(u.id) === String(req.params.id) && u.role === 'writer');
  if (idx < 0) return res.status(404).json({ error: '编剧账号不存在' });
  const user = db.users[idx];
  const admin = db.users.find((u) => u.role === 'admin' && String(u.id) !== String(user.id));
  if (!admin) return res.status(400).json({ error: '找不到可接管的管理员账号，已取消删除' });

  let released = 0;
  let kept = 0;
  let filesDeleted = 0;
  let orphaned = 0;

  db.scripts.forEach((s) => {
    const wasCreator = String(s.createdBy) === String(user.id);

    // 复制一份再遍历：releaseClaimRecord 会改动 s.claims
    (s.claims || []).slice().forEach((c) => {
      if (String(c.writerId) !== String(user.id)) return;
      const stage = claimStage(c);
      // 已完成的剧本不动：作品归属、稿件、审核结论全部保留
      if (stage === 'approved' || stage === 'sold') {
        kept += 1;
        return;
      }
      // 先删稿件再归档，归档里只留文件名，不留已失效的物理文件名
      filesDeleted += purgeClaimSubmissions(c);
      const entry = releaseClaimRecord(s, c, {
        releasedBy: req.user.id,
        releasedByName: req.user.name || req.user.username,
        byAdmin: true,
        reason: '编剧账号已注销，剧本退回待领取',
        accountDeleted: true,
        filesDeleted: true,
      });
      if (!entry) return;
      if (entry.submission) entry.submission.storedName = null;
      (entry.history || []).forEach((h) => {
        if (h.submission) h.submission.storedName = null;
      });
      released += 1;
    });

    // 上传人 / 创建人一并转给管理员，避免列表里出现「已注销的编剧」
    if (wasCreator) {
      s.createdBy = admin.id;
      s.createdByName = admin.name;
      s.createdByRole = admin.role;
    }

    // 历史释放记录里补一句「账号已注销」，管理员查流水时不会误以为还是在职编剧
    (s.releases || []).forEach((r) => {
      if (String(r.writerId) !== String(user.id)) return;
      if (!String(r.writerName).includes('（账号已注销）')) {
        r.writerName = `${r.writerName}（账号已注销）`;
      }
    });

    // 原创剧本：创建者注销后又没人认领 → 没有原稿，谁都领不了。
    // 标出来让管理员能在列表里直接删掉，不至于留一条永远无人可领的死数据。
    if (wasCreator && scriptOrigin(s) === 'original' && !s.claims.length) {
      s.orphanedAt = nowISO();
      s.orphanedReason = '创建者账号已注销，原创剧本没有原稿，无法再被认领';
      orphaned += 1;
    }
  });

  db.users.splice(idx, 1);
  saveDB();

  const parts = [];
  if (released) parts.push(`${released} 个剧本已退回待领取`);
  if (filesDeleted) parts.push(`删除 ${filesDeleted} 份稿件`);
  if (kept) parts.push(`${kept} 个已完成剧本保持不动`);
  if (orphaned) parts.push(`${orphaned} 个原创剧本因创建者注销已无人可领，可在列表里删除`);
  res.json({
    ok: true,
    released,
    kept,
    filesDeleted,
    orphaned,
    message: parts.length ? `账号已删除，${parts.join('，')}` : '账号已删除',
  });
});

/* ---------- 维护任务（管理员）：认领超时 ---------- */

/**
 * 预览「即将被自动取消」的认领（不写库）。
 * 自动任务每天凌晨跑，管理员想提前看谁要到期，用这个接口。
 *   items        = 认领后一直没交策划案
 *   rejectedItems = 稿件被驳回后一直没重新提交（完本阶段不算）
 */
app.get('/api/maintenance/expired-claims', requireAuth, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' });
  const now = Date.now();
  const items = findExpiredPlanClaims(now).map(({ script, claim, days }) => ({
    scriptId: script.id,
    scriptTitle: script.title,
    writerId: claim.writerId,
    writerName: claim.writerName,
    claimedAt: claim.claimedAt,
    days: Math.floor(days),
  }));
  const rejectedItems = findExpiredRejectedClaims(now).map(
    ({ script, claim, days, phase, reviewedAt }) => ({
      scriptId: script.id,
      scriptTitle: script.title,
      writerId: claim.writerId,
      writerName: claim.writerName,
      phase,
      phaseText: PHASE_TEXT[phase] || '',
      rejectedAt: reviewedAt,
      days: Math.floor(days),
    }),
  );
  res.json({
    deadlineDays: CLAIM_PLAN_DEADLINE_DAYS,
    rejectDeadlineDays: CLAIM_REJECT_DEADLINE_DAYS,
    sweepHour: CLAIM_SWEEP_HOUR,
    autoEnabled: CLAIM_AUTO_RELEASE,
    checkedAt: new Date(now).toISOString(),
    items,
    rejectedItems,
  });
});

/**
 * 手动跑一次扫描。body.dryRun = true 时只返回名单，不动数据。
 * 自动任务本身每天跑一次，这个接口用于运维（比如改完期限想立刻生效）。
 */
app.post('/api/maintenance/sweep-claims', requireAuth, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' });
  const report = sweepExpiredClaims({ dryRun: !!(req.body && req.body.dryRun) });
  res.json(report);
});

/* ---------- 交稿记录（管理员） ---------- */

/** 取 ISO 时间的本地日期部分（YYYY-MM-DD），用于按天筛选 */
function localDateKey(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 汇总所有交稿记录（不做筛选，筛选见 matchSubmissionRow）。
 * 除了「当前这一版」，已通过并归档的历史阶段稿件（策划案 / 一卡 / 二卡）也会列出来，
 * 保证归档后管理员仍然能下载到当时那一版。
 */
function collectSubmissions() {
  const rows = [];
  db.scripts.forEach((s) => {
    (s.claims || []).forEach((c) => {
      const push = (item) => {
        const day = localDateKey(item.submission.uploadedAt);
        rows.push({
          claimId: item.claimId,
          scriptId: s.id,
          title: s.title,
          genre: s.genre,
          writerId: c.writerId,
          writerName: c.writerName,
          claimedAt: c.claimedAt,
          submittedAt: item.submission.uploadedAt,
          submittedDay: day,
          fileName: item.submission.originalName,
          size: item.submission.size,
          sizeText: formatSize(item.submission.size),
          note: item.submission.note || '',
          version: item.submission.version || 1,
          // 剧本来源：原创剧本没有原稿，前端要隐藏「对比」「下载原稿」
          origin: scriptOrigin(s),
          // 下载状态（记在稿件版本上）
          downloaded: !!item.submission.downloadedAt,
          downloadedAt: item.submission.downloadedAt || null,
          downloadedByName: item.submission.downloadedByName || '',
          // 创作阶段：策划案 / 一卡 / 二卡 / 完本
          phase: item.phase,
          phaseText: PHASE_TEXT[item.phase] || '',
          archived: !!item.archived,
          stage: item.stage,
          stageText: STAGE_TEXT[item.stage],
          needsReview: item.needsReview,
          reviewedVersion: (item.review && item.review.reviewedVersion) || 0,
          reviewComment: (item.review && item.review.comment) || '',
          reviewedAt: (item.review && item.review.reviewedAt) || null,
          reviewedByName: (item.review && item.review.reviewedByName) || '',
          soldAt: (item.review && item.review.soldAt) || null,
        });
      };

      // 1) 已归档的阶段稿件
      (c.history || []).forEach((h) => {
        if (!h.submission) return;
        push({
          claimId: h.id || `${c.id}-${h.phase}`,
          submission: h.submission,
          phase: h.phase,
          stage: 'approved',
          review: h.review || null,
          needsReview: false,
          archived: true,
        });
      });

      // 2) 当前这一版
      if (c.submission) {
        push({
          claimId: c.id,
          submission: c.submission,
          phase: claimPhase(c),
          stage: claimStage(c),
          review: c.review || null,
          needsReview: claimNeedsReview(c),
          archived: false,
        });
      }
    });
  });
  rows.sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));
  return rows;
}

/**
 * 单条稿件是否命中筛选条件。
 * 只拿「这个剧本+编剧的最后一版」去判断，历史稿件不参与筛选
 * （否则切到「未下载」时历史稿件会被一起筛掉，弹窗里就空了）。
 */
function matchSubmissionRow(r, query) {
  const writerId = String(query.writerId || '');
  const stage = String(query.stage || '');
  const phaseFilter = String(query.phase || '');
  const keyword = String(query.keyword || '').trim();
  const from = String(query.from || '').trim();
  const to = String(query.to || '').trim();
  const needsReviewOnly = String(query.needsReview || '') === '1';
  // 下载状态：undownloaded / downloaded / 空=全部。
  // 已归档的阶段稿件不参与筛选（它们早就审完了，堆在「未下载」里只会干扰）。
  const downloadState = String(query.downloadState || '');

  if (writerId && String(r.writerId) !== writerId) return false;
  if (keyword && !r.title.includes(keyword) && !String(r.writerName).includes(keyword)) return false;
  // 日期区间按「提交日期」比较，含端点
  if (from && r.submittedDay < from) return false;
  if (to && r.submittedDay > to) return false;
  if (phaseFilter && r.phase !== phaseFilter) return false;
  if (stage && r.stage !== stage) return false;
  if (needsReviewOnly && !r.needsReview) return false;
  if (downloadState === 'undownloaded' && (r.archived || r.downloaded)) return false;
  if (downloadState === 'downloaded' && (r.archived || !r.downloaded)) return false;
  return true;
}

/**
 * 按「剧本 + 编剧」合并：列表里只留最后一版，更早的挂到 history 上。
 * 前端「历史稿件」弹窗直接用这份数据，不用再发请求。
 * 注意：一个阶段审核通过后稿件会归档、下一阶段还没交时，最后一版就是那条归档件，
 * 所以 latest 也可能是 archived。
 */
function groupSubmissions(rows) {
  const map = new Map();
  rows.forEach((r) => {
    const key = `${r.scriptId}::${r.writerId}`;
    const g = map.get(key);
    if (g) g.push(r);
    else map.set(key, [r]);
  });
  const out = [];
  map.forEach((list) => {
    list.sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));
    const [latest, ...history] = list;
    out.push(Object.assign({}, latest, { history, historyCount: history.length }));
  });
  out.sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));
  return out;
}

app.get('/api/submissions', requireAdmin, (req, res) => {
  const items = groupSubmissions(collectSubmissions()).filter((g) =>
    matchSubmissionRow(g, req.query),
  );
  res.json({
    items,
    total: items.length,
    needsReviewTotal: items.filter((r) => r.needsReview).length,
    undownloadedTotal: items.filter((r) => !r.archived && !r.downloaded).length,
  });
});

/** 按 claimId（含历史阶段稿件的 id）定位一份稿件 */
function findSubmissionRef(claimId) {
  const key = String(claimId);
  for (const s of db.scripts) {
    for (const c of s.claims || []) {
      if (String(c.id) === key && c.submission) {
        return { script: s, claim: c, submission: c.submission, phase: claimPhase(c), history: null };
      }
      const h = (c.history || []).find((x) => String(x.id || `${c.id}-${x.phase}`) === key);
      if (h && h.submission) {
        return { script: s, claim: c, submission: h.submission, phase: h.phase, history: h };
      }
    }
  }
  return null;
}

/** 批量下载：把选中的稿件打包成一个 zip */
app.post('/api/submissions/batch-download', requireAdmin, (req, res) => {
  const ids = Array.isArray(req.body.claimIds) ? req.body.claimIds.map(String) : [];
  if (!ids.length) return res.status(400).json({ error: '请先勾选要下载的稿件' });
  if (ids.length > 200) return res.status(400).json({ error: '一次最多打包 200 份稿件' });

  const entries = [];
  const missing = [];
  const packedIds = [];
  const usedNames = new Set();

  ids.forEach((claimId) => {
    const ref = findSubmissionRef(claimId);
    if (!ref) {
      missing.push(claimId);
      return;
    }
    const abs = path.join(UPLOAD_DIR, ref.submission.storedName);
    if (!fs.existsSync(abs)) {
      missing.push(claimId);
      return;
    }
    // 文件名：稿件原名-编剧-阶段.docx，不带 V1/V2
    const baseName = submissionNameFor(ref.script, ref.claim, ref.submission, ref.phase).replace(/\.docx$/i, '');
    let fileName = `${baseName}.docx`;
    let n = 2;
    while (usedNames.has(fileName)) {
      fileName = `${baseName}(${n}).docx`;
      n += 1;
    }
    usedNames.add(fileName);
    entries.push({ name: fileName, data: fs.readFileSync(abs) });
    packedIds.push(claimId);

    // 打包下载同样算「已下载」，否则批量下完列表还显示未下载、管理员会重复下。
    // 只标「当前这一版」—— 已归档的阶段稿件不参与下载状态。
    if (ref.submission === ref.claim.submission && !ref.submission.downloadedAt) {
      ref.submission.downloadedAt = nowISO();
      ref.submission.downloadedBy = req.user.id;
      ref.submission.downloadedByName = req.user.name || req.user.username;
    }
  });

  if (!entries.length) {
    return res.status(400).json({ error: '选中的稿件文件都不存在，可能已被删除' });
  }
  saveDB();

  const zip = buildZip(entries);
  const stamp = localDateKey(nowISO());
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="submissions-${stamp}.zip"; filename*=UTF-8''${encodeURIComponent(`剧本交稿_${stamp}.zip`)}`,
  );
  res.setHeader('X-Missing-Count', String(missing.length));
  // 告诉前端哪几条真的打进了 zip（这些才标已下载）
  res.setHeader('X-Packed-Ids', encodeURIComponent(packedIds.join(',')));
  res.send(zip);
});


/* ---------- 概览统计 ---------- */

app.get('/api/stats', requireAuth, (req, res) => {
  const scripts = db.scripts;
  const claimTotal = scripts.reduce((sum, s) => sum + s.claims.length, 0);
  const submissionTotal = scripts.reduce(
    (sum, s) => sum + s.claims.filter((c) => c.submission).length,
    0,
  );
  const stageCount = (stage) =>
    scripts.reduce(
      (sum, s) => sum + s.claims.filter((c) => c.submission && claimStage(c) === stage).length,
      0,
    );
  const byGenre = {};
  scripts.forEach((s) => {
    byGenre[s.genre] = (byGenre[s.genre] || 0) + 1;
  });

  // 编剧排行：按审核通过（含已售出）的剧本数排名
  const byWriter = db.users
    .filter((u) => u.role === 'writer' && u.status !== 'disabled')
    .map((u) => {
      const row = { id: u.id, name: u.name, username: u.username, approved: 0, sold: 0, writing: 0, pending: 0, total: 0 };
      scripts.forEach((s) =>
        s.claims.forEach((c) => {
          if (c.writerId !== u.id) return;
          row.total += 1;
          const st = claimStage(c);
          if (st === 'approved' || st === 'sold') row.approved += 1;
          if (st === 'sold') row.sold += 1;
          else if (st === 'writing') row.writing += 1;
          else if (st === 'pending') row.pending += 1;
        }),
      );
      return row;
    })
    .sort((a, b) => b.approved - a.approved || b.writing - a.writing || b.total - a.total);

  const myScripts = scripts.filter((s) => s.claims.some((c) => c.writerId === req.user.id));
  const myClaims = scripts.flatMap((s) =>
    s.claims.filter((c) => c.writerId === req.user.id).map((c) => claimStage(c)),
  );
  res.json({
    scriptTotal: scripts.length,
    openTotal: scripts.filter((s) => scriptStatus(s) === 'open').length,
    claimTotal,
    submissionTotal,
    pendingTotal: stageCount('pending'),
    approvedTotal: stageCount('approved'),
    soldTotal: stageCount('sold'),
    rejectedTotal: stageCount('rejected'),
    writerTotal: db.users.filter((u) => u.role === 'writer').length,
    byGenre: Object.entries(byGenre)
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value),
    byWriter,
    myClaimed: myScripts.length,
    mySubmitted: myScripts.filter((s) => s.claims.some((c) => c.writerId === req.user.id && c.submission))
      .length,
    myPending: myClaims.filter((x) => x === 'pending').length,
    myApproved: myClaims.filter((x) => x === 'approved').length,
    myRejected: myClaims.filter((x) => x === 'rejected').length,
    mySold: myClaims.filter((x) => x === 'sold').length,
  });
});

/* ---------- 行业榜单（红果短剧等） ---------- */

/**
 * 榜单数据来自红果官网的公开榜单页（hongguoduanju.com/rank/hot-drama），
 * 没有对外 JSON 接口，只能抓 SSR 直出的 HTML 解析（见 lib/hongguo.js）。
 * 抓取策略：内存 + 磁盘两级缓存，30 分钟过期；
 *   - 有缓存但过期：先把旧数据返回给页面，后台再刷新（不让人等）；
 *   - 从来没抓到过：同步抓一次，超时/失败就给空列表 + 错误提示；
 *   - 抓到过的数据会落盘，服务器重启或外网暂时不通时首页仍有榜单可看。
 */
const RANKING_TTL = 30 * 60 * 1000;
const RANKING_FILE = path.join(DATA_DIR, 'rankings.json');
const RANKING_FORCE_GAP = 60 * 1000; // 手动刷新最短间隔，防止连点

// 平台清单：微信后续接入时，把 status 改成 live 并补一个抓取函数即可
const RANKING_PLATFORMS = [
  { key: 'hongguo', name: '红果短剧', status: 'live' },
  { key: 'douyin', name: '抖音短剧', status: 'live' },
  { key: 'weixin', name: '微信短剧', status: 'coming' },
];

/** 平台 → 抓取模块（每个模块都暴露 LISTS / DEFAULT_LIST / isKnownList / fetchRanking） */
const RANKING_LIBS = { hongguo, douyin };

function rankingLib(platform) {
  return RANKING_LIBS[platform] || null;
}

const rankingCache = new Map(); // key -> { at, data }
const rankingInflight = new Map(); // key -> Promise（并发请求合并成一次抓取）
let rankingLastForce = 0;

/**
 * 缓存键：每个平台的默认榜沿用平台名（`hongguo` / `douyin`），老缓存文件不用迁移；
 * 其余子榜用 `hongguo:real` / `douyin:3` 这种。
 * 认不出的子榜按该平台的默认榜处理，避免手改 URL 造出一堆垃圾缓存。
 */
function rankingCacheKey(platform, list) {
  const lib = rankingLib(platform);
  if (!lib) return platform;
  const key = lib.isKnownList(list) ? String(list) : lib.DEFAULT_LIST;
  return key === lib.DEFAULT_LIST ? platform : `${platform}:${key}`;
}

if (FEATURE.ranking) {
  const hg = hongguo.sourceInfo();
  console.log(`[榜单] 红果数据源 ${hg.base}（无需 token，不会过期）`);
  console.log(`[榜单] 红果子榜：${hg.lists.map((l) => `${l.key}=${l.name}`).join(' / ')}`);
  const dy = douyin.sourceInfo();
  console.log(`[榜单] 抖音数据源 ${dy.api}（公开接口，无需签名）`);
  console.log(`[榜单] 抖音主榜：${dy.lists.map((l) => `${l.key}=${l.name}`).join(' / ')}`);
}

function loadRankingCache() {
  try {
    if (!fs.existsSync(RANKING_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(RANKING_FILE, 'utf8'));
    Object.keys(raw || {}).forEach((key) => {
      const entry = raw[key];
      if (entry && entry.data && Array.isArray(entry.data.items)) {
        // 上个进程里的失败信息不带到这次，避免重启后一直显示错误
        rankingCache.set(key, { at: Number(entry.at) || 0, data: entry.data, error: null });
      }
    });
  } catch {
    /* 缓存文件坏了就当没有，下次抓取会重写 */
  }
}

function saveRankingCache() {
  try {
    const out = {};
    rankingCache.forEach((entry, key) => {
      out[key] = { at: entry.at, data: entry.data };
    });
    const tmp = `${RANKING_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8');
    fs.renameSync(tmp, RANKING_FILE);
  } catch {
    /* 落盘失败不影响本次返回 */
  }
}

/** 真正去抓一次，成功后写缓存；失败则把错误记在缓存条目上（旧数据继续用） */
async function refreshRanking(platform, list) {
  const key = rankingCacheKey(platform, list);
  if (rankingInflight.has(key)) return rankingInflight.get(key);

  const task = (async () => {
    const lib = rankingLib(platform);
    if (!lib) return { ok: false, error: '该平台暂未接入' };
    const result = await lib.fetchRanking({ list });
    if (result.ok) {
      rankingCache.set(key, { at: Date.now(), data: result.data, error: null });
      saveRankingCache();
    } else {
      const prev = rankingCache.get(key);
      if (prev) rankingCache.set(key, Object.assign({}, prev, { error: result.error }));
    }
    return result;
  })();

  rankingInflight.set(key, task);
  try {
    return await task;
  } finally {
    rankingInflight.delete(key);
  }
}

/**
 * 取榜单。
 * @param {string} platform 平台标识（目前只有 hongguo）
 * @param {{list?:string, force?:boolean}} opts list=子榜（hot/real/ai/comic），force=用户点了刷新（受 60 秒间隔限制）
 */
async function getRanking(platform, opts = {}) {
  const key = rankingCacheKey(platform, opts.list);
  const entry = rankingCache.get(key);
  const age = entry ? Date.now() - entry.at : Infinity;
  const fresh = entry && age < RANKING_TTL;

  if (fresh && !opts.force) return { entry, error: null };

  // 有旧数据：先回旧的，后台刷新
  if (entry && !opts.force) {
    refreshRanking(platform, opts.list).catch(() => {});
    return { entry, error: null };
  }

  // 手动刷新：60 秒内重复点直接回缓存，不再打外部站点
  if (opts.force && entry && Date.now() - rankingLastForce < RANKING_FORCE_GAP) {
    return { entry, error: null, throttled: true };
  }
  if (opts.force) rankingLastForce = Date.now();

  const result = await refreshRanking(platform, opts.list);
  const latest = rankingCache.get(key);
  return { entry: latest || null, error: result.ok ? null : result.error };
}

/** 对外输出：封面走本地代理，避免外链被防盗链或客户端访问不了 */
function rankingPayload(key, entry, error, extra = {}) {
  const platform = RANKING_PLATFORMS.find((p) => p.key === key) || { key, name: key, status: 'live' };
  const lib = rankingLib(key);
  const defaultList = lib ? lib.DEFAULT_LIST : '';
  const data = entry ? entry.data : null;
  const items = (data ? data.items : []).map((it) =>
    Object.assign({}, it, {
      cover: it.cover
        ? `/api/rankings/${key}/cover?u=${encodeURIComponent(it.cover)}`
        : '',
      // 列表用的缩略图（红果是 160×224 的小图，抖音没有小图、和 cover 同一个地址）
      coverSmall: it.coverSmall
        ? `/api/rankings/${key}/cover?u=${encodeURIComponent(it.coverSmall)}`
        : '',
    }),
  );
  // 上一次抓取失败留下的错误也要带出去：前端据此提示「数据可能不是最新」
  const err = error || (entry && entry.error) || null;
  const age = entry ? Date.now() - entry.at : null;

  return Object.assign(
    {
      platform: key,
      platformName: platform.name,
      status: platform.status,
      listKey: data ? data.listKey || defaultList : defaultList,
      listName: data ? data.listName : '',
      updatedNote: data ? data.updatedNote : '',
      fetchedAt: data ? data.fetchedAt : null,
      ageMs: age,
      // 「4 天前」这种给人看的说法：前端直接拿去显示，不用自己算
      ageText: ageTextOf(age),
      stale: !!err || (age != null && age >= RANKING_TTL),
      error: err,
      items,
      // 该平台可切的子榜清单，前端据此渲染下拉
      lists: lib ? lib.LISTS : [],
    },
    extra,
  );
}

/** 毫秒 → 「刚刚 / 25 分钟前 / 3 小时前 / 4 天前」 */
function ageTextOf(age) {
  if (age == null) return '';
  if (age < 60 * 1000) return '刚刚';
  if (age < 3600 * 1000) return `${Math.max(1, Math.round(age / 60000))} 分钟前`;
  if (age < 86400 * 1000) return `${Math.round(age / 3600000)} 小时前`;
  return `${Math.round(age / 86400000)} 天前`;
}

// 榜单列表（工作台一次拿全，前端切平台不用再请求）
app.get('/api/rankings', requireAuth, async (req, res) => {
  if (!FEATURE.ranking) return res.json({ enabled: false, platforms: [] });

  const platforms = [];
  for (const p of RANKING_PLATFORMS) {
    if (p.status !== 'live') {
      platforms.push({ key: p.key, name: p.name, status: p.status });
      continue;
    }
    const { entry, error } = await getRanking(p.key);
    const payload = rankingPayload(p.key, entry, error);
    platforms.push({
      key: p.key,
      name: p.name,
      status: p.status,
      listKey: payload.listKey,
      listName: payload.listName,
      updatedNote: payload.updatedNote,
      fetchedAt: payload.fetchedAt,
      stale: payload.stale,
      error: payload.error,
      lists: payload.lists,
      items: payload.items,
    });
  }
  res.json({ enabled: true, platforms });
});

// 单个平台（?list=xxx 切子榜，?refresh=1 手动刷新）
app.get('/api/rankings/:platform', requireAuth, async (req, res) => {
  if (!FEATURE.ranking) return res.status(404).json({ error: '榜单功能已关闭' });
  const key = String(req.params.platform || '');
  const platform = RANKING_PLATFORMS.find((p) => p.key === key);
  if (!platform) return res.status(404).json({ error: '未知榜单平台' });
  if (platform.status !== 'live') {
    return res.status(409).json({ error: `${platform.name}榜单暂未接入`, status: platform.status });
  }

  // 认不出的子榜按该平台的默认榜处理，不报错——前端下拉里不会出现，但手改 URL 也不会 500
  const list = String(req.query.list || '').trim();
  const force = /^(1|true|yes)$/i.test(String(req.query.refresh || ''));
  const { entry, error, throttled } = await getRanking(key, { list, force });
  res.json(rankingPayload(key, entry, error, { throttled: !!throttled }));
});

// 封面图代理：只放行榜单封面所在的图床域名，抓不到就 302 回原图
const coverCache = new Map(); // url -> { buf, type, at }
const COVER_CACHE_MAX = 80;

/** 封面域名白名单按平台分：红果是 byteimg，抖音是 douyinpic */
function isAllowedCover(platform, url) {
  const lib = rankingLib(platform);
  return lib ? lib.isAllowedImage(url) : false;
}

app.get('/api/rankings/:platform/cover', requireAuth, async (req, res) => {
  const url = String(req.query.u || '');
  if (!isAllowedCover(String(req.params.platform || ''), url)) return res.status(400).end();

  const hit = coverCache.get(url);
  if (hit) {
    res.setHeader('Content-Type', hit.type);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.end(hit.buf);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const upstream = await fetch(url, {
      signal: controller.signal,
      headers: {
        // 用对应平台的 UA：抖音图床对 UA 有要求，红果用桌面 UA 更稳
        'User-Agent': (rankingLib(String(req.params.platform || '')) || hongguo).SOURCE.ua,
        Accept: 'image/*,*/*;q=0.8',
      },
    });
    const type = String(upstream.headers.get('content-type') || '');
    if (!upstream.ok || !/^image\//i.test(type)) return res.redirect(302, url);

    const buf = Buffer.from(await upstream.arrayBuffer());
    if (!buf.length || buf.length > 6 * 1024 * 1024) return res.redirect(302, url);

    if (coverCache.size >= COVER_CACHE_MAX) {
      coverCache.delete(coverCache.keys().next().value);
    }
    coverCache.set(url, { buf, type, at: Date.now() });

    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.end(buf);
  } catch {
    return res.redirect(302, url);
  } finally {
    clearTimeout(timer);
  }
});

/* ---------- 错误处理 ---------- */

/**
 * 失败请求的落盘文件清理队列。
 *
 * 不在错误处理器里直接删：一是 Windows 上写流还没关，unlink 会 EPERM；
 * 二是 200 个文件瞬时批量删除对磁盘和（某些环境的）删除保护都不友好。
 * 改成小批量、定时慢慢删，响应先返回，后台把磁盘收干净。
 */
const cleanupQueue = [];
let cleanupTimer = null;

function drainCleanupQueue() {
  const batch = cleanupQueue.splice(0, 5);
  if (!batch.length) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
    return;
  }
  batch.forEach((name) => {
    fs.unlink(path.join(UPLOAD_DIR, name), () => {
      /* 文件可能已被 multer 自己删掉，忽略 */
    });
  });
}

function scheduleCleanup(names) {
  if (!names || !names.length) return;
  cleanupQueue.push(...names);
  if (cleanupTimer) return;
  cleanupTimer = setInterval(drainCleanupQueue, 100);
  if (cleanupTimer.unref) cleanupTimer.unref();
}

/** 把本次请求已落盘、但没人引用的文件排进清理队列 */
function cleanupSavedFiles(req) {
  const names = req.savedFiles || [];
  req.savedFiles = [];
  scheduleCleanup(names);
}

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    // 触发数量/体积上限时，multer 已经把前面的文件落到磁盘了，顺手清掉避免留垃圾
    cleanupSavedFiles(req);
    const msg =
      err.code === 'LIMIT_FILE_SIZE'
        ? '文件超过 60MB 限制'
        : err.code === 'LIMIT_FILE_COUNT'
          ? `一次最多上传 ${BATCH_UPLOAD_LIMIT} 个文件`
          : `上传失败：${err.message}`;
    return res.status(400).json({ error: msg });
  }
  if (err) {
    // 走到这里说明请求失败了，已落盘的文件没人引用，一并清掉
    cleanupSavedFiles(req);
    return res.status(400).json({ error: err.message || '请求失败' });
  }
  next();
});

/* ---------- 路由：首页 = 日志页，业务系统 = /console ---------- */

// 首页：个人工作日志（备案审核看的就是这一页，不能出现业务系统入口）
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('html').send(renderLandingHtml());
});

// 业务系统入口：不在首页露出链接，旧书签由首页按 hash 自动转过来
app.get([CONSOLE_PATH, `${CONSOLE_PATH}/*`], consoleGuard, (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('html').send(renderIndexHtml());
});

// 只让爬虫收录首页，业务系统和接口一律不抓
app.get('/robots.txt', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('text/plain').send(`User-agent: *\nAllow: /$\nDisallow: ${CONSOLE_PATH}\nDisallow: /api/\n`);
});

const NOT_FOUND_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>页面不存在</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#fbfaf7;color:#1f2430;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}main{text-align:center;padding:24px}h1{margin:0 0 10px;font-size:20px;font-weight:650}p{margin:0;color:#8b929e;font-size:14px}a{color:#3d4451}</style>
</head><body><main><h1>页面不存在</h1><p>你访问的地址没有内容，<a href="/">回到首页</a></p></main></body></html>`;

// 其余路径一律 404：不给业务系统留猜测入口，也不给爬虫留链接
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: '接口不存在' });
  res.setHeader('Cache-Control', 'no-cache');
  return res.status(404).type('html').send(NOT_FOUND_HTML);
});

const PORT = process.env.PORT || 5178;
const HOST = process.env.HOST || '0.0.0.0';
loadDB();
loadRankingCache();
// 认领超时检查：启动补跑一次 + 之后每天固定时间跑一次
scheduleClaimSweep();

const server = app.listen(PORT, HOST, () => {
  console.log(`剧本内容中台已启动: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`数据文件: ${DB_FILE}`);
});

/**
 * 反代（Nginx upstream keepalive）场景下的连接超时。
 *
 * Node 默认 keepAliveTimeout 只有 5 秒：空闲连接 5 秒后就被服务端关掉。
 * 而 Nginx 的连接池默认会保留 60 秒 —— 池子里那条连接其实已经死了，
 * 下一次请求复用它就会撞上「socket hang up」→ 用户看到偶发 502 / 页面白屏。
 *
 * 所以这里必须让 Node 的空闲超时**大于** Nginx 的 keepalive_timeout（模板里是 60s）：
 *   Node 65s 关 → Nginx 60s 就回收了，永远是 Nginx 先放手。
 * headersTimeout 要比 keepAliveTimeout 再大一点，否则长请求头会被提前掐断。
 */
server.keepAliveTimeout = 65 * 1000;
server.headersTimeout = 66 * 1000;

['SIGINT', 'SIGTERM'].forEach((sig) => {
  process.on(sig, () => {
    flushDB();
    server.close(() => process.exit(0));
  });
});
