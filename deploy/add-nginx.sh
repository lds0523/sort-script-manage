#!/usr/bin/env bash
#
# 已经用 systemd 跑着 script-hub，现在补一层 Nginx 反向代理。
#
# 做的事：
#   1. 装 Nginx（apt / dnf 自动识别）
#   2. 写反代配置（server_name 用域名或 _，client_max_body_size 200m）
#   3. nginx -t 校验后启动
#   4. 用 systemd drop-in 把 Node 收回 127.0.0.1（不动原 unit 文件，可随时删掉回滚）
#   5. 防火墙移除 5178 的公网放行（只留 80/443）
#   6. CentOS 的 SELinux 放行反代
#   7. 自检：本机 curl 走 Nginx 应该拿到 200
#
# 用法：
#   sudo bash deploy/add-nginx.sh                              # 用 IP 访问（HTTP）
#   sudo bash deploy/add-nginx.sh --domain script.example.com  # 用域名（HTTP）
#   sudo bash deploy/add-nginx.sh --domain script.example.com --cert you@example.com
#                                                              # 顺带签 HTTPS 证书
# 可选：
#   --port 5178         Node 监听端口（默认 5178）
#   --app-dir /opt/script-hub  项目目录（默认 /opt/script-hub）
#   --dry-run           只打印将要执行的动作，不落盘
#
set -euo pipefail

APP_DIR="/opt/script-hub"
PORT="5178"
DOMAIN=""
CERT_EMAIL=""
DRY_RUN=0
NGINX_CONF="/etc/nginx/conf.d/script-hub.conf"
UNIT="script-hub"

c_ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
c_info() { printf '\033[36m·\033[0m %s\n' "$*"; }
c_warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
die()    { printf '\033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

run() {
  if [[ $DRY_RUN -eq 1 ]]; then
    printf '  [dry-run] %s\n' "$*"
  else
    eval "$@"
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --cert)   CERT_EMAIL="${2:-}"; shift 2 ;;
    --port)   PORT="${2:-5178}"; shift 2 ;;
    --app-dir) APP_DIR="${2:-/opt/script-hub}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "未知参数：$1（用 --help 看用法）" ;;
  esac
done

[[ $EUID -eq 0 ]] || die "需要 root：sudo bash $0"

echo
c_info "项目目录：$APP_DIR"
c_info "Node 端口：$PORT"
c_info "访问域名：${DOMAIN:-（无，用服务器 IP）}"

# ---------------------------------------------------------------- 0. 前置检查
[[ -f "$APP_DIR/server.js" ]] || die "在 $APP_DIR 下找不到 server.js，用 --app-dir 指定项目目录"
systemctl list-unit-files | grep -q "^${UNIT}.service" \
  || die "找不到 systemd 服务 $UNIT（先用 deploy/script-hub.service 装好）"

if ! systemctl is-active --quiet "$UNIT"; then
  c_warn "$UNIT 当前没在运行，先启动它"
  run "systemctl start $UNIT"
fi

# 端口是否被别的进程占用
if command -v ss >/dev/null 2>&1; then
  LISTEN_LINE="$(ss -lntp 2>/dev/null | grep ":$PORT " || true)"
else
  LISTEN_LINE="$(netstat -lntp 2>/dev/null | grep ":$PORT " || true)"
fi
[[ -n "$LISTEN_LINE" ]] || die "$PORT 端口没有在监听，先看 journalctl -u $UNIT -n 50"
c_info "当前监听：$(echo "$LISTEN_LINE" | awk '{print $4}' | head -n1)"

# 如果 80 端口已被别的站点占用，提醒但继续（用户自己决定）
if command -v ss >/dev/null 2>&1 && ss -lnt 2>/dev/null | grep -qE '[:.]80 '; then
  if ! command -v nginx >/dev/null 2>&1; then
    c_warn "80 端口已被其他进程占用，Nginx 起来后可能抢不到 80，请先确认"
  fi
fi

# ---------------------------------------------------------------- 1. 装 Nginx
if command -v nginx >/dev/null 2>&1; then
  c_ok "Nginx 已安装：$(nginx -v 2>&1 | sed 's/^nginx version: //')"
else
  c_info "安装 Nginx ..."
  if command -v apt-get >/dev/null 2>&1; then
    run "apt-get update -qq && apt-get install -y nginx"
  elif command -v dnf >/dev/null 2>&1; then
    run "dnf install -y nginx"
  elif command -v yum >/dev/null 2>&1; then
    run "yum install -y nginx"
  else
    die "无法识别包管理器，请手动安装 nginx"
  fi
  c_ok "Nginx 安装完成"
fi

# ---------------------------------------------------------------- 2. 写配置
SERVER_NAME="${DOMAIN:-_}"
if [[ -f "$NGINX_CONF" ]]; then
  BACKUP="${NGINX_CONF}.bak.$(date +%s)"
  c_warn "已存在 $NGINX_CONF，备份到 $BACKUP"
  run "cp '$NGINX_CONF' '$BACKUP'"
fi

c_info "写入反代配置 → $NGINX_CONF"
TMP_CONF="$(mktemp)"
cat > "$TMP_CONF" <<EOF
# script-hub 反向代理（由 deploy/add-nginx.sh 生成）
upstream script_hub_backend {
    server 127.0.0.1:$PORT;
    # 连接池：最多缓存 32 条空闲连接、复用 60 秒。
    # 必须小于 Node 的 server.keepAliveTimeout（65s，见 server.js 启动处），
    # 否则池子里的连接已被 Node 关掉，下一次复用会偶发 502。
    keepalive 32;
    keepalive_timeout 60s;
}

server {
    listen 80;
    listen [::]:80;
    server_name $SERVER_NAME;

    # 批量上传一批最多 20 个文件、≤80MB，留足余量；单文件仍由应用层限制 60MB
    client_max_body_size 200m;
    client_body_timeout  600s;

    gzip on;
    gzip_vary on;
    gzip_comp_level 6;
    gzip_min_length 1024;
    gzip_proxied any;
    gzip_types
        text/plain text/css text/xml text/javascript
        application/javascript application/json application/xml
        application/rss+xml image/svg+xml;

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
EOF
run "cp '$TMP_CONF' '$NGINX_CONF'"
rm -f "$TMP_CONF"

# ---------------------------------------------------------------- 3. 校验并启动
c_info "校验配置 ..."
if [[ $DRY_RUN -eq 0 ]]; then
  nginx -t || die "nginx -t 失败，配置没通过校验，原配置已备份"
fi
c_ok "配置校验通过"

if systemctl list-unit-files | grep -q '^nginx.service'; then
  run "systemctl enable --now nginx"
  run "systemctl reload nginx"
else
  run "nginx -s reload 2>/dev/null || nginx"
fi
c_ok "Nginx 已启动"

# ---------------------------------------------------------------- 4. 收回 Node
# 用 drop-in 覆盖 HOST，不动原 unit 文件；回滚只要删掉这个目录再 daemon-reload
c_info "把 Node 收回 127.0.0.1（drop-in，不改原 unit 文件）"
DROPIN_DIR="/etc/systemd/system/${UNIT}.service.d"
run "mkdir -p '$DROPIN_DIR'"
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$DROPIN_DIR/10-listen-local.conf" <<EOF
# 由 deploy/add-nginx.sh 生成：只监听本机，对外统一走 Nginx
[Service]
Environment=HOST=127.0.0.1
EOF
fi
run "systemctl daemon-reload"
run "systemctl restart $UNIT"
c_ok "Node 已重启并只听 127.0.0.1"

# ---------------------------------------------------------------- 5. 防火墙
c_info "收紧防火墙：移除 $PORT 的公网放行，保留 80/443"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  run "ufw allow 80/tcp >/dev/null 2>&1 || true"
  run "ufw allow 443/tcp >/dev/null 2>&1 || true"
  run "ufw delete allow $PORT/tcp >/dev/null 2>&1 || true"
  c_ok "ufw 已放行 80/443，撤销 $PORT"
elif command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
  run "firewall-cmd --permanent --add-service=http >/dev/null 2>&1 || true"
  run "firewall-cmd --permanent --add-service=https >/dev/null 2>&1 || true"
  run "firewall-cmd --permanent --remove-port=$PORT/tcp >/dev/null 2>&1 || true"
  run "firewall-cmd --reload >/dev/null 2>&1 || true"
  c_ok "firewalld 已放行 http/https，撤销 $PORT"
else
  c_warn "没检测到启用的 ufw / firewalld，跳过（云服务器记得在安全组里关掉 $PORT）"
fi

# ---------------------------------------------------------------- 6. SELinux
if [[ "$(getenforce 2>/dev/null || echo Disabled)" == "Enforcing" ]]; then
  run "setsebool -P httpd_can_network_connect 1"
  c_ok "SELinux 已允许 Nginx 反代（否则会 502）"
fi

# ---------------------------------------------------------------- 7. 自检
echo
c_info "自检 ..."
if [[ $DRY_RUN -eq 1 ]]; then
  c_warn "dry-run 模式，跳过自检"
  exit 0
fi

sleep 2
HOST_HEADER="${DOMAIN:-127.0.0.1}"
CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $HOST_HEADER" "http://127.0.0.1/healthz" || echo 000)"
if [[ "$CODE" == "200" ]]; then
  c_ok "通过 Nginx 访问 /healthz 返回 200"
else
  c_warn "通过 Nginx 访问 /healthz 返回 $CODE，排查："
  echo "    systemctl status nginx"
  echo "    tail -30 /var/log/nginx/error.log"
  echo "    journalctl -u $UNIT -n 30"
fi

LISTEN_AFTER="$( (ss -lnt 2>/dev/null || netstat -lnt 2>/dev/null) | grep ":$PORT " | awk '{print $4}' | head -n1 )"
c_info "Node 现在监听：${LISTEN_AFTER:-（未检测到）}"

echo
if [[ -n "$CERT_EMAIL" && -n "$DOMAIN" ]]; then
  c_info "申请 HTTPS 证书 ..."
  if command -v certbot >/dev/null 2>&1; then
    certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$CERT_EMAIL" --redirect \
      && c_ok "HTTPS 已就绪：https://$DOMAIN" \
      || c_warn "证书申请失败，请确认域名已解析到本机且 80 端口公网可达"
  else
    c_warn "没装 certbot。装完再跑："
    echo "    apt install -y certbot python3-certbot-nginx   # CentOS: dnf install -y certbot python3-certbot-nginx"
    echo "    certbot --nginx -d $DOMAIN"
  fi
elif [[ -n "$DOMAIN" ]]; then
  c_info "要上 HTTPS 再跑一次："
  echo "    apt install -y certbot python3-certbot-nginx"
  echo "    certbot --nginx -d $DOMAIN"
fi

echo
c_ok "完成。访问地址：${DOMAIN:+http://$DOMAIN}${DOMAIN:-http://服务器IP}"
echo
echo "回滚（改回直连 $PORT）："
echo "    sudo rm -rf /etc/systemd/system/${UNIT}.service.d"
echo "    sudo systemctl daemon-reload && sudo systemctl restart $UNIT"
echo "    sudo rm -f $NGINX_CONF && sudo systemctl reload nginx"
