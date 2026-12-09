#!/usr/bin/env bash
# =============================================================================
# 剧本内容中台 —— CentOS Stream 9 / Rocky 9 / AlmaLinux 9 一键部署脚本
#
# 前提：项目已上传到 /opt/script-hub（至少包含 server.js、public/、package.json）
# 用法：
#   sudo bash deploy/install-centos9.sh                       # 用 IP 访问（HTTP）
#   sudo DOMAIN=script.example.com EMAIL=you@example.com \
#        bash deploy/install-centos9.sh                       # 域名 + 自动签 HTTPS
#   sudo ADMIN_PASSWORD='你的强密码' bash deploy/install-centos9.sh
#
# 可选环境变量：APP_DIR / PORT / DOMAIN / EMAIL / ADMIN_USER / ADMIN_PASSWORD
# =============================================================================

set -euo pipefail

APP_DIR="${APP_DIR:-/opt/script-hub}"
PORT="${PORT:-5178}"
DOMAIN="${DOMAIN:-}"
EMAIL="${EMAIL:-}"
ADMIN_USER="${ADMIN_USER:-admin}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"

log()  { printf '\033[32m[deploy]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[warn]\033[0m  %s\n' "$*"; }
die()  { printf '\033[31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

[[ ${EUID} -eq 0 ]] || die "请用 root 或 sudo 运行"

# 兼容「上传时多套了一层目录」的情况，例如 /home/juben/script-hub/server.js
if [[ ! -f "$APP_DIR/server.js" && -f "$APP_DIR/script-hub/server.js" ]]; then
  APP_DIR="$APP_DIR/script-hub"
  log "检测到项目在子目录中，改用 $APP_DIR"
fi

# systemd 的 ProtectHome=true 会让服务看不到 /home，项目放在 /home 下必须关掉
PROTECT_HOME="ProtectHome=true"
case "$APP_DIR" in
  /home/*|/root/*) PROTECT_HOME="ProtectHome=false" ;;
esac

if [[ -r /etc/os-release ]]; then . /etc/os-release; fi
log "系统：${PRETTY_NAME:-unknown}"
log "项目目录：$APP_DIR"

# ---------------------------------------------------------------- 1. 基础依赖
log "检查基础依赖 ..."
dnf install -y dnf-plugins-core curl tar >/dev/null 2>&1 || die "dnf 安装基础依赖失败"

# ---------------------------------------------------------------- 2. Node.js
if ! command -v node >/dev/null 2>&1; then
  log "安装 Node.js 22 ..."
  curl -fsSL https://rpm.nodesource.com/setup_22.x | bash - >/dev/null
  dnf install -y nodejs >/dev/null
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
(( NODE_MAJOR >= 18 )) || die "Node 版本过低（$(node -v)），需要 18 及以上"
NODE_BIN="$(command -v node)"
log "Node $(node -v)（$NODE_BIN）"

# ---------------------------------------------------------------- 3. Nginx
if ! command -v nginx >/dev/null 2>&1; then
  log "安装 Nginx ..."
  dnf install -y nginx >/dev/null
fi

# ---------------------------------------------------------------- 3.5 时区
# 「认领满 5 天未交策划案自动取消」每天按服务器本地时间 03:00 跑；
# 时区不对会让它在北京时间中午跑，日志时间也全是 UTC，排查时容易看错。
if [[ "$(timedatectl show -p Timezone --value 2>/dev/null)" != "Asia/Shanghai" ]]; then
  log "设置时区为 Asia/Shanghai ..."
  timedatectl set-timezone Asia/Shanghai >/dev/null 2>&1 \
    && log "时区：$(timedatectl show -p Timezone --value)" \
    || warn "时区设置失败，请手动执行：timedatectl set-timezone Asia/Shanghai"
fi

# ---------------------------------------------------------------- 4. 运行用户
if ! id script >/dev/null 2>&1; then
  log "创建系统用户 script ..."
  useradd -r -s /sbin/nologin script 2>/dev/null \
    || useradd -r -m -d "$APP_DIR" -s /sbin/nologin script
fi

# ---------------------------------------------------------------- 5. 代码与依赖
[[ -f "$APP_DIR/server.js" ]] || die "未找到 $APP_DIR/server.js，请先把项目上传到 $APP_DIR（见 deploy/DEPLOY.md 第二节）"
cd "$APP_DIR"

log "安装生产依赖（可能需要 1-2 分钟）..."
if [[ -f package-lock.json ]]; then
  npm ci --omit=dev --no-audit --no-fund >/dev/null 2>&1 || npm install --omit=dev --no-audit --no-fund >/dev/null
else
  npm install --omit=dev --no-audit --no-fund >/dev/null
fi

HAD_DB=0
if [[ -f "$APP_DIR/data/db.json" ]]; then HAD_DB=1; fi

mkdir -p "$APP_DIR/data/uploads" /var/log/script-hub
case "$APP_DIR" in
  /home/*) warn "项目在 /home 下：会把 $APP_DIR 的属主改成 script，若这是某位用户的整个家目录请改用 /opt/script-hub" ;;
esac
chown -R script:script "$APP_DIR"

# ---------------------------------------------------------------- 6. 环境变量
if [[ -z "$ADMIN_PASSWORD" ]]; then
  if command -v openssl >/dev/null 2>&1; then
    ADMIN_PASSWORD="$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9' | cut -c1-14)"
  else
    ADMIN_PASSWORD="$(tr -dc 'A-Za-z0-9' </dev/urandom | head -c 14 || true)"
  fi
fi

cat > /etc/script-hub.env <<EOF
NODE_ENV=production
PORT=$PORT
HOST=127.0.0.1
# 仅当 data/db.json 不存在时生效：不写入演示数据，只创建管理员
SEED=0
ADMIN_USERNAME=$ADMIN_USER
ADMIN_PASSWORD=$ADMIN_PASSWORD
TRUST_PROXY=1
EOF
chmod 600 /etc/script-hub.env

# ---------------------------------------------------------------- 7. systemd
cat > /etc/systemd/system/script-hub.service <<EOF
[Unit]
Description=Script Hub (剧本内容中台)
After=network.target

[Service]
Type=simple
User=script
Group=script
WorkingDirectory=$APP_DIR
EnvironmentFile=/etc/script-hub.env
ExecStart=$NODE_BIN server.js
Restart=always
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=15
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
$PROTECT_HOME
ReadWritePaths=$APP_DIR/data

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable script-hub >/dev/null 2>&1
systemctl restart script-hub

log "等待服务启动 ..."
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 || {
  journalctl -u script-hub -n 30 --no-pager || true
  die "服务启动失败，请查看上面的日志"
}
log "服务已启动，监听 127.0.0.1:$PORT"

# ---------------------------------------------------------------- 8. 防火墙 + SELinux
if systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-service=http >/dev/null
  firewall-cmd --permanent --add-service=https >/dev/null
  firewall-cmd --reload >/dev/null
  log "firewalld 已放行 80/443"
else
  warn "firewalld 未运行，如有其他防火墙请自行放行 80/443"
fi

if [[ "$(getenforce 2>/dev/null || echo Disabled)" == "Enforcing" ]]; then
  setsebool -P httpd_can_network_connect 1 >/dev/null 2>&1 \
    && log "SELinux 已允许 Nginx 反向代理" \
    || warn "setsebool 失败，若出现 502 请手动执行：setsebool -P httpd_can_network_connect 1"
fi

# ---------------------------------------------------------------- 9. Nginx 配置
SERVER_NAME="$DOMAIN"
if [[ -z "$SERVER_NAME" ]]; then
  SERVER_NAME="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.' | grep -v '^127\.' | head -n1 || true)"
  [[ -n "$SERVER_NAME" ]] || die "未能获取服务器 IP，请用 DOMAIN=你的域名 或手动指定"
fi

if [[ -f /etc/nginx/conf.d/script-hub.conf ]]; then
  cp /etc/nginx/conf.d/script-hub.conf "/etc/nginx/conf.d/script-hub.conf.bak.$(date +%s)"
fi

cat > /etc/nginx/conf.d/script-hub.conf <<EOF
# 复用上游长连接：否则每个请求都要跟 Node 重新握手
upstream script_hub_backend {
    server 127.0.0.1:$PORT;
    keepalive 32;
    keepalive_timeout 60s;
}

server {
    listen 80;
    listen [::]:80;
    server_name $SERVER_NAME;

    # 批量上传每批最多 20 个文件、≤80MB，这里留足余量；单文件仍由应用层限制 60MB
    client_max_body_size 200m;
    client_body_timeout  600s;

    gzip on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_proxied any;
    gzip_types text/css application/javascript application/json text/plain image/svg+xml;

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
        proxy_connect_timeout 5s;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
EOF

nginx -t >/dev/null 2>&1 || { nginx -t; die "Nginx 配置校验失败"; }
systemctl enable nginx >/dev/null 2>&1
systemctl reload nginx 2>/dev/null || systemctl restart nginx
log "Nginx 已配置并重载"

# ---------------------------------------------------------------- 10. HTTPS
USE_HTTPS=0
if [[ -n "$DOMAIN" ]]; then
  if [[ -z "$EMAIL" ]]; then
    warn "已提供 DOMAIN 但缺少 EMAIL，跳过证书申请；可稍后手动执行：certbot --nginx -d $DOMAIN"
  else
    log "安装 certbot 并申请证书 ..."
    dnf install -y epel-release >/dev/null 2>&1 || true
    dnf install -y certbot python3-certbot-nginx >/dev/null 2>&1 || warn "certbot 安装失败，请手动配置 HTTPS"
    if command -v certbot >/dev/null 2>&1; then
      if certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$EMAIL" --redirect >/dev/null 2>&1; then
        USE_HTTPS=1
        log "HTTPS 证书已签发"
      else
        warn "证书申请失败：请确认域名已解析到本机且 80 端口可从公网访问，然后执行 certbot --nginx -d $DOMAIN"
      fi
    fi
  fi
fi

# ---------------------------------------------------------------- 11. 备份定时任务
if ! systemctl is-active --quiet crond; then
  dnf install -y cronie >/dev/null 2>&1 || true
  systemctl enable --now crond >/dev/null 2>&1 || true
fi
chmod +x "$APP_DIR/deploy/backup.sh" 2>/dev/null || true
CRON_LINE="30 3 * * * APP_DIR=$APP_DIR BACKUP_DIR=/opt/script-hub-backups $APP_DIR/deploy/backup.sh >> /var/log/script-hub/backup.log 2>&1"
( crontab -l 2>/dev/null | grep -v 'script-hub/deploy/backup.sh' || true; echo "$CRON_LINE" ) | crontab -
log "已添加每日 03:30 数据备份任务"

# ---------------------------------------------------------------- 12. 完成
if (( USE_HTTPS )); then
  URL="https://$DOMAIN"
else
  URL="http://$SERVER_NAME"
fi

echo
echo "=================================================="
echo " 剧本内容中台 部署完成"
echo "--------------------------------------------------"
echo " 访问地址 : $URL"
if (( HAD_DB )); then
echo " 管理员   : $ADMIN_USER（沿用已有数据中的密码）"
else
echo " 管理员   : $ADMIN_USER"
echo " 初始密码 : $ADMIN_PASSWORD"
echo "            （首次登录后请立即在「账号设置」中修改）"
fi
echo "--------------------------------------------------"
echo " 服务状态 : systemctl status script-hub"
echo " 实时日志 : journalctl -u script-hub -f"
echo " 数据目录 : $APP_DIR/data"
echo " 备份目录 : /opt/script-hub-backups"
echo "=================================================="
echo
echo "若访问不通，按顺序检查："
echo "  1) curl http://127.0.0.1:$PORT/healthz     # 应用是否存活"
echo "  2) systemctl status nginx                  # Nginx 是否运行"
echo "  3) getenforce && ausearch -m avc -ts recent # SELinux 是否拦截"
echo "  4) firewall-cmd --list-services            # 防火墙是否放行 http/https"
echo
