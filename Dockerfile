# ---------- 前端构建 ----------
# 国内网络环境通过 DaoCloud 镜像加速拉取（直连 docker.io 可用时可去掉前缀）
FROM docker.m.daocloud.io/library/node:22-bookworm-slim AS web-builder
WORKDIR /app
COPY package.json ./
COPY web/package.json web/
COPY server/package.json server/
RUN npm install --workspace web
COPY web/ web/
RUN npm run build -w web

# ---------- 后端依赖与编译（含 better-sqlite3 原生模块） ----------
FROM docker.m.daocloud.io/library/node:22-bookworm AS server-builder
WORKDIR /app
COPY package.json ./
COPY web/package.json web/
COPY server/package.json server/
RUN npm install --workspace server
COPY server/ server/
RUN npm run build -w server

# ---------- 运行时 ----------
FROM docker.m.daocloud.io/library/node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data \
    WEB_DIST=/app/web/dist
COPY --from=server-builder /app/node_modules ./node_modules
COPY --from=server-builder /app/server/dist ./server/dist
COPY --from=server-builder /app/server/package.json ./server/package.json
COPY --from=web-builder /app/web/dist ./web/dist
VOLUME /data
EXPOSE 8080
CMD ["node", "server/dist/index.js"]
