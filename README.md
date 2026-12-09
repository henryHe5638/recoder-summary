# 录音转写总结（recoder-summary）

上传视频/音频 → ffmpeg 转 m4a → 云端 ASR 生成逐字稿 → 大模型总结。
支持播放联动逐字稿、m4a 下载、分组管理、整体打包导入导出、多用户。

## 功能

- 上传视频/音频（多文件、大文件、上传进度），自动转码为 m4a 并异步排队处理
- 转码 / 转写 / 总结分阶段进度展示
- 逐字稿带时间戳，播放时自动高亮当前句，点击句子跳转播放
- AI 总结（长文自动分段 map-reduce）
- 排序：名称 / 文件时间（取文件修改时间，非上传时间）/ 大小 / 时长，升降序
- 分组管理；m4a 下载；全部或按分组打包导出 zip（含逐字稿与总结），可再导入还原
- 用户管理（管理员创建用户、重置密码）；每用户独立配置自己的 ASR / LLM 云 API
- ASR 与 LLM 均走 **OpenAI 兼容接口**（OpenAI、Groq、硅基流动、DeepSeek、Kimi 等均可）

## Docker 部署（推荐）

```bash
docker compose up -d --build
# 打开 http://localhost:8080 ，默认账号 admin / admin123（请在 .env 或环境变量中修改）
```

数据（SQLite + 文件）持久化在 `recoder-data` 卷中。

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 8080 | 服务端口 |
| `DATA_DIR` | /data | 数据目录 |
| `JWT_SECRET` | dev-secret | 生产必改 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | admin / admin123 | 首次启动创建的管理员 |
| `JOB_CONCURRENCY` | 1 | 转码/转写并发数 |

## 本地开发

前置：Node.js ≥ 20，本机安装 ffmpeg（`brew install ffmpeg`）。

```bash
npm install
npm run dev:server   # 后端 http://localhost:8080
npm run dev:web      # 前端 http://localhost:5173（已配置 /api 代理）
```

## 使用流程

1. 登录后先到「模型设置」填入语音识别和大模型的 Base URL / API Key / 模型名
2. 主页上传音视频，等待转码 → 转写 → 总结完成（列表实时显示进度）
3. 点击完成的记录进入详情页：播放、逐字稿联动、查看总结、下载 m4a
4. 「导出打包」生成 zip，可在其他实例上「导入打包」还原

## 说明

- 浏览器只能拿到文件的「最后修改时间」（`File.lastModified`），排序所用的文件时间即此值；若缺失则尝试读取媒体元数据里的创建时间，再兜底为上传时间
- 超过 24MB 的音频会自动切片后分段转写并合并时间戳（OpenAI 兼容接口的 25MB 限制）
- 默认任务并发为 1，机器性能好可调大 `JOB_CONCURRENCY`
