#!/usr/bin/env bash
# =============================================================================
# 备案通过后给站点装上 HTTPS（Let's Encrypt 免费证书）
#
# 做的事：
#   1. 装 certbot（dnf / apt 自适应）
#   2. 用 nginx 插件签证书（certonly，不碰你现有配置）
#   3. 备份旧配置 → 写带 443 的反代配置（80 全量 301 到 https）
#   4. nginx -t 失败自动回滚
#   5. 自检 http 301 / https 200，再验一次续期
#
# 用法：
#   sudo bash deploy/enable-https.sh --email you@example.com
#   sudo bash deploy/enable-https.sh --domain xymozi.xyz --email you@example.com --with-www
#   sudo bash deploy/enable-https.sh --email you@example.com --dry-run     # 只打印不执行
#   sudo bash deploy/enable-https.sh --email you@example.com --skip-renew-test
#
# 前置条件（脚本会自己检查）：
#   - Nginx 已装，/etc/nginx/conf.d/script-hub.conf 已存在（80 段反代）
#   - 域名 A 记录已指向本机，且 80 端口从公网可达（Let's Encrypt 要回源校验）
# =============================================================================

set -euo pipefail

DOMAIN="xymozi.xyz"
EMAIL=""
WITH_WWW=0
DRY=0
SKIP_RENEW_TEST=0
PRINT_CONF=0
CONF="${NGINX_CONF:-/etc/nginx/conf.d/script-hub.conf}"
PORT=""

# ------------------------------------------------------------------ 输出工具
c_info() { printf '\033[36m[信息]\033[0m %s\n' "$*"; }
c_ok()   { printf '\033[32m[成功]\033[0m %s\n' "$*"; }
c_warn() { printf '\033[33m[注意]\033[0m %s\n' "$*"; }
c_err()  { printf '\033[31m[错误]\033[0m %s\n' "$*" >&2; }
die()    { c_err "$*"; exit 1; }

run() {
  if [[ "$DRY" == "1" ]]; then
    printf '  \033[90m[dry-run]\033[0m %s\n' "$*"
    return 0
  fi
  "$@"
}

usage() {
  sed -n '3,26p' "$0" | sed 's/^# \{0,1\}//'
}

# ------------------------------------------------------------------ 参数解析
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="${2:?--domain 后面要跟域名}"; shift 2 ;;
    --email)  EMAIL="${2:?--email 后面要跟邮箱}"; shift 2 ;;
    --with-www) WITH_WWW=1; shift ;;
    --dry-run) DRY=1; shift ;;
    --print-conf) PRINT_CONF=1; shift ;;
    --skip-renew-test) SKIP_RENEW_TEST=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "不认识的参数：$1（用 --help 看用法）" ;;
  esac
done

[[ -n "$DOMAIN" ]] || die "缺少域名"
[[ -n "$EMAIL" ]] || die "缺少 --email。Let's Encrypt 要求留一个邮箱用于证书到期提醒"
[[ "$DRY" == "1" || "$PRINT_CONF" == "1" ]] || [[ $EUID -eq 0 ]] || die "请用 sudo 运行（要改 /etc/nginx 和签证书）"

SERVER_NAMES="$DOMAIN"
CERT_DOMAINS=(-d "$DOMAIN")

if [[ "$WITH_WWW" == "1" ]]; then
  SERVER_NAMES="$DOMAIN www.$DOMAIN"
  CERT_DOMAINS+=(-d "www.$DOMAIN")
fi

echo
c_info "域名：$DOMAIN"
c_info "邮箱：$EMAIL"
c_info "配置文件：$CONF"
echo

# ------------------------------------------------------------------ 1. 前置检查
command -v nginx >/dev/null 2>&1 || die "没装 Nginx。先跑 deploy/install-centos9.sh 或 deploy/add-nginx.sh"
[[ -f "$CONF" ]] || die "找不到 $CONF。先跑 deploy/install-centos9.sh 或 deploy/add-nginx.sh 把 80 段反代建起来"

# 从现有配置里读出 Node 端口，避免写死 5178 后跟实际不一致。
# 注意：配置里 proxy_pass 指向的是 upstream 名（script_hub_backend），
# 端口写在 upstream 块的 `server 127.0.0.1:5178;` 上，所以要匹配这一行。
PORT="$(sed -n 's/.*server[[:space:]]\{1,\}127\.0\.0\.1:\([0-9]\{1,\}\).*/\1/p' "$CONF" | head -1)"
PORT="${PORT:-5178}"
c_info "后端端口：127.0.0.1:$PORT"

# DNS 是否指向本机（只警告，不阻断：可能走了 CDN 或多 IP）
if command -v getent >/dev/null 2>&1; then
  RESOLVED="$(getent hosts "$DOMAIN" | awk '{print $1}' | head -1 || true)"
  if [[ -z "$RESOLVED" ]]; then
    c_warn "$DOMAIN 解析不到 IP。证书校验会失败，先去 DNS 加 A 记录"
  else
    c_info "$DOMAIN 解析到 $RESOLVED"
  fi
fi

if [[ "$WITH_WWW" == "1" ]] && command -v getent >/dev/null 2>&1; then
  if [[ -z "$(getent hosts "www.$DOMAIN" || true)" ]]; then
    die "www.$DOMAIN 没有解析记录，带上它签证书一定失败。去掉 --with-www，或先加一条 www 的 A 记录"
  fi
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
CERT_DIR="/etc/letsencrypt/live/$DOMAIN"

# ------------------------------------------------------------------ 5. 写新配置
conf_content() {
  cat <<NGINX
# 剧本内容中台 —— 由 deploy/enable-https.sh 生成（$STAMP）
# 证书续期由 certbot 的 systemd timer 自动完成，不用手动改这个文件。

upstream script_hub_backend {
    server 127.0.0.1:$PORT;
    # 必须小于 Node 的 server.keepAliveTimeout（65s），否则复用已关闭的连接会偶发 502
    keepalive 32;
    keepalive_timeout 60s;
}

# 80：只留证书校验目录，其余全量跳 HTTPS
server {
    listen 80;
    listen [::]:80;
    server_name $SERVER_NAMES;

    location /.well-known/acme-challenge/ {
        root /var/www/html;
    }

    location / {
        return 301 https://\$host\$request_uri;
    }
}

server {
    # 用 listen 上的 http2 参数，兼容 nginx 1.18 ~ 1.24（CentOS 9 自带 1.20）
    # 新版的 http2 on; 要 1.25.1+，写在这里会报 unknown directive
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name $SERVER_NAMES;

    ssl_certificate     $CERT_DIR/fullchain.pem;
    ssl_certificate_key $CERT_DIR/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_ciphers         HIGH:!aNULL:!MD5;
    ssl_session_cache   shared:SSL:10m;
    ssl_session_timeout 1d;

    # 批量上传每批 ≤20 个文件、≤80MB；单文件仍由应用层限制 60MB
    client_max_body_size 200m;
    client_body_timeout  600s;

    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header X-Content-Type-Options nosniff always;
    add_header X-Frame-Options SAMEORIGIN always;

    gzip on;
    gzip_vary on;
    gzip_comp_level 6;
    gzip_min_length 1024;
    gzip_proxied any;
    gzip_types
        text/plain text/css text/xml text/javascript
        application/javascript application/json application/xml
        application/rss+xml image/svg+xml;

    sendfile on;
    tcp_nopush on;

    access_log /var/log/nginx/script-hub.access.log;
    error_log  /var/log/nginx/script-hub.error.log;

    # 大文件下载 / 批量打包：不缓冲，边读边发
    location ~ ^/api/(scripts/[^/]+/download|submissions/batch-download) {
        proxy_pass http://script_hub_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";

        proxy_set_header Host              \$host;
        proxy_set_header X-Real-IP         \$remote_addr;
        proxy_set_header X-Forwarded-For   \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;

        proxy_request_buffering off;
        proxy_buffering off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }

    location / {
        proxy_pass http://script_hub_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";

        proxy_set_header Host              \$host;
        proxy_set_header X-Real-IP         \$remote_addr;
        proxy_set_header X-Forwarded-For   \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-Host  \$host;

        proxy_connect_timeout 5s;
        proxy_read_timeout 60s;
        proxy_send_timeout 60s;
    }
}
NGINX
}

if [[ "$PRINT_CONF" == "1" ]]; then
  conf_content
  exit 0
fi

# ------------------------------------------------------------------ 2. 装 certbot
# 顺序很重要：先看证书在不在。已经用 acme.sh 之类签好的话，根本不需要 certbot。
ensure_certbot() {
  if command -v certbot >/dev/null 2>&1; then
    c_ok "certbot 已装：$(certbot --version 2>&1 | head -1)"
    return 0
  fi

  c_info "安装 certbot…"
  local PM=""
  if command -v dnf >/dev/null 2>&1; then PM="dnf"
  elif command -v yum >/dev/null 2>&1; then PM="yum"
  fi

  if [[ -n "$PM" ]]; then
    # ① 先试常规装法（CentOS Stream / Rocky / Alma 自带 extras 源时能直接装）
    run $PM install -y epel-release >/dev/null 2>&1 || true
    run $PM install -y certbot python3-certbot-nginx >/dev/null 2>&1 && { c_ok "certbot 装好了"; return 0; }

    # ② 精简镜像（腾讯云 / 阿里云部分镜像）没有 epel-release 这个包，
    #    直接下 epel 的 rpm 装，绕开「No match for argument: epel-release」
    local V
    V="$(. /etc/os-release 2>/dev/null; echo "${VERSION_ID%%.*}")"
    local M
    for M in mirrors.cloud.tencent.com mirrors.aliyun.com; do
      run $PM install -y "https://$M/epel/epel-release-latest-${V}.noarch.rpm" >/dev/null 2>&1 || true
      run $PM install -y certbot python3-certbot-nginx >/dev/null 2>&1 && { c_ok "certbot 装好了（走镜像 epel）"; return 0; }
    done
    return 1
  fi

  if command -v apt-get >/dev/null 2>&1; then
    run apt-get update -qq
    run apt-get install -y certbot python3-certbot-nginx >/dev/null 2>&1 && { c_ok "certbot 装好了"; return 0; }
    return 1
  fi

  return 1
}

# ------------------------------------------------------------------ 3. 签证书
if [[ -f "$CERT_DIR/fullchain.pem" ]]; then
  c_ok "证书已存在：$CERT_DIR/fullchain.pem（跳过签发）"
else
  if ! ensure_certbot; then
    echo
    c_warn "装不上 certbot —— 你的镜像源里没有 epel / certbot 包"
    echo
    echo "  两条路，选一条："
    echo
    echo "  【A】手动补 epel 源再装（CentOS / Rocky / Alma 9 适用）："
    echo "      sudo dnf install -y https://mirrors.cloud.tencent.com/epel/epel-release-latest-9.noarch.rpm"
    echo "      sudo dnf install -y certbot python3-certbot-nginx"
    echo "      certbot --version   # 有输出就回来重跑本脚本"
    echo
    echo "  【B】用 acme.sh（纯 shell，不依赖包管理器，国内可用）："
    echo "      curl https://get.acme.sh | sh -s email=$EMAIL"
    echo "      sudo systemctl stop nginx      # standalone 要独占 80 端口，会中断几十秒"
    echo "      ~/.acme.sh/acme.sh --issue --server letsencrypt ${CERT_DOMAINS[*]} --standalone"
    echo "      sudo systemctl start nginx"
    echo "      sudo mkdir -p $CERT_DIR"
    echo "      sudo ~/.acme.sh/acme.sh --install-cert -d $DOMAIN \\"
    echo "          --key-file $CERT_DIR/privkey.pem \\"
    echo "          --fullchain-file $CERT_DIR/fullchain.pem \\"
    echo "          --reloadcmd 'systemctl reload nginx'"
    echo
    echo "  走 B 的话，证书会落在 $CERT_DIR，再跑一次本脚本即可（会跳过签发，直接写 443 配置）。"
    echo
    exit 1
  fi

  c_info "申请证书（Let's Encrypt 会从公网回源校验 $DOMAIN 的 80 端口）…"
  # certonly：只签证书不改配置，443 段由本脚本自己写，避免 certbot 把配置改乱
  run certbot certonly --nginx "${CERT_DOMAINS[@]}" \
      --agree-tos -m "$EMAIL" --non-interactive --keep-until-expiring
  if [[ "$DRY" == "1" ]]; then
    c_info "（dry-run）以上只是演练，没有真的签发"
  else
    c_ok "证书已签发：$CERT_DIR"
  fi
fi

[[ "$DRY" == "1" ]] || [[ -f "$CERT_DIR/fullchain.pem" ]] || die "证书没生成，中止"

# ------------------------------------------------------------------ 4. 备份旧配置
BAK="$CONF.bak.$STAMP"
if [[ "$DRY" == "1" ]]; then
  printf '  \033[90m[dry-run]\033[0m cp %s %s\n' "$CONF" "$BAK"
else
  cp -a "$CONF" "$BAK"
  c_ok "旧配置已备份：$BAK"
fi

# ------------------------------------------------------------------ 5. 写新配置

if [[ "$DRY" == "1" ]]; then
  printf '  \033[90m[dry-run]\033[0m 写入 %s（加 --print-conf 可直接看内容）\n' "$CONF"
else
  conf_content > "$CONF"
  c_ok "新配置已写入（80 跳转 + 443 反代）"
fi

# ------------------------------------------------------------------ 6. 语法检查 + 回滚
if [[ "$DRY" == "1" ]]; then
  printf '  \033[90m[dry-run]\033[0m nginx -t\n  \033[90m[dry-run]\033[0m systemctl reload nginx\n'
else
  if nginx -t 2>/tmp/nginx-t.log; then
    c_ok "nginx 配置语法通过"
    systemctl reload nginx
    c_ok "Nginx 已重载"
  else
    c_err "nginx -t 失败，正在回滚…"
    sed 's/^/    /' /tmp/nginx-t.log >&2
    cp -a "$BAK" "$CONF"
    systemctl reload nginx 2>/dev/null || true
    die "已回滚到旧配置（$BAK）。把上面的报错发我看"
  fi
fi

# ------------------------------------------------------------------ 7. 自检
if [[ "$DRY" == "1" ]]; then
  printf '  \033[90m[dry-run]\033[0m 自检 http 301 / https 200\n'
else
  echo
  c_info "自检…"
  sleep 1

  HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H "Host: $DOMAIN" http://127.0.0.1/ || echo 000)"
  if [[ "$HTTP_CODE" == "301" || "$HTTP_CODE" == "302" ]]; then
    c_ok "http://$DOMAIN → $HTTP_CODE（跳转到 HTTPS）"
  else
    c_warn "http://$DOMAIN 返回 $HTTP_CODE（期望 301），检查 80 段是否生效"
  fi

  HTTPS_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/healthz" || echo 000)"
  if [[ "$HTTPS_CODE" == "200" ]]; then
    c_ok "https://$DOMAIN/healthz → 200（证书有效、反代正常）"
  else
    c_warn "https://$DOMAIN/healthz 返回 $HTTPS_CODE（期望 200）"
    echo "    排查：journalctl -u nginx -n 30 --no-pager"
    echo "          curl -v --resolve $DOMAIN:443:127.0.0.1 https://$DOMAIN/healthz"
  fi

  # 证书信息
  if command -v openssl >/dev/null 2>&1; then
    echo
    echo "$CERT_DIR/fullchain.pem 有效期："
    openssl x509 -in "$CERT_DIR/fullchain.pem" -noout -dates 2>/dev/null | sed 's/^/    /' || true
  fi
fi

# ------------------------------------------------------------------ 8. 续期验证
if [[ "$SKIP_RENEW_TEST" == "0" ]]; then
  echo
  c_info "验证自动续期（certbot renew --dry-run，约 1 分钟）…"
  if [[ "$DRY" == "1" ]]; then
    printf '  \033[90m[dry-run]\033[0m certbot renew --dry-run\n'
  elif certbot renew --dry-run >/tmp/certbot-renew.log 2>&1; then
    c_ok "续期演练通过，证书到期前会自动续"
  else
    c_warn "续期演练失败，日志：/tmp/certbot-renew.log"
    sed -n '$p' /tmp/certbot-renew.log | sed 's/^/    /' || true
  fi
fi

if [[ "$DRY" == "1" ]]; then
  echo
  c_info "dry-run 结束，什么都没改。去掉 --dry-run 再跑一次就会真的执行。"
  exit 0
fi

# ------------------------------------------------------------------ 9. 收尾
echo
c_ok "HTTPS 已就绪：https://$DOMAIN"
echo
echo "接下来建议："
echo "  1. 浏览器打开 https://$DOMAIN 确认小锁头正常"
echo "  2. 业务系统在 https://$DOMAIN/console"
echo "  3. 证书续期由 systemd timer 自动跑，手动查：systemctl list-timers | grep certbot"
echo
echo "回滚（万一有问题）："
echo "  sudo cp -a $BAK $CONF && sudo nginx -t && sudo systemctl reload nginx"
echo
