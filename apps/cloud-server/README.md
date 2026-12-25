# 星序画布云服务


负责 Web、Android 和鸿蒙的匿名使用统计、版本发布与云端协同。Node.js 24 运行服务，PostgreSQL 保存统计与协同状态，加密素材默认保存在云端本地磁盘（也可选配私有 S3）。公网通过 HTTPS 反向代理访问。

## 本地启动

在仓库根目录用 pnpm 安装依赖。为服务准备专用数据库和数据库用户，该用户需要创建本服务的统计表。复制 [环境变量模板](./.env.example) 为本目录的 `.env` 并填写配置，然后在仓库根目录运行 `pnpm start:cloud`。终端已设置的环境变量优先。

| 环境变量 | 用途 |
| --- | --- |
| `DATABASE_URL` | PostgreSQL 连接串 |
| `CLOUD_USAGE_SECRET` | 用于统计去重、来源限流和派生官方渠道密钥加密用的密钥，需妥善备份，变更后需重新填写各池密钥 |
| `CLOUD_ADMIN_TOKEN` | 网页后台使用的随机管理令牌，也用于认证管理接口 |
| `CLOUD_RELEASES_FILE` | 未通过后台发布的平台与渠道使用这份清单。相对路径以云服务目录为基准，空数组表示暂无发布 |
| `CLOUD_WEB_ORIGINS` | 逗号分隔的 Web 来源白名单，如 `https://app.example.com,http://localhost:3000` |
| `CLOUD_USAGE_REQUESTS_PER_MINUTE` | 统计入口单个来源每分钟的请求上限，由部署者显式填写，超额返回 429 |
| `CLOUD_TRUST_PROXY` | 可选，可信反向代理的 IP 或网段。直接连接时留空 |
| `HOST` / `PORT` | 监听地址与端口，默认 `127.0.0.1` 和 `8180` |
| `CLOUD_PLUGINS_DIR` | 插件镜像与手动上传包的持久目录，默认 `data/plugins` |
| `CLOUD_PROMPT_MEDIA_DIR` | 草稿和已发布提示词图片的持久目录，默认 `data/prompt-library` |
| `CLOUD_PROMPT_MEDIA_MAX_BYTES` | 提示词库图片总预算，默认 1073741824 字节（1 GiB） |
| `CLOUD_FEEDBACK_MEDIA_DIR` | 客户端意见反馈附件图片的持久目录，默认 `data/feedback` |
| `CLOUD_FEEDBACK_MEDIA_MAX_BYTES` | 意见反馈图片总预算，默认 1073741824 字节（1 GiB） |
| `CLOUD_FEEDBACK_REQUESTS_PER_MINUTE` | 意见反馈公开提交入口单来源每分钟上限，默认 `5`，超额返回 429 |
| `CLOUD_SMTP_HOST` / `CLOUD_SMTP_PORT` / `CLOUD_SMTP_SECURE` / `CLOUD_SMTP_USER` / `CLOUD_SMTP_PASS` / `CLOUD_SMTP_FROM` | 邮箱验证码登录发信所用的标准 SMTP 配置，配置主机与发件人后启用邮箱登录（超时 15 秒，不自动重试） |
| `CLOUD_HUAWEI_CLIENT_ID` / `CLOUD_HUAWEI_CLIENT_SECRET` / `CLOUD_HUAWEI_REDIRECT_URI` | 鸿蒙端华为账号登录所用的 AGC OAuth 凭据，填写 ID 与密钥后启用（接口超时 15 秒，不自动重试） |

`GET /health` 检查数据库连通性。`POST /v1/usage` 只接收平台、版本、当日安装标识和云同步状态。统计按上海自然日划分，同一安装归入该日最后上报的平台版本和云同步状态。服务保存当日标识的 HMAC，跨天将去重记录归并为计数并删除标识。反向代理也应限制匿名入口的全局流量，并避免记录统计请求正文和管理令牌。服务内的来源限流按进程计数，多实例部署时由入口代理执行全站限流。

维护者可通过 `GET /v1/admin/usage?from=YYYY-MM-DD&through=YYYY-MM-DD` 查看聚合结果，日期两端均包含在内，省略时查询当天。请求携带 `Authorization: Bearer <管理令牌>`。令牌只用于维护端。

## 打包独立部署包

无需把整个 Monorepo 上传到服务器。在仓库根目录执行一键打包命令：

```bash
pnpm build:cloud
```

打包产物位于 `apps/cloud-server/dist/cloud-server-deploy.zip`（已将内部 `@infinite-canvas/shared` 打包进 `dist/index.mjs`，彻底移除 `workspace:*` 依赖，并附带兼容 Node 18.17+ 的 `.env` 启动引导 `dist/boot.mjs`）。

- 默认**不包含**本地 `.env`，避免后续更新覆盖服务器上的正式配置或意外泄露密钥；如需首次部署时顺带打入本地 `.env`，可执行 `pnpm build:cloud -- --include-env`（注意保管，勿上传到公开仓库）。

### 服务器部署步骤

1. 上传并解压 `cloud-server-deploy.zip` 到服务器目录（如 `/www/wwwroot/canvasCloudServer`）。
2. 首次部署时复制 `.env.example` 为 `.env` 并填写 `DATABASE_URL`、`CLOUD_USAGE_SECRET`、`CLOUD_ADMIN_TOKEN`、`CLOUD_USAGE_REQUESTS_PER_MINUTE`、`CLOUD_WEB_ORIGINS`、`CLOUD_PUBLIC_URL`（反向代理 HTTPS 域名，如 `https://cloud.example.com`），并将 `CLOUD_RELEASES_FILE` 设为 `releases.json`。更新版本时直接解压覆盖代码即可，保留服务器原有 `.env`。
3. 在该目录安装生产依赖：
   ```bash
   npm install --omit=dev
   ```
   （或 `pnpm install --prod`）
4. 启动服务（宝塔等面板可直接将自定义启动命令设为 `node dist/boot.mjs`，或选择 `start` 脚本）：
   ```bash
   node dist/boot.mjs
   ```
5. 配置 Nginx 反向代理到 `http://127.0.0.1:8180`（默认端口），建议按需放宽上传上限（如 `client_max_body_size 256m;`）、关闭代理缓冲（`proxy_buffering off;`）以支持大素材上传与 SSE 实时推送，并透传 `Host`、`X-Forwarded-For`、`X-Forwarded-Proto`。

### 可选：同账号设备直连

默认启用。未配置时不联系外部 STUN，只交换本地地址候选。需要跨网时，在云服务部署目录的 `.env` 设置单个自建地址，例如 `CLOUD_SYNC_STUN_URL=stun:stun.example.com:3478`，替换为实际主机和端口，开放客户端到该服务的 UDP 路径，重启云服务并让设备重连。此项不写入后台种子配置。不填凭据、路径或查询参数；无效地址按留空处理。程序不内置公共 STUN，不使用 TURN。STUN 只帮助发现映射地址，不能保证跨网成功。

反向代理须允许原有采集通道、工作区 SSE（关闭响应缓冲）和同一工作区的 `POST /v1/sync/workspaces/:workspaceId/peers`。设备发现及定向信令仅在当前进程内，按同一账号和工作区路由到同一进程；单纯按客户端 IP 粘滞不能保证两端相遇。分散在多个进程时同步仍可走云端；手机采集的房间和中转请求也必须落在同一进程。不要记录请求正文、密钥、连接描述或 ICE 地址。

- 同步只加速下载。账号、工作区权限、版本、删除、冲突、上传与去重仍在服务端，首次完整上传仍消耗带宽。Desktop 只通过同源本机工作台连接桥接密文，密钥留在本地服务；没有工作台时正常云同步。
- 手机采集仍需有效配对、同账号与接收授权，不要求开启工作区同步。已直连时照片不经云端转发；接收画布若启用云同步，仍会独立上传备份。
- WebRTC、范围读取或临时文件能力不足，或连接未就绪时，不等待直连即可走原云通道。可在临时工作区对照上传、下载和采集转发的请求数与字节数验证，不采集任何素材或信令正文。

### 查看同步日志

如果 SSE 总是在接近固定时长断开，在浏览器网络面板检查同一个 `/v1/sync/workspaces/…/events` 响应是否持续收到 `: ping`。服务端的 `heartbeatsWritten` 表示应用写出了多少次心跳。只有客户端也能持续收到心跳，才能确认反向代理已经把它们转发出去。

检查云服务域名上实际匹配 `/events` 的反向代理规则，以及代理链上的 CDN 或网关。SSE 路由使用 HTTP/1.1 回源，关闭响应缓冲、缓存和压缩，保留现有转发请求头配置。Nginx 的 `proxy_read_timeout` 计量两次读取之间的空闲时间。如果客户端收到了心跳，连接仍在约 60 秒时断开，核对网关日志与最长响应时长设置。

云服务将启动状态、同步请求和 SSE 连接事件按行输出为 JSON，由启动终端或部署面板收集标准输出和标准错误。排查同步请求时，在浏览器响应标头里查看 `X-Request-Id`，用同一 ID 在日志里定位路由、状态和耗时。遇到 `429` 时可查看限流原因和该来源每分钟请求上限。日志使用路由模板，省略请求正文、认证信息和素材签名参数。

## 网页后台

运行 `pnpm start:cloud`，打开服务地址的 `/admin/`，输入 `.env` 中的 `CLOUD_ADMIN_TOKEN`。默认本机入口为 [云服务管理](http://localhost:8180/admin/)。访问服务根路径会进入后台。管理令牌仅保存在当前页面内存中，退出或刷新后需重新输入。

### 本地无数据库预览后台 UI

修改 `admin/` 下的 HTML、CSS 或 JS 时，如果本机没有启动 PostgreSQL，可以直接运行内置的纯内存模拟预览服务：

```bash
pnpm --filter @infinite-canvas/cloud-server preview:admin
```

也可以直接运行 `node apps/cloud-server/scripts/preview-admin.mjs`。该脚本只读取 `apps/cloud-server/admin/` 与 `assets/` 的实时文件，不连接数据库、不修改真实数据，也不会被 `pnpm build:cloud` 打入正式部署包。

- 默认预览地址：`http://127.0.0.1:8181/admin/`（可通过环境变量 `HOST` / `PORT` 覆盖，例如 PowerShell 中 `$env:PORT=8182; node apps/cloud-server/scripts/preview-admin.mjs`）。
- 登录令牌：输入任意非空字符（如 `demo`）即可进入。
- 响应头与正式后台保持同一套严格 CSP，修改页面后强刷浏览器（`Ctrl+Shift+R`）即可立即验证样式与交互。

「使用统计」可选择起止日期，查看 Web、Android、鸿蒙的活跃安装数、版本与云同步状态。跨天的平台卡片显示每日活跃安装数之和，同一安装连续几天活跃会计入相应天数。

在「软件更新」填写平台、渠道、版本和更新说明后发布。发布信息保存在 PostgreSQL，所选平台与渠道的客户端下次检查更新时通过原接口读取。其他条目继续使用原清单。生产的新项目可从 `[]` 起步。示例清单的下载地址和摘要仅用于联调。

### 公告管理

填写标题和正文后点击「发布公告」。客户端工作台打开顶栏、回到前台或网络重连时读取 `GET /v1/announcement`。公告公开可读，发布、替换和撤下需要管理令牌。服务启动时在 PostgreSQL 自动创建公告表，撤下后后台仍可载入该公告重新编辑发布。

### 意见反馈

客户端通过 `POST /v1/feedback` 提交意见反馈、图片附件（最多 4 张，单张上限 5 MiB，支持 PNG/JPEG/GIF/WebP/AVIF）与设备详细信息。服务启动时在 PostgreSQL 自动创建 `cloud_feedback` 表，图片解码校验魔数后存入 `CLOUD_FEEDBACK_MEDIA_DIR`。管理员在后台「意见反馈」按状态、平台与关键词筛选，查看反馈正文、云账号、联系方式、鉴权预览附件图片与设备详情，并更新处理状态、记录管理员备注或删除记录（同步清理磁盘附件）。

### 插件管理

云服务启动时检查官方 GitHub 插件索引，之后每 60 分钟检查一次。服务把新版本安装包和图标下载到本地，安装包通过索引中的 SHA-512 校验后才发布。单次 GitHub 请求最多等待 60 秒，同步失败时保留已发布的镜像。可在「插件管理」手动同步并刷新结果。

后台支持上传 `pnpm pack` 生成的 `.tgz`，填入适用的宿主版本范围（如 `>=1.0.0 <2.0.0`）后发布到公开下载源。压缩包上限沿用 30 MiB，解压上限为 256 MiB。上传使用当前插件 API，同名同版本只能发布一次。反代需要允许管理端上传此大小的请求体。

公开索引为 `/v1/plugins/index.json`，其中的包和图标使用同一云服务域名。已配置云服务地址的 Web、移动端、CLI 和桌面工作台默认使用此索引；显式配置的自定义下载源继续生效。升级时先部署云服务并确认镜像可用，再更新客户端。保留并备份 `CLOUD_PLUGINS_DIR`，由一个云服务进程维护该目录。

在插件列表中关闭「客户端可见」开关后，该插件的所有版本都会从公开索引隐藏。后台仍显示这些版本，可重新启用。客户端已安装的副本可以继续使用。

「支持的客户端」默认全选，按插件勾选后点击该行的「保存」。手机端和平板端均包含 Android 和鸿蒙，桌面端包含 CLI 本地服务，纯 Web 按 Web 端处理。设置对该插件所有版本生效。未选中的客户端仍能看到插件，安装或更新时会提示支持范围。此设置不影响已安装副本、直接导入的插件包或其他下载源。旧客户端严格校验索引字段，启用限制前请先更新客户端。

### 提示词管理

在「来源列表」添加或编辑公开 HTTPS JSON 来源，可手动拉取并把所选候选加入草稿。后台预置七个提示词来源。添加自定义来源时，JSON 根节点必须是数组，每条至少有 `title` 和 `prompt`，可提供 `id`、`description`、`tags`、`coverUrl`、`referenceImageUrls`、`author` 和 `sourceUrl`。

在「公共库」编辑草稿、手写提示词或上传图片，确认后发布。候选只保存文本和链接，远程图片在发布时才下载。编辑已发布条目时，旧版本继续公开，直到重新发布或下架。来源和条目保存在 PostgreSQL，图片保留原始字节并按内容去重。上游请求最多 60 秒，来源 JSON 上限 16 MiB，单图上限 30 MiB；反向代理应允许管理员上传相应大小的文件。

客户端从 `/v1/prompts/index.json` 读取公共库，图片由同一云服务提供。已配置云服务的客户端默认显示公共库和自行添加的来源。升级时先部署云服务、发布首批条目，再更新客户端。将 PostgreSQL 和 `CLOUD_PROMPT_MEDIA_DIR` 一起持久化和备份，多实例使用同一个图片目录。

## 官方生图体验点与文本、音频 token

使用现有云服务和 PostgreSQL，更新服务后启动时自动建表。保留原有 `.env`。文本流解析使用 `eventsource-parser`，分词使用 `gpt-tokenizer`，更新部署包后在部署目录执行 `pnpm install --prod` 再重启，并同步更新客户端。不需要额外的转发进程。

1. 开启云端协同登录。建议先关闭公开注册，使用一次性注册码。后台「用户管理 → 官方额度管理」默认给新账号一次性赠送 50 生图体验点和 100 万 token。两项可独立开关和调整数量。老账号不补发，可在用户列表手动调整并填写原因。
2. 在「官方渠道」选择「生图 · Images」「音频 · Speech」或「文本 · Agent」新增渠道，填写包含 `/v1` 的 Base URL、密钥和模型名称，每行一个模型。启用池并选择默认模型。各类型独立设置默认模型。HTTP 会明文传输密钥和生成内容，建议使用 HTTPS 或可信内网。
3. 在「用户管理」勾选「开放官方生成」并保存，此项默认关闭。暂停会阻止新请求，已受理的请求继续结算。用户登录即可使用，无需开启工作区同步。已有同类型自配模型的用户可手动切换。

文本渠道按上游实际接口选择 Responses、Chat Completions、Messages、Gemini 或 Agnes。Gemini 使用 `/v1beta/models`，其他协议使用 `/v1`。同一渠道共用地址和密钥。每个模型填写上下文窗口、最大输入和最大输出，按需开启图片理解和工具调用。创作 Agent 和画布助手需要工具调用。反向代理应关闭流式响应缓冲。

生图只消耗体验点。文本和音频共用账号的 token 余额，不冻结。文本输入免费，每轮推理或上下文压缩按上游报告的输出 token 扣除，包含推理和工具参数。每次请求将最大输出限制在发起时的余额以内，余额为零时拒绝新请求。并发请求独立执行，结算按当时的剩余余额扣到零，平台承担的差额会记入流水。

文本请求含历史和图片编码，受云记录大小限制（默认 16 MiB）。服务用 `o200k_base` 估算输入并限制输出，正常结束优先使用上游用量，缺失项只估算文本，图片不另行估算。客户端停止后仍继续结算，上游异常或超时（10 分钟）释放并记流水，不重试。

个人点数只控制使用权限，不预占或补充上游池余量。每张成功图片扣 1 点。所有生图入口共用余额，包括插件、自动化和外部 Agent。云服务只请求选中的池，不重试、不切换。按请求张数冻结，失败部分释放。上游超时（10 分钟）或结果无法确认时释放并记录流水。客户端中途退出仍按上游成功张数结算。

官方音频转发到 `POST /v1/audio/speech`，上游需返回音频文件。仅使用 `o200k_base` 计算朗读文案 `input`，声音指令不计费，计数可能与上游账单不同。文案超过剩余 token 时拒绝，成功后扣除对应 token，失败不扣。客户端断线后仍按上游结果结算。

在「官方渠道 → 编辑 → 模型音色」选择一个音频模型，逐条新增或批量粘贴音色。每行填写显示名称和上游实际接受的 `voice`，用竖线或制表符分隔。例如兼容 Speech 的微软 TTS 可填写以下内容。

```text
晓晓 | zh-CN-XiaoxiaoNeural
云希 | zh-CN-YunxiNeural
```

点击「追加到当前模型」，调整顺序、选择默认音色并保存渠道。模型名称仍填接口要求的 `model`。首条音色自动设为默认值，可改选。配置后客户端只显示该模型的音色，服务端拒绝未列出的值。未配置时保留原有客户端选项。更新客户端后刷新官方渠道即可，无需将官方音色加入本地偏好。

音频请求体、结果分别沿用云记录和素材上限（默认 16 MiB、200 MiB），等待上游最长 10 分钟。超时或超限不重试、不计费。云服务转发朗读文案、声音指令及音频，不保存文案或音频文件。

云服务会接触提示词、参考图和结果，原样返回 Images 响应，不提供结果暂存和补下载。链接由客户端读取。反向代理应允许 `/v1/trial/` 的登录头、`X-Canvas-Request-Id`、参考图请求体和长时间等待上游响应。大图仍占用云服务带宽和内存。

## 客户端接入

Vite Web 和移动端包内工作台读取 `VITE_CLOUD_SERVICE_URL` 和 `VITE_CLOUD_RELEASE_CHANNEL`。发行环境使用 HTTPS，渠道默认为 `stable`，也可使用 `preview`。Web 额外设置 `VITE_CLOUD_WEB_BUILD_ID`，填此次部署的唯一构建 ID。静态 Web Docker 运行时使用同名变量去掉 `VITE_` 前缀。启用后官方统计使用本服务，在「设置 → 偏好设置」可关闭「匿名使用统计」。

本机联调时，在 `apps/web/.env.development.local` 设置 `VITE_CLOUD_SERVICE_URL=http://127.0.0.1:8180`，将 `http://localhost:3000` 加入服务端的 `CLOUD_WEB_ORIGINS`，运行 `pnpm start:cloud` 和 `pnpm dev:web`，再打开 `http://localhost:3000`。点击页面右上角的齿轮进入设置。开发模式允许本机页面访问本机 HTTP 云服务，局域网地址仍要求 HTTPS。

移动安装包在 `mobile-preview` 模式下读取配置。配置真机可访问的 HTTPS 地址并重新打包，详见 [Android 和鸿蒙打包说明](../mobile/README.md#匿名使用统计与版本更新)。

客户端通过 `GET /v1/releases/<平台>/<渠道>` 检查版本。先验证发行包或网站可用，再在后台发布。检测不到服务时，已发出的客户端可以继续查看包内版本记录和使用本机功能。

- Web 先部署网站，再更新清单的 `buildId`。清单与该次部署注入的构建 ID 使用相同值。旧页面发现不同 ID 时显示刷新按钮。
- Android 正式构建使用 `CANVAS_ANDROID_KEYSTORE`、`CANVAS_ANDROID_STORE_PASSWORD`、`CANVAS_ANDROID_KEY_ALIAS`、`CANVAS_ANDROID_KEY_PASSWORD`、`CANVAS_ANDROID_VERSION_CODE` 和 `CANVAS_ANDROID_VERSION_NAME`。完成包内工作台构建后，用 Gradle 的 `:app:assembleRelease` 产出 APK。先将 APK 上传到直接返回文件的 HTTPS 地址，用 `Get-FileHash -Algorithm SHA256` 计算文件摘要，将小写摘要和递增的 `versionCode` 写入清单。系统安装前还会核对包名和当前安装签名。
- 鸿蒙先通过华为应用市场审核并上架，再更新清单里的版本说明。AppGallery Kit 负责查询。在与市场版签名一致的旧版真机上点击版本入口验证，随后用系统更新弹窗升级。 [华为应用市场更新指南](https://developer.huawei.com/consumer/cn/doc/harmonyOS-guides/store-update/)

## 二期云端协同

工作台和管理后台的容量标签使用 MB 和 GB。配额按 1024 进位，分别对应 1,048,576 和 1,073,741,824 字节。

工作台顶部可分别打开「局域网同步」和「云端同步」。云端协同在 Web、Desktop（含 CLI）与 Android 端采用邮箱 + 密码登录、邮箱 6 位验证码注册及邮箱验证码重置密码，在鸿蒙端同时支持原生华为账号登录（官方 `LoginWithHuaweiIDButton` / `LoginType.ID`）与邮箱密码登录，未登录设备无法开启云同步。账号密码使用 Node 原生 `scrypt` 加盐存储，加密账号主密钥由 `CLOUD_USAGE_SECRET` 派生密钥托管保存，重置密码后原有云端加密数据可继续直接解密；华为账号登录后可在账号弹窗内验证绑定邮箱并设置密码，绑定后即可在其余各端通过该邮箱与密码登录同一账号并接续同步。邮箱验证码仅在注册、重置密码与绑定邮箱时发送，有效期 5 分钟、同邮箱 60 秒冷却、每小时最多发送 5 次、同来源 IP 每分钟最多 10 次、单次验证码最多输错 5 次即作废；访问令牌有效期 15 分钟、会话最长可续期 30 天，同一账号与来源组合 5 分钟内失败 5 次时暂缓 5 分钟。

需要与同事协作时，可创建独立的协作工作区，将要共享的画布复制为独立副本加入协作区，再生成 24 小时有效、仅可兑换一次的协同码。同事登录自己的账号后兑换加入，协作区仅同步共享画布及其引用素材，个人原画布、素材库、创作记录、模型渠道、API Key 和自定义脚本留在个人空间。所有者可提前取消协同码或撤销成员；撤销成员后服务端立即断开其连接并拒绝新读写与素材请求，同时为后续写入轮换工作区密钥，成员已下载到本机的副本仍保留。

云端协同默认使用云服务的本地磁盘存储（目录为 `CLOUD_SYNC_STORAGE_DIR`，默认 `data/sync`），不强行依赖私有 S3；反向代理部署时可设置 `CLOUD_PUBLIC_URL` 指定对外访问地址。后台默认关闭账号注册（`CLOUD_SYNC_REGISTRATION_ENABLED=false`），管理员可在「用户管理」随时开关公开注册，也可按邮箱或账号搜索、单独调整单个用户的云空间上限（或恢复全局默认）、强制下线、禁用/启用账号、清理云副本、删除账号，以及在关闭公开注册时生成 24 小时有效的一次性注册码（`reg1.…`）定向发放给新用户。首次初始化默认配置为每工作区 1 GiB、全站 20 GiB、单素材明文 200 MiB、单条加密记录 16 MiB、单协作工作区 10 人、单账号 10 个协作工作区、限时链接 15 分钟（900 秒）、每分钟限流 120 次与 300 秒巡检间隔，均可在后台实时热更新。

- 素材采用 Tink AES-GCM-HKDF Streaming 格式，特定参数为 32 字节派生密钥、SHA-256、1 MiB 密文块。本地存储模式下由云服务签发 HMAC 限时上传/下载链接；如显式配置 `CLOUD_SYNC_S3_*` 则切换为私有 S3 条件写入与预签名链接。
- 客户端优先通过 `GET /v1/sync/workspaces/:workspaceId/events` 建立 SSE 长连接即时接收远端记录、素材、成员、密钥轮换与开关事件；服务端每 25 秒发送心跳保活，长连接不可用或断线时自动降级为 30 秒轮询兜底。
- 账号工作区在配额内长期保留，取消 72 小时闲置自动清理规则，由所有者主动清理云副本或解散协作工作区。空间或单素材超额，或后台关闭云端协同时，客户端保留本机修改并提示清理空间或等待服务恢复。
- Android 自更新由原生核对 APK SHA-256、签名、包名和版本代码后才调起安装。鸿蒙继续走华为应用市场。

[Tink 流式加密格式](https://developers.google.com/tink/streaming-aead/aes_gcm_hkdf_streaming) · [Amazon S3 条件写入](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
