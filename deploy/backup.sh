#!/usr/bin/env bash
# 剧本内容中台 —— 数据备份
# 安装：chmod +x deploy/backup.sh
# 定时：crontab -e
#   30 3 * * * /opt/script-hub/deploy/backup.sh >> /var/log/script-hub/backup.log 2>&1

set -euo pipefail

APP_DIR="${APP_DIR:-/opt/script-hub}"
BACKUP_DIR="${BACKUP_DIR:-/opt/script-hub-backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"

mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y%m%d-%H%M%S)"
TARGET="$BACKUP_DIR/script-hub-$STAMP.tar.gz"

tar -czf "$TARGET" -C "$APP_DIR" data
echo "[$(date '+%F %T')] 已备份到 $TARGET ($(du -h "$TARGET" | cut -f1))"

# 清理过期备份
find "$BACKUP_DIR" -name 'script-hub-*.tar.gz' -type f -mtime +"$KEEP_DAYS" -print -delete

# 恢复方法：
#   systemctl stop script-hub
#   tar -xzf script-hub-YYYYmmdd-HHMMSS.tar.gz -C /opt/script-hub
#   chown -R script:script /opt/script-hub/data
#   systemctl start script-hub
