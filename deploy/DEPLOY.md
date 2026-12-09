# 公网部署指南（单台小服务器）

本应用是单进程 Node 服务，数据存本地文件，**不需要数据库**。1 核 1G 的轻量服务器完全够用：

| 资源 | 实际占用 |
| --- | --- |
| 内存 | 常驻约 60–100 MB（Node 22） |
| CPU | 空闲接近 0，上传/下载时短暂占用 |
| 磁盘 | 代码约 15 MB（含 node_modules）+ 剧本文件（按实际大小） |
| 依赖 | 仅 Node.js 22 与 Nginx，无需 MySQL/Redis |

> 注意：数据存 `data/`（`db.json` + `uploads/`），**必须持久化并定期备份**，不要放在临时目录。

---

## 零、一键部署（CentOS Stream 9 / Rocky 9 / AlmaLinux 9）

CentOS Stream 9 完全支持（glibc 2.34，可直接跑 Node 22 官方 RPM）。代码上传后执行一条命令即可：

```bash
# ① 本地：上传代码（不要带 data/，服务器会自己建库）
rsync -avz --exclude node_modules --exclude data --exclude shots \
  ./script-hub/ root@你的服务器IP:/opt/script-hub/

# ② 服务器：一键安装（有域名会自动签 HTTPS）
ssh root@你的服务器IP
cd /opt/script-hub
sudo DOMAIN=script.example.com EMAIL=you@example.com bash deploy/install-centos9.sh

# 没有域名（用 IP + HTTP 访问）：
sudo bash deploy/install-centos9.sh
```

脚本会自动完成：装 Node 22 / Nginx / certbot → 建 `script` 用户 → 装依赖 → 生成空库与随机管理员密码 → 配置 systemd 服务 → 放行 firewalld → 处理 SELinux → 写 Nginx 反代 → 申请证书 → 添加每日备份定时任务，最后打印访问地址和初始密码。

常用可选参数：`ADMIN_PASSWORD='自定义密码'`、`PORT=5178`、`APP_DIR=/opt/script-hub`。

---

## 一、准备服务器

以 Ubuntu 22.04 / Debian 12 为例：

```bash
# 1. 安装 Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs nginx

# 2. 建一个专用系统用户（不要用 root 跑服务）
sudo useradd -r -m -d /opt/script-hub -s /usr/sbin/nologin script

# 3. 放行端口
sudo ufw allow 22,80,443/tcp && sudo ufw enable
```

### CentOS / Rocky / AlmaLinux 版本（dnf + firewalld + SELinux）

```bash
# 1. Node.js 22
sudo dnf install -y dnf-plugins-core
curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
sudo dnf install -y nodejs git rsync

# 2. Nginx + certbot
sudo dnf install -y nginx
sudo dnf install -y epel-release
sudo dnf install -y certbot python3-certbot-nginx

# 3. 服务用户 + 目录
sudo useradd -r -m -d /opt/script-hub -s /sbin/nologin script

# 4. 防火墙放行（CentOS 用 firewalld，不是 ufw）
sudo firewall-cmd --permanent --add-service=http --add-service=https
sudo firewall-cmd --reload

# 5. 关键：SELinux 默认禁止 Nginx 反代到本机端口，不放行会一直 502
sudo setsebool -P httpd_can_network_connect 1
getenforce    # 显示 Enforcing 才需要第 5 步；Permissive/Disabled 可跳过
```

> **CentOS 7 注意**：系统已 EOL，glibc 2.17 无法运行 Node 18+，且官方源已停止维护。建议直接换 Rocky Linux 9 / AlmaLinux 9 / CentOS Stream 9；如果必须留在 7，只能用 Docker 方式（见方案 C）或降级到 Node 16（不推荐）。

## 二、上传代码

在**本地**项目目录执行（把 `1.2.3.4` 换成服务器 IP）：

```bash
rsync -avz --exclude node_modules --exclude shots --exclude data \
  ./script-hub/ root@1.2.3.4:/tmp/script-hub/

ssh root@1.2.3.4
sudo mv /tmp/script-hub /opt/script-hub
cd /opt/script-hub
sudo npm ci --omit=dev          # 只装生产依赖
sudo mkdir -p data/uploads
sudo chown -R script:script /opt/script-hub
sudo -u script node tools/make-samples.js   # 可选：生成示例 docx
```

> 首次启动会自动生成演示数据（16 个剧本 + 7 个账号）。**正式使用建议用空库启动**，避免带演示数据上线：
>
> ```bash
> sudo -u script env SEED=0 ADMIN_PASSWORD='你的强密码' node server.js   # 首次运行建库后 Ctrl+C
> ```
>
> 之后 `data/db.json` 已存在，重启不会再次写入演示数据。也可以把这两个变量写进 systemd 的 `Environment=`（见下一节）。

## 三、启动服务

### 方案 A：systemd（推荐，系统自带）

```bash
sudo cp deploy/script-hub.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now script-hub
systemctl status script-hub        # 看到 active (running) 即成功
curl http://127.0.0.1:5178/healthz # {"ok":true,...}
journalctl -u script-hub -f        # 查看日志
```

可用环境变量（systemd 里加 `Environment=XXX=yyy`，或直接 `XXX=yyy node server.js`）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | 5178 | 监听端口 |
| `HOST` | 0.0.0.0 | 监听地址，反代场景建议 `127.0.0.1` |
| `DATA_DIR` | `./data` | 数据目录，可指向独立磁盘 |
| `SEED` | — | 设为 `0` 时首次启动不写入演示数据 |
| `ADMIN_PASSWORD` | admin123 | 首次建库时的管理员密码 |
| `TRUST_PROXY` | 1 | 设为 `0` 关闭对 `X-Forwarded-*` 的信任（不接反代时） |
| `CLAIM_PLAN_DEADLINE_DAYS` | 5 | 认领后几天没交策划案自动取消认领 |
| `CLAIM_SWEEP_HOUR` | 3 | 每天几点跑这个检查（**服务器本地时间**，见下一节） |
| `CLAIM_AUTO_RELEASE` | 1 | 设 `0` 关掉自动取消，只保留管理员手动触发 |
| `SHOW_RANKING` | 1 | 设 `0` 关掉首页「行业榜单」（服务器出不了网时） |

### 方案 B：PM2

```bash
sudo npm i -g pm2
sudo mkdir -p /var/log/script-hub && sudo chown script:script /var/log/script-hub
sudo -u script pm2 start deploy/ecosystem.config.js
sudo -u script pm2 save
sudo env PATH=$PATH pm2 startup systemd -u script --hp /opt/script-hub
```

### 方案 C：Docker（最省事）

```bash
cd /opt/script-hub
docker compose up -d --build
docker compose logs -f
```

数据在 `script-hub-data` 卷中，升级只需 `docker compose up -d --build`。

## 三·五、时区与出网（两个容易漏的前提）

### 时区

后台有个每天跑的定时任务（**认领满 5 天未交策划案自动取消**，默认本地时间 03:00），按**服务器本地时区**计算。国内服务器请设成上海时区，否则它会拖到北京时间中午才跑，`journalctl` 里的时间也全是 UTC，排查时容易看错：

```bash
sudo timedatectl set-timezone Asia/Shanghai
timedatectl          # 确认 Time zone: Asia/Shanghai (CST, +0800)
```

`install-centos9.sh` 已自动设置。服务启动日志会打印下次检查时间，可以核对：

```bash
journalctl -u script-hub | grep 认领超时
# [认领超时] 下次检查 2026-11-04 03:00（认领满 5 天未交策划案自动释放）
```

### 出网

首页「行业榜单」是**服务端**去抓红果短剧的公开榜单页，需要服务器能出网访问：

- `https://novelquickapp.com` —— 榜单页（数据内嵌在 HTML 里）
- `https://*.byteimg.com` 等图床 —— 剧集封面（经 `/api/rankings/:platform/cover` 代理，避免浏览器直连被拦）

```bash
curl -sI -m 10 'https://novelquickapp.com/hongguo/ug/pages/hot-list-share' | head -1   # 期望 HTTP/2 200
```

抓不到不影响业务：首页会显示「榜单更新失败」的黄色提示条 + 上一次缓存，其余功能照常。若服务器在只放行 80/443 出网的环境里，直接设 `SHOW_RANKING=0` 关掉榜单模块。

## 四、Nginx + HTTPS

> **已经用 systemd 直接跑起来了，现在才要补 Nginx？** 不用重装、不用改代码，一条命令：
>
> ```bash
> cd /opt/script-hub
> sudo bash deploy/add-nginx.sh --domain 你的域名          # 没域名就省略 --domain
> sudo bash deploy/add-nginx.sh --domain 你的域名 --cert you@example.com   # 顺带签 HTTPS
> ```
>
> 脚本自动完成：装 Nginx → 写反代（200m 上传上限）→ `nginx -t` → 启动 → 用 **systemd drop-in** 把 Node 收回 `127.0.0.1`（不改原 unit 文件）→ 防火墙撤掉 5178 的公网放行 → SELinux 放行 → 自检 `/healthz` 返回 200，最后打印回滚命令。加 `--dry-run` 可以先看它要做什么。

### 不用 Nginx，直接暴露 5178 行不行？

技术上能跑（`HOST=0.0.0.0` + 防火墙放行 5178，浏览器访问 `http://IP:5178`），但会缺三样东西：

| 缺什么 | 后果 |
| --- | --- |
| **HTTPS** | 登录密码、剧本正文全是明文传输；Cookie 拿不到 `Secure`，共用网络下容易被嗅探 |
| **真实 IP** | 登录失败限流按 IP 算，但直连时拿到的就是客户端 IP —— 这一条其实还行；接了 Nginx 反而必须传 `X-Forwarded-For`（模板已配） |
| **端口与证书管理** | 换端口要通知所有人；以后想上 HTTPS 还得再折腾一次；80/443 被占用时没法复用 |

如果只是内网自用、几个人访问，直连 5178 也能接受；**只要公网可达、且里面是真实剧本和账号，就建议加 Nginx**。

### 备案通过后开 HTTPS（推荐）

备案没下来时，大陆服务器会拦截域名访问，certbot 的 HTTP-01 校验回不了源，签不了证书。**备案通过后**用这条命令一次搞定：

```bash
cd /opt/script-hub
sudo bash deploy/enable-https.sh --email you@example.com
sudo bash deploy/enable-https.sh --email you@example.com --with-www   # www 也一起签（DNS 里要有 www 的 A 记录）
```

它比直接 `certbot --nginx` 多做几件事：

1. 只**签证书**（`certonly`），不用 certbot 改配置 —— 避免它把 `client_max_body_size`、upstream keepalive、下载 location 关缓冲这些设置冲掉
2. 自己写 80 跳转 + 443 反代（带 HSTS、gzip、http2），域名和 Node 端口从现有配置里读，不用手改
3. 改之前备份到 `script-hub.conf.bak.时间戳`，`nginx -t` 失败**自动回滚**
4. 自检 `http://域名` 返回 301、`https://域名/healthz` 返回 200
5. 跑一次 `certbot renew --dry-run`，确认自动续期能成

先演练不改动：加 `--dry-run`；只想看要写入的配置：`--print-conf`。

> 常见失败：① 域名 A 记录还没生效 → `dig +short 你的域名` 确认；② 云厂商控制台还没做「备案接入」→ 80 端口对域名仍是拦截状态；③ 服务器在 CDN 后面 → certbot 走 HTTP-01 可能拿不到源站，需要改 DNS-01。

### 从零配置（还没跑过 add-nginx.sh）

有域名、要上 HTTPS 时，**先用纯 HTTP 版跑通，再交给 certbot 补证书**（直接用带 443 段的完整配置会因为没有证书文件而 `nginx -t` 失败）：

```bash
# 1. 域名解析：把 script.example.com 的 A 记录指向服务器 IP

# 2. 先用 80 段跑通
sudo cp deploy/nginx-http-only.conf /etc/nginx/conf.d/script-hub.conf
sudo vim /etc/nginx/conf.d/script-hub.conf     # server_name 换成你的域名
sudo nginx -t && sudo systemctl reload nginx
curl -I http://script.example.com              # 期望 200

# 3. 申请证书：certbot 会自动补 443 段 + HTTP 跳转 + 续期
sudo apt install -y certbot python3-certbot-nginx     # CentOS：dnf install -y certbot python3-certbot-nginx
sudo certbot --nginx -d script.example.com

# 4. 确认
sudo nginx -t && sudo systemctl reload nginx
```

证书已经有的（或想手动控制 443 段），直接用完整模板：

```bash
sudo cp deploy/nginx.conf /etc/nginx/conf.d/script-hub.conf
sudo vim /etc/nginx/conf.d/script-hub.conf     # 替换所有 script.example.com
sudo nginx -t && sudo systemctl reload nginx
```

完成后访问 `https://script.example.com`。

### 这份配置里几个不能改的参数

| 参数 | 值 | 为什么 |
| --- | --- | --- |
| `client_max_body_size` | `200m` | 默认 1m 会让上传直接 **413**。批量上传一批最多 20 个文件、≤80MB，加 multipart 开销要留余量；单文件仍由应用层卡 60MB |
| `proxy_set_header X-Forwarded-Proto` | `$scheme` | 少了它，应用认为当前是 HTTP，Cookie 不带 `Secure`；HTTPS 下某些浏览器/策略会丢登录态 |
| `proxy_set_header X-Forwarded-For` | `$proxy_add_x_forwarded_for` | 应用靠它拿真实 IP 做**登录失败限流**（同 IP 10 分钟 8 次）。不传的话所有请求都是 `127.0.0.1`，一个人输错密码就能把所有人锁住 |
| `proxy_set_header Connection ""` | 空 | 配合 `upstream keepalive 32` 复用连接；不写会退化成每个请求新建 TCP，页面点击明显变慢 |
| `proxy_read_timeout` | 下载 `600s` / 其余 `60s` | 批量打包下载、大文件要慢；普通接口超过 60 秒说明已经不正常了 |
| `proxy_request_buffering off` | 仅下载 location | 上传默认缓冲到磁盘再转发是安全的；只有下载方向关掉缓冲才有意义（边读边发，不占内存） |

> `gzip` 开在这里是给 HTML 和内联脚本用的。`app.js` / `styles.css` 由 Node 在**启动时预压缩进内存**并带 `Content-Encoding: gzip` 返回，Nginx 看到已有编码不会再压一遍。
>
> 应用侧已经 `app.set('trust proxy', 1)`（`TRUST_PROXY=0` 可关），所以上面几个 `X-Forwarded-*` 头会被正确识别，不需要再改代码。

**没有域名只有 IP**：可以用 IP 直接访问（HTTP），把 nginx 配置里的 `server_name` 改成 `_` 并删掉 443 段；也可以用 `https://IP` + 自签证书（浏览器会警告）。生产环境建议还是配域名 + 免费证书。

## 五、上线后必做的安全设置

1. 用 `admin / admin123` 登录 → 左下角头像 → **修改密码**。
2. 删除或停用不需要的演示编剧账号（`bianju01`~`bianju06`）。
3. 确认 `data/secret.key` 权限：`chmod 600 data/secret.key`（泄露会导致会话可伪造）。
4. 确认服务只监听 `127.0.0.1`：`ss -lntp | grep 5178` 应显示 `127.0.0.1:5178`，而不是 `0.0.0.0`。
5. 应用已内置：登录失败限流（同 IP 10 分钟 8 次）、上传仅 docx/doc、越权下载 403、Cookie HttpOnly + HTTPS 下自动 Secure。

## 六、备份与升级

```bash
# 每天 3:30 自动备份 data 目录，保留 14 天
chmod +x deploy/backup.sh
sudo crontab -e
30 3 * * * /opt/script-hub/deploy/backup.sh >> /var/log/script-hub/backup.log 2>&1
```

> CentOS 默认可能没装 cron：`sudo dnf install -y cronie && sudo systemctl enable --now crond`。

升级代码：

```bash
cd /opt/script-hub
sudo -u script tar -czf /opt/script-hub-backups/before-upgrade-$(date +%F).tar.gz data
rsync -avz --exclude data --exclude node_modules ./ root@1.2.3.4:/opt/script-hub/  # 本地推送
sudo npm ci --omit=dev && sudo systemctl restart script-hub
```

## 七、常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 502 Bad Gateway | 服务没起来：`systemctl status script-hub`、`journalctl -u script-hub -n 50` |
| 502 但服务明明在跑（CentOS） | SELinux 拦截反代：`sudo setsebool -P httpd_can_network_connect 1`，再 `sudo ausearch -m avc -ts recent` 确认 |
| 上传大文件报 413 | Nginx `client_max_body_size` 调大（模板已设 **200m**：批量上传一批最多 80MB，留了余量），并确认应用层限制 60MB/文件 |
| 登录后立刻掉线 | 用了 HTTPS 但反向代理没传 `X-Forwarded-Proto`，或应用 `trust proxy` 被关闭 |
| 下载的文件名乱码 | 浏览器需支持 `filename*=UTF-8''`，现代浏览器均正常；老 IE 不支持 |
| 数据丢失 | `data/` 没做持久化或没备份，参考第六节 |
| 内存吃紧 | 单实例足够；如需重启自愈，systemd 的 `Restart=always` 已处理 |

## 八、规模建议

- **几十人、几千个剧本**：当前方案（JSON 文件）完全够用，写入是「整文件原子替换」，单次写入毫秒级。
- **上百人同时在线 / 十万级文件**：把 `db.json` 换成 SQLite 或 MySQL，文件改存对象存储（OSS/COS/S3），接口层不用改，只替换 `loadDB/saveDB` 与上传落盘逻辑。
