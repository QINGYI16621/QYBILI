# QYBILI · B站视频解析助手

> 基于 Vue 3 + TypeScript + Express 的全栈视频解析下载工具

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

🔗 **原项目**：[YiQing-House/bilibili-parser](https://github.com/YiQing-House/bilibili-parser)

---

## ✨ 功能一览

| 功能 | 说明 |
|------|------|
| 🎯 多链接解析 | 单个 / 批量 / 收藏夹 / UP主投稿 |
| 🎬 多画质支持 | 4K / 1080P60 / 1080P / 720P / 480P / 360P |
| 📥 多格式下载 | 完整视频 / 仅音频 / 封面提取 |
| 🔐 扫码登录 | B站扫码登录，自动检测大会员画质 |
| 🎵 音乐播放器 | 集成网易云音乐 APlayer |
| 🤖 AI 看板娘 | Live2D + 智谱 AI 聊天（可切换角色） |
| ⚡ 下载管理 | 实时进度追踪、取消、批量管理 |
| 📱 响应式布局 | PC / 平板 / 手机三档自适应 |
| 🎨 毛玻璃 UI | Glassmorphism 设计 + 暗色主题 |

## 游客画质

无需扫码即可选择 **1080P**。普通公开视频由 B 站按分集返回可用画质，游客请求不使用服务器上的账号。封面标记显示探测到的最高档，实际下载优先使用所选档位，缺档时优先选较低档。只返回预览或时长不足时会重试普通播放请求，不对低清视频进行放大。

例如将 `BV1Wv4y1P7xi` 粘贴到输入框，选择「1080P」和「完整」后解析下载。此前选过 360P 的浏览器需要把选项改回 1080P。1080P 高帧率、1080P+、4K 等仍取决于片源和账号权益。

## 本地下载

- **网站模式**（`npm start` 或 `node server/index.js`）通过 `POST /api/bilibili/local-download` 返回临时 MP4 地址、精确大小和文件名。用户浏览器直接向 B 站 CDN 请求视频，检查音视频轨后边接收边保存，并校验长度。服务器不下载、合并、缓存或中转视频文件，旧的媒体代理和转码接口返回 403。页面、封面、字幕、元数据、会话与统计仍使用服务器资源。
- 完整 MP4 直连主要支持普通投稿，最高 1080P。片源缺档时，可在下载管理中选择实际可用的较低画质。直连地址会过期，CDN 可能受网络、地区或跨域限制。HTTPS、localhost 和 127.0.0.1 上的新版 Edge / Chrome 优先在浏览器下载记录中展示进度（Ctrl + J）。下载组件只接管专用的保存路径，不缓存媒体。批量操作可能需要允许多个文件下载。浏览器不支持或禁用 Service Worker 时，改用网页进度，下载完成后可在 5 分钟内再次保存。重新获取会重新请求临时地址。
- **Windows 本机版**（`Start-QYBILI.cmd`）优先使用浏览器直连。选择 4K、高帧率、音频提取或没有对应完整 MP4 的片源时，由使用者自己电脑上的 FFmpeg 处理，临时文件最多可供重新保存 30 分钟。启动器仅在回环地址提供此功能。公网请使用网站模式，设置 `CORS_ORIGIN` 为实际前端来源（含协议和非默认端口）。
- 复制直链只会复制有时效的完整 MP4 来源地址。请勿公开分享登录后取得的地址。

## 输入示例

| 输入 | 用途 |
|---|---|
| `BV17x411w7KC` 或 `av170001` | 查看视频和分集列表 |
| `av170001?p=2` | 直接选择第 2 集 |
| 一行一个链接或编号 | 每次最多 50 条。失败的链接会单独显示，每页最多下载 20 个视频 |
| `ml` 加收藏夹编号 | 登录后读取收藏夹内容 |
| `UID:` 加用户编号 | 查看最近 200 条投稿，受上游接口限制 |

电脑宽屏下按 Enter 解析，按 Shift + Enter 换行，粘贴自动解析。批量保存时浏览器可能提示是否允许多个文件下载。

### 手机和平板

- 屏幕宽度小于 1024 个 CSS 像素时自动使用触控布局。打开部署好的网页，电脑端的 127.0.0.1 地址仅供电脑本机使用。
- 每行输入一个链接或编号。可以连续点「粘贴」追加链接，键盘回车换行，选好画质与下载内容后点「开始解析」。浏览器未授权读取剪贴板时，可在输入框长按粘贴。
- 在结果中点「下载视频」或「分集」。点「更多」可以复制直链、下载封面、弹幕或字幕，具体选项取决于视频。
- 直连进度优先在浏览器的下载记录中查看。网页兼容下载、重试和重新保存可从顶栏的下载图标进入。下载时保持页面打开。网站模式下的画质与格式限制仍然适用。

## 🏗️ 技术栈

| 层级 | 技术 |
|------|------|
| **前端** | Vue 3 + TypeScript + Vite + Pinia + SCSS |
| **后端** | Node.js + Express + yt-dlp + FFmpeg |
| **AI** | 智谱 GLM-4.5 (SSE 流式) |
| **看板娘** | Live2D Widget |
| **音乐** | APlayer + MetingJS |

## 🚀 快速开始

使用 Node.js 22.13 或更新版本，推荐 24。安装 FFmpeg 并将它加入 PATH，常规 B 站解析和下载无需 yt-dlp。可选的 yt-dlp 为公开投稿列表提供备用读取方式。

```bash
git clone --branch fix/restore-parser-20261218 https://github.com/QINGYI16621/QYBILI.git
cd QYBILI
npm ci
npm run build:check
npm test
npm start
```

浏览器打开 [http://127.0.0.1:7621/](http://127.0.0.1:7621/)。也可以在 Windows 构建后双击 `Start-QYBILI.cmd`。本机启动器只监听回环地址，B 站请求在该进程内直连。使用自定义代理或监听配置时请用 `npm start`。

开发时分别运行 `npm run server` 和 `npm run dev`，前端使用 7622 端口。测试使用本地模拟响应和合成媒体，不需要账号。未安装 FFmpeg 时媒体集成测试会标记为跳过。

## 扫码登录

在同一浏览器中打开本机页面，点击「登录」，用哔哩哔哩 App 扫码并确认。页面会核对会话并自动显示账号。已确认的二维码只能使用一次，旧版登录失败后需要重新获取二维码。如果浏览器拦截 Cookie，请允许此站点保存 Cookie。请始终使用同一个主机名，`localhost` 与 `127.0.0.1` 的会话相互独立。

登录凭据仅由后端保存，浏览器只收到本地会话标识。会话最长保留 7 天，B 站可提前使其失效。点击「退出」清除当前会话。

## 📦 宝塔面板部署

原有[部署说明](deploy/BT_DEPLOY.md)面向旧版。使用单层反向代理时，先设置实际的 HTTPS 来源和可信代理选项，再检查健康接口 `/api/health`。登录会话保存在 `server/sessions.json`，请勿共享运行中的目录、日志或 `.env`。

## ⚙️ 环境变量

| 变量 | 必填 | 说明 |
|------|------|------|
| `PORT` | 否 | 服务端口，默认 7621 |
| `HOST` | 否 | 默认 127.0.0.1 |
| `TRUST_PROXY` | 否 | 直接提供服务时为 0，仅在可信单层代理后设为 1 |
| `ADMIN_PWD` | 否 | 设置后才能管理通告和统计 |
| `CORS_ORIGIN` | 否 | 前端域名（如 `https://dl.example.com`） |
| `VITE_LOGIN_ANALYSIS` | 否 | 默认关闭。构建前设为 1 后，登录或恢复会话时会读取账号资料、观看历史和收藏摘要供已配置的 AI 服务分析 |
| `GLM_API_KEY` | 否 | 智谱 AI Key（看板娘聊天用） |
| `GLM_MODEL` | 否 | AI 模型，默认 `glm-4.5-air` |
| `NETEASE_API` | 否 | 自己信任的歌单服务地址，留空时不请求歌单 |
| `NETEASE_COOKIE` | 否 | 仅在配置的歌单服务中使用 |

## 📁 项目结构

```
├── src/                    # 前端源码 (Vue 3)
│   ├── components/         # 组件
│   ├── composables/        # 组合式函数
│   ├── modules/            # 功能模块（看板娘/聊天）
│   ├── services/           # API 层
│   ├── stores/             # Pinia 状态管理
│   ├── styles/             # SCSS 样式体系
│   └── views/              # 页面
├── server/                 # 后端 (Express)
│   ├── routes/             # 路由模块
│   ├── services/bilibili/  # B站解析核心
│   ├── helpers/            # 辅助工具
│   └── shared/             # 下载进度追踪
├── tests/                  # 前端状态、接口和媒体测试
├── deploy/                 # 部署配置
│   ├── BT_DEPLOY.md        # 宝塔部署指南
│   ├── nginx.conf          # Nginx 配置模板
│   ├── setup.sh            # 一键部署脚本
│   └── update.sh           # 更新脚本
└── public/                 # 静态资源
```

## 📄 License

[MIT](LICENSE) © [YiQing-House](https://github.com/YiQing-House)

## 🔗 相关链接

- 🏠 **原项目**：[YiQing-House/bilibili-parser](https://github.com/YiQing-House/bilibili-parser)
- 🐛 **Issues**：[提交反馈](https://github.com/QINGYI16621/QYBILI/issues)
