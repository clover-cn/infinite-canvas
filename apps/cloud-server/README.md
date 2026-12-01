# 万象工坊云服务

负责 Web、Android 和鸿蒙的匿名使用统计与版本发布。Node.js 24 运行服务，PostgreSQL 保存统计与发布信息。公网通过 HTTPS 反向代理访问。

## 本地启动

在仓库根目录用 pnpm 安装依赖。为服务准备专用数据库和数据库用户，该用户需要创建本服务的统计表。复制 [环境变量模板](./.env.example) 为本目录的 `.env` 并填写配置，然后在仓库根目录运行 `pnpm start:cloud`。终端已设置的环境变量优先。

| 环境变量 | 用途 |
| --- | --- |
| `DATABASE_URL` | PostgreSQL 连接串 |
| `CLOUD_USAGE_SECRET` | 用于统计去重与来源限流的随机服务端密钥 |
| `CLOUD_ADMIN_TOKEN` | 网页后台使用的随机管理令牌，也用于认证管理接口 |
| `CLOUD_RELEASES_FILE` | 未通过后台发布的平台与渠道使用这份清单。相对路径以云服务目录为基准，空数组表示暂无发布 |
| `CLOUD_WEB_ORIGINS` | 逗号分隔的 Web 来源白名单，如 `https://app.example.com,http://localhost:3000` |
| `CLOUD_USAGE_REQUESTS_PER_MINUTE` | 统计入口单个来源每分钟的请求上限，由部署者显式填写，超额返回 429 |
| `CLOUD_TRUST_PROXY` | 可选，可信反向代理的 IP 或网段。直接连接时留空 |
| `HOST` / `PORT` | 监听地址与端口，默认 `127.0.0.1` 和 `8080` |

`GET /health` 检查数据库连通性。`POST /v1/usage` 只接收平台、版本、当日安装标识和云同步状态。统计按上海自然日划分，同一安装归入该日最后上报的平台版本和云同步状态。服务保存当日标识的 HMAC，跨天将去重记录归并为计数并删除标识。反向代理也应限制匿名入口的全局流量，并避免记录统计请求正文和管理令牌。服务内的来源限流按进程计数，多实例部署时由入口代理执行全站限流。

维护者可通过 `GET /v1/admin/usage?from=YYYY-MM-DD&through=YYYY-MM-DD` 查看聚合结果，日期两端均包含在内，省略时查询当天。请求携带 `Authorization: Bearer <管理令牌>`。令牌只用于维护端。

## 网页后台

运行 `pnpm start:cloud`，打开服务地址的 `/admin/`，输入 `.env` 中的 `CLOUD_ADMIN_TOKEN`。默认本机入口为 [云服务管理](http://localhost:8080/admin/)。访问服务根路径会进入后台。管理令牌仅保存在当前页面内存中，退出或刷新后需重新输入。

「使用统计」可选择起止日期，查看 Web、Android、鸿蒙的活跃安装数、版本与云同步状态。跨天的平台卡片显示每日活跃安装数之和，同一安装连续几天活跃会计入相应天数。

在「软件更新」填写平台、渠道、版本和更新说明后发布。发布信息保存在 PostgreSQL，所选平台与渠道的客户端下次检查更新时通过原接口读取。其他条目继续使用原清单。生产的新项目可从 `[]` 起步。示例清单的下载地址和摘要仅用于联调。

## 客户端接入

Vite Web 和移动端包内工作台读取 `VITE_CLOUD_SERVICE_URL` 和 `VITE_CLOUD_RELEASE_CHANNEL`。发行环境使用 HTTPS，渠道默认为 `stable`，也可使用 `preview`。Web 额外设置 `VITE_CLOUD_WEB_BUILD_ID`，填此次部署的唯一构建 ID。静态 Web Docker 运行时使用同名变量去掉 `VITE_` 前缀。启用后官方统计使用本服务，在「设置 → 偏好设置」可关闭「匿名使用统计」。

本机联调时，在 `apps/web/.env.development.local` 设置 `VITE_CLOUD_SERVICE_URL=http://127.0.0.1:8080`，将 `http://localhost:3000` 加入服务端的 `CLOUD_WEB_ORIGINS`，运行 `pnpm start:cloud` 和 `pnpm dev:web`，再打开 `http://localhost:3000`。点击页面右上角的齿轮进入设置。开发模式允许本机页面访问本机 HTTP 云服务，局域网地址仍要求 HTTPS。

移动安装包在 `mobile-preview` 模式下读取配置。配置真机可访问的 HTTPS 地址并重新打包，详见 [Android 和鸿蒙打包说明](../mobile/README.md#匿名使用统计与版本更新)。

客户端通过 `GET /v1/releases/<平台>/<渠道>` 检查版本。先验证发行包或网站可用，再在后台发布。检测不到服务时，已发出的客户端可以继续查看包内版本记录和使用本机功能。

- Web 先部署网站，再更新清单的 `buildId`。清单与该次部署注入的构建 ID 使用相同值。旧页面发现不同 ID 时显示刷新按钮。
- Android 正式构建使用 `CANVAS_ANDROID_KEYSTORE`、`CANVAS_ANDROID_STORE_PASSWORD`、`CANVAS_ANDROID_KEY_ALIAS`、`CANVAS_ANDROID_KEY_PASSWORD`、`CANVAS_ANDROID_VERSION_CODE` 和 `CANVAS_ANDROID_VERSION_NAME`。完成包内工作台构建后，用 Gradle 的 `:app:assembleRelease` 产出 APK。先将 APK 上传到直接返回文件的 HTTPS 地址，用 `Get-FileHash -Algorithm SHA256` 计算文件摘要，将小写摘要和递增的 `versionCode` 写入清单。系统安装前还会核对包名和当前安装签名。
- 鸿蒙先通过华为应用市场审核并上架，再更新清单里的版本说明。AppGallery Kit 负责查询。在与市场版签名一致的旧版真机上点击版本入口验证，随后用系统更新弹窗升级。 [华为应用市场更新指南](https://developer.huawei.com/consumer/cn/doc/harmonyOS-guides/store-update/)
