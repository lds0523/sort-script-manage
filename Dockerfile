# 剧本内容中台 —— Docker 镜像
# 构建：docker build -t script-hub .
# 运行：docker run -d --name script-hub -p 127.0.0.1:5178:5178 -v script-hub-data:/app/data --restart unless-stopped script-hub

FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production \
    PORT=5178 \
    HOST=0.0.0.0

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY server.js ./
COPY public ./public
COPY tools ./tools

RUN mkdir -p /app/data/uploads && chown -R node:node /app
USER node

EXPOSE 5178
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5178)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
