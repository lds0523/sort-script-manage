'use strict';

/**
 * 性能自检：分别测「服务端处理耗时」和「静态资源体积」。
 * 在服务器本机跑，如果这里的数字都很小，说明慢在网络/带宽，不在代码。
 *
 *   node tools/probe-perf.js                      # 默认 http://127.0.0.1:5178
 *   BASE=http://127.0.0.1:5178 node tools/probe-perf.js
 *   BASE=http://你的IP:5178 node tools/probe-perf.js   # 从自己电脑测到服务器的往返
 */

const BASE = process.env.BASE || 'http://127.0.0.1:5178';

let cookie = '';
async function req(p, opts = {}) {
  const t0 = process.hrtime.bigint();
  const res = await fetch(BASE + p, {
    ...opts,
    headers: { ...(opts.headers || {}), ...(cookie ? { Cookie: cookie } : {}) },
  });
  const t1 = process.hrtime.bigint();
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
  const buf = Buffer.from(await res.arrayBuffer());
  const t2 = process.hrtime.bigint();
  // Node 的 fetch 会自动解压 gzip，body 长度是解压后的，
  // 真实传输字节数要看 Content-Length 头
  const declared = Number(res.headers.get('content-length'));
  return {
    status: res.status,
    headers: res.headers,
    size: Number.isFinite(declared) && declared > 0 ? declared : buf.length,
    ttfb: Number(t1 - t0) / 1e6,
    total: Number(t2 - t0) / 1e6,
    json: () => JSON.parse(buf.toString('utf8')),
  };
}

const fmt = (n) => `${n.toFixed(1)}ms`;

(async () => {
  console.log(`目标: ${BASE}\n`);

  // 1. 静态资源
  console.log('— 静态资源（浏览器首次加载需要下载这些）');
  let totalGz = 0;
  for (const f of ['/', '/styles.css', '/compare.js', '/app.js']) {
    const r = await req(f, { headers: { 'Accept-Encoding': 'gzip' } });
    const enc = r.headers.get('content-encoding') || '无压缩';
    const cache = r.headers.get('cache-control') || '-';
    totalGz += r.size;
    console.log(
      `  ${f.padEnd(14)} ${String(r.size).padStart(7)} B  ${enc.padEnd(6)} ${fmt(r.total).padStart(9)}  ${cache}`,
    );
  }
  console.log(`  首屏合计约 ${(totalGz / 1024).toFixed(1)} KB（gzip 后）`);
  if (totalGz > 60 * 1024) {
    console.log('  ⚠ 超过 60KB，说明压缩可能没生效，检查反向代理的 gzip 配置');
  }

  // 2. 接口
  console.log('\n— 接口（点击一次菜单就是发一次这种请求）');
  const login = await req('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: process.env.USER_NAME || 'admin', password: process.env.USER_PASS || 'admin123' }),
  });
  console.log(`  登录            ${fmt(login.total).padStart(9)}  HTTP ${login.status}`);
  if (login.status !== 200) {
    console.log('  登录失败，后面的接口会返回 401；用 USER_NAME / USER_PASS 指定账号');
  }

  const paths = [
    ['/api/auth/me', '当前用户'],
    ['/api/meta', '基础数据'],
    ['/api/stats', '工作台统计'],
    ['/api/scripts?page=1&pageSize=20', '剧本列表'],
    ['/api/submissions', '交稿记录'],
    ['/api/writers', '编剧账号'],
  ];
  for (const [p, label] of paths) {
    const r = await req(p);
    const flag = r.total > 500 ? '  ⚠ 偏慢' : '';
    console.log(`  ${label.padEnd(14)} ${fmt(r.total).padStart(9)}  ${String(r.size).padStart(6)} B  HTTP ${r.status}${flag}`);
  }

  // 3. 诊断提示
  console.log('\n— 怎么判断瓶颈在哪');
  console.log('  在服务器本机跑：上面数字都很小 → 代码没问题，慢在网络或带宽');
  console.log('  在你自己电脑跑（BASE 改成公网地址）：');
  console.log('    · 接口耗时明显大于本机 → 网络往返延迟（RTT）大');
  console.log('    · 静态资源下载耗时远大于 TTFB → 服务器出网带宽小');
  console.log('\n  浏览器 F12 → Network → 点一次菜单，看那条请求的 Timing：');
  console.log('    Waiting(TTFB) 大 → 网络或服务端慢');
  console.log('    Content Download 大 → 带宽慢');
})();
