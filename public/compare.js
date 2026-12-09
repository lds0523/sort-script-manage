'use strict';

/* ==========================================================================
   原稿 / 交稿 双栏对比
   —— 左：修改稿（提交版）  右：原剧本
   —— 相同段落标绿，改写段落按字符标出增删；滚动时另一侧跟到对应段落
   ========================================================================== */

const COMPARE = {
  data: null,
  sync: true,
  onlyDiff: false,
  ignore: { left: 0, right: 0 },
  onKeydown: null,
  onResize: null,
};

const KIND_LABEL = {
  equal: '相同',
  mod: '修改',
  add: '新增',
  del: '删除',
};

function cmpEsc(text) {
  return String(text == null ? '' : text).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function segHtml(segments, fallbackText) {
  if (!segments || !segments.length) return cmpEsc(fallbackText);
  return segments
    .map((seg) => {
      const cls = seg.t === 'same' ? 'seg-same' : seg.t === 'add' ? 'seg-add' : 'seg-del';
      return `<span class="${cls}">${cmpEsc(seg.text)}</span>`;
    })
    .join('');
}

function rowHtml(row, index, side) {
  const kind = row.kind;
  const isLeft = side === 'left';
  const text = isLeft ? row.left : row.right;

  if (text == null) {
    return `<div class="cmp-row" data-row="${index}" data-kind="${kind}"><div class="cmp-para placeholder" aria-hidden="true"></div></div>`;
  }

  let cls = 'equal';
  if (kind === 'mod') cls = 'modified';
  else if (kind === 'add') cls = isLeft ? 'added' : 'gone';
  else if (kind === 'del') cls = isLeft ? 'gone' : 'removed';

  const inner =
    kind === 'mod'
      ? segHtml(isLeft ? row.leftSeg : row.rightSeg, text)
      : cmpEsc(text);

  return `<div class="cmp-row" data-row="${index}" data-kind="${kind}"><div class="cmp-para ${cls}">${inner}</div></div>`;
}

function renderCompare(overlay, data) {
  const s = data.stats;
  const total = s.equal + s.modified + s.added + s.removed;

  overlay.innerHTML = `
    <div class="cmp-shell">
      <header class="cmp-head">
        <div class="cmp-head-left">
          <h2>${cmpEsc(data.title)}<span class="cmp-badge">V${data.version}</span></h2>
          <div class="cmp-meta">
            <span>编剧 ${cmpEsc(data.writer.name)}</span>
            <span class="cmp-dot-sep"></span>
            <span>交稿 ${fmtDate(data.submittedAt)}</span>
            <span class="cmp-dot-sep"></span>
            <span>共 ${total} 段（原稿 ${data.paragraphs.original} 段 / 修改稿 ${data.paragraphs.submitted} 段）</span>
          </div>
        </div>
        <div class="cmp-head-right">
          <div class="cmp-chips">
            <span class="cmp-chip equal">相同 ${s.equal}</span>
            <span class="cmp-chip mod">修改 ${s.modified}</span>
            <span class="cmp-chip add">新增 ${s.added}</span>
            <span class="cmp-chip del">删除 ${s.removed}</span>
          </div>
          <button class="cmp-close" data-cmp-close title="关闭（Esc）">×</button>
        </div>
      </header>

      <div class="cmp-legend">
        <span><i class="lg-equal"></i>内容一致</span>
        <span><i class="lg-same"></i>改写段落中未变的字</span>
        <span><i class="lg-add"></i>修改稿新增 / 改动的字</span>
        <span><i class="lg-del"></i>原剧本被删改的字</span>
        <span><i class="lg-empty"></i>另一侧无对应段落</span>
        <span class="cmp-legend-tip">滚动任一侧，另一侧会自动跟到对应段落</span>
      </div>

      <div class="cmp-body">
        <section class="cmp-pane">
          <div class="cmp-pane-head">
            <span class="cmp-side-tag submit">修改稿</span>
            <span class="cmp-file" title="${cmpEsc(data.submittedName)}">${cmpEsc(data.submittedName)}</span>
          </div>
          <div class="cmp-scroll" data-side="left">
            <div class="cmp-doc" data-doc="left">${data.rows.map((r, i) => rowHtml(r, i, 'left')).join('')}</div>
          </div>
        </section>

        <div class="cmp-gutter">
          <button class="cmp-tool on" data-cmp-act="sync" title="同步滚动（开）">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M9 7 5 12l4 5M15 7l4 5-4 5"/></svg>
          </button>
          <button class="cmp-tool" data-cmp-act="onlydiff" title="只看差异">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 6h10M4 12h16M4 18h7"/><circle cx="18" cy="6" r="2"/></svg>
          </button>
          <span class="cmp-gutter-sep"></span>
          <button class="cmp-tool" data-cmp-act="copy" title="复制修改稿全文">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>
          </button>
          <button class="cmp-tool" data-cmp-act="download-sub" title="下载修改稿">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M4 19h16"/></svg>
          </button>
          <button class="cmp-tool" data-cmp-act="download-orig" title="下载原剧本">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 13h6M9 17h4"/></svg>
          </button>
          <span class="cmp-gutter-sep"></span>
          <button class="cmp-tool" data-cmp-act="top" title="回到顶部">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 19V6M6 11l6-6 6 6"/></svg>
          </button>
        </div>

        <section class="cmp-pane">
          <div class="cmp-pane-head">
            <span class="cmp-side-tag origin">原剧本</span>
            <span class="cmp-file" title="${cmpEsc(data.originalName)}">${cmpEsc(data.originalName)}</span>
          </div>
          <div class="cmp-scroll" data-side="right">
            <div class="cmp-doc" data-doc="right">${data.rows.map((r, i) => rowHtml(r, i, 'right')).join('')}</div>
          </div>
        </section>
      </div>
    </div>
  `;

  const leftScroll = overlay.querySelector('.cmp-scroll[data-side="left"]');
  const rightScroll = overlay.querySelector('.cmp-scroll[data-side="right"]');

  // 同一 row 内的左右两格拆到两个独立滚动容器里，这里逐行对齐高度，保证两栏段落一一对齐
  alignRowHeights(overlay);
  requestAnimationFrame(() => alignRowHeights(overlay));
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => alignRowHeights(overlay)).catch(() => {});
  }

  bindScroll(leftScroll, rightScroll);

  overlay.querySelector('[data-cmp-close]').onclick = closeCompare;
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) closeCompare();
  });

  overlay.querySelectorAll('[data-cmp-act]').forEach((btn) => {
    btn.onclick = () => {
      const act = btn.dataset.cmpAct;
      if (act === 'sync') {
        COMPARE.sync = !COMPARE.sync;
        btn.classList.toggle('on', COMPARE.sync);
        btn.title = COMPARE.sync ? '同步滚动（开）' : '同步滚动（关）';
        toast(COMPARE.sync ? '已开启同步滚动' : '已关闭同步滚动', 'info');
        return;
      }
      if (act === 'onlydiff') {
        COMPARE.onlyDiff = !COMPARE.onlyDiff;
        btn.classList.toggle('on', COMPARE.onlyDiff);
        overlay.classList.toggle('only-diff', COMPARE.onlyDiff);
        alignRowHeights(overlay);
        return;
      }
      if (act === 'copy') {
        const text = data.rows.filter((r) => r.left != null).map((r) => r.left).join('\n');
        navigator.clipboard
          .writeText(text)
          .then(() => toast('已复制修改稿全文'))
          .catch(() => toast('复制失败，请手动选择文本', 'error'));
        return;
      }
      if (act === 'download-sub') {
        downloadScript(data.scriptId, 'submission', data.writer.id);
        return;
      }
      if (act === 'download-orig') {
        downloadScript(data.scriptId, 'original');
        return;
      }
      if (act === 'top') {
        leftScroll.scrollTop = 0;
        rightScroll.scrollTop = 0;
      }
    };
  });

  COMPARE.onKeydown = (e) => {
    if (e.key === 'Escape') closeCompare();
  };
  document.addEventListener('keydown', COMPARE.onKeydown);

  let resizeTimer = 0;
  COMPARE.onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => alignRowHeights(overlay), 150);
  };
  window.addEventListener('resize', COMPARE.onResize);
}

/**
 * 左右两栏是各自独立的滚动容器，同一段落被拆成两格。
 * 逐行把两格撑到「较高的一侧」，两栏才会严格按段落对齐，同步滚动才不会越滚越偏。
 */
function alignRowHeights(overlay) {
  const leftDoc = overlay.querySelector('[data-doc="left"]');
  const rightDoc = overlay.querySelector('[data-doc="right"]');
  if (!leftDoc || !rightDoc) return;

  const count = Math.min(leftDoc.children.length, rightDoc.children.length);
  const pairs = [];

  // 先清空上一次的 min-height，回到内容自然高度
  for (let i = 0; i < count; i += 1) {
    const l = leftDoc.children[i].querySelector('.cmp-para');
    const r = rightDoc.children[i].querySelector('.cmp-para');
    if (l) l.style.minHeight = '';
    if (r) r.style.minHeight = '';
    pairs.push([l, r]);
  }

  // 批量读高度，再批量写，避免读写交错触发多次重排
  const heights = pairs.map(([l, r]) => [
    l ? l.offsetHeight : 0,
    r ? r.offsetHeight : 0,
  ]);

  pairs.forEach(([l, r], i) => {
    const h = Math.max(heights[i][0], heights[i][1]);
    if (h <= 0) return;
    if (l) l.style.minHeight = `${h}px`;
    if (r) r.style.minHeight = `${h}px`;
  });
}

function bindScroll(leftEl, rightEl) {
  let raf = 0;
  const make = (src, dst, side, dstSide) => () => {
    if (!COMPARE.sync) return;
    // 刚被另一侧带动过的容器，忽略它自己发出的滚动事件，避免两栏互相拉扯
    if (Date.now() < (COMPARE.ignore[side] || 0)) return;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      syncScroll(src, dst, dstSide);
    });
  };
  leftEl.addEventListener('scroll', make(leftEl, rightEl, 'left', 'right'), { passive: true });
  rightEl.addEventListener('scroll', make(rightEl, leftEl, 'right', 'left'), { passive: true });
}

/** 把目标侧滚到「与源侧顶部同一段落」的位置 */
function syncScroll(src, dst, dstSide) {
  const rows = src.querySelectorAll('.cmp-row');
  if (!rows.length) return;

  // 二分查找：第一个「底边还没滚出视口顶部」的段落，就是当前顶部可见段落
  let lo = 0;
  let hi = rows.length - 1;
  let idx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const el = rows[mid];
    if (el.offsetTop + el.offsetHeight <= src.scrollTop) lo = mid + 1;
    else {
      idx = mid;
      hi = mid - 1;
    }
  }

  const row = rows[idx];
  if (!row) return;
  const offset = row.offsetTop - src.scrollTop;
  const target = dst.querySelector(`.cmp-row[data-row="${idx}"]`);
  if (!target) return;

  COMPARE.ignore[dstSide] = Date.now() + 150;
  dst.scrollTop = Math.max(0, target.offsetTop - offset);
}

async function openCompare(scriptId, writerId) {
  closeCompare();

  const overlay = document.createElement('div');
  overlay.className = 'cmp-overlay';
  overlay.innerHTML = `
    <div class="cmp-shell">
      <div class="cmp-loading">
        <span class="cmp-spinner"></span>
        正在解析剧本并生成对比…
      </div>
    </div>`;
  document.body.appendChild(overlay);
  document.body.style.overflow = 'hidden';

  let data;
  try {
    data = await api(
      `/api/scripts/${scriptId}/compare?writerId=${encodeURIComponent(writerId)}`,
    );
  } catch (e) {
    overlay.innerHTML = `
      <div class="cmp-shell">
        <div class="cmp-error">
          <p>${cmpEsc(e.message)}</p>
          <button class="btn" data-cmp-close>关闭</button>
        </div>
      </div>`;
    overlay.querySelector('[data-cmp-close]').onclick = closeCompare;
    return;
  }

  COMPARE.data = data;
  COMPARE.onlyDiff = false;
  renderCompare(overlay, data);
}

function closeCompare() {
  const overlay = document.querySelector('.cmp-overlay');
  if (!overlay) return;
  if (COMPARE.onKeydown) {
    document.removeEventListener('keydown', COMPARE.onKeydown);
    COMPARE.onKeydown = null;
  }
  if (COMPARE.onResize) {
    window.removeEventListener('resize', COMPARE.onResize);
    COMPARE.onResize = null;
  }
  overlay.remove();
  if (!$('.drawer') && !$('.overlay')) document.body.style.overflow = '';
}
