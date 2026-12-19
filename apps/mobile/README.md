# 星序画布移动端

Android 与纯血鸿蒙调试工程共用一份包内工作台。平板启动进入画布，手机启动进入创作。两端都可访问图片、视频和音频创作、创作历史、资产、素材及插件。创作页默认选中 Agent 模式，使用渠道中的文本模型，确认生成卡片后开始生成。画布 Agent 和外部 Agent 配置仍在电脑端开放。手机浏览器仍可进入画布。

预览版通过原生 HTTPS 拉取模型列表、生成内容、查询视频任务、刷新提示词库并下载插件和远程媒体。渠道、提示词和插件源使用最终 HTTPS 地址。支持响应状态与取消，鸿蒙 API 20 起可逐块返回普通模型响应数据，较早版本使用 SDK 的整响应接口。

新图片、视频和音频原件保存在应用私有目录，由 SQLite 维护索引。画布、创作记录和设置仍通过工作台存储适配器访问。同包名覆盖安装时保留旧 IndexedDB 素材，选作参考时临时转存到原生目录，任务结束后清理。

新增模型协议时使用 `utils.http`、`utils.request` 或 `utils.stream`。通过 `utils.appendFile` 添加 multipart 文件字段，`utils.toDataUrl` 内联素材，`utils.toPublicUrl` 取得公开 HTTPS 链接。WebView 提交请求描述和 `storageKey`，Kotlin 或 ArkTS 读取文件完成上传。已处在 WebView 的录制、粘贴文件和旧素材通过独立导入路径落盘。

从创作、资产或画布下载原件时，鸿蒙使用系统选择器保存，Android 保存到「下载／星序画布」。已写入私有目录的文件由原生直接复制。

在同一局域网内，打开桌面版或 CLI 的「局域网」，选择网卡并开启共享。手机或平板 App 在顶部打开「局域网同步」，扫描二维码或手动输入地址、一次性配对码和 SHA-256 指纹。原生网络会校验主机证书。独立 Web 版可在原工作台手动配对，浏览器需要信任该主机证书并允许访问局域网。

首次配对会合并主机和本机已有的画布、创作记录、资产和模型渠道。渠道同步包括服务地址、分组、API Key、模型及其调用方式。自定义调用脚本会同步，插件提供的调用脚本由各设备已启用的插件提供。断线后仍可在原工作台编辑并保存，重连后自动同步。不同节点与属性的修改可以同时保留，同一属性冲突时保留主机已接收的值，删除与修改冲突时保留删除。插件专属项目数据仍随本机插件保存。

Android 和鸿蒙统一使用正式包名 `app.wanxiang.canvas.workshop`。它会作为独立应用安装，可与 `best.canvas.preview` 共存。预览版的画布、素材和设置留在原应用的私有存储中，需要保留时请在卸载前从预览版导出。

从仓库根目录准备两端共用的资源。

```powershell
pnpm install --frozen-lockfile
pnpm build:mobile:web
```

改动工作台或图标后重新运行 `pnpm build:mobile:web`。这条命令会从根目录的 `assets/favicon.ico` 和 `assets/favicon.png` 同步网页图标，从 `assets/appIcon.png` 生成 Android 桌面图标、鸿蒙单层图标和鸿蒙启动图标，并从 `assets/background.png` 与 `assets/foreground.png` 同步鸿蒙 `1024×1024` 分层图标。Android 工程直接读取 `apps/web/dist-mobile`，鸿蒙网页资源同步到模块的 `resources/rawfile/workbench`。图标更新后重新构建并安装 APK 或 HAP。

## 匿名使用统计与版本更新

Android 和鸿蒙共用 Vite 的 `mobile-preview` 构建模式。在 `apps/web/.env.mobile-preview.local` 设置 `VITE_CLOUD_SERVICE_URL`，填入设备可访问且证书受信任的云服务 HTTPS 地址。可选设置 `VITE_CLOUD_RELEASE_CHANNEL`，默认 `stable`。修改后执行 `pnpm build:mobile:web`，再分别构建并安装 Android APK 和鸿蒙 HAP。

两端的「设置 → 偏好设置」都显示「匿名使用统计」。未配置云地址的安装包会显示未配置提示，开关仍可保存偏好。接入后，开启统计时 App 会上报当日活跃安装，关闭后停止上报。Android 从云服务检查 APK 更新，鸿蒙通过华为应用市场检查更新。服务配置见 [云服务说明](../cloud-server/README.md)。

## Android

用 Android Studio 打开 `apps/mobile/android`。使用 JDK 17、Android SDK 35 和仓库的 Gradle 9.3.0 Wrapper。也可以从仓库根目录执行。

```powershell
.\apps\mobile\android\gradlew.bat -p apps/mobile/android :app:assembleDebug
```

调试 APK 输出到 `apps/mobile/android/app/build/outputs/apk/debug/`。

## 纯血鸿蒙

用包含 HarmonyOS 26 SDK 的 DevEco Studio 打开 `apps/mobile/harmony`。选择 `default` 产品和 `entry` 模块，构建调试 HAP。真机安装时使用匹配 `app.wanxiang.canvas.workshop` 的调试签名配置。

生成签名后，确认工程级 `build-profile.json5` 中 `app.products` 的 `default` 产品通过 `"signingConfig": "default"` 引用同名签名方案。真机部署应使用已签名的 HAP。

DevEco Studio 从 26.0.1 起默认将新签名配置写到工程目录的 `.sign/sign-config.json5`，该目录已由 Git 忽略。较早版本会把签名配置写入工程级 `build-profile.json5`，在每台电脑上按需配置，并将含本机签名路径和密码字段的改动留在本地。需要在同一台设备上跨电脑覆盖安装并保留数据时，两台电脑应在 Git 之外使用同一套调试签名。

```powershell
hvigorw --mode module -p product=default -p module=entry@default -p buildMode=debug assembleHap
```

在鸿蒙工程目录运行上述命令。构建产物位于 `entry/build/default/outputs/default/`。

### 华为账号登录配置

鸿蒙端按华为账号开放登录 UX 规范，在原生层提供基于 `@kit.AccountKit` 官方 `LoginWithHuaweiIDButton`（`LoginType.ID`，个人开发者可用、无需手机号权限）的登录面板，并内置《华为账号用户认证协议》勾选校验与浅深色协议页查看，下方支持切换邮箱密码登录。打包前需完成以下两项配置：

1. 在华为 AppGallery Connect 控制台为应用开通「华为账号服务（Account Kit）」并配置对应调试/发布证书指纹；
2. 在 `apps/mobile/harmony/entry/src/main/module.json5` 的 `module` 字段下添加 `metadata`（将 `client_id` 替换为 AGC 控制台中的实际应用 Client ID）：

```json5
"metadata": [
  {
    "name": "client_id",
    "value": "你的_AGC_Client_ID"
  }
]
```

同时在云服务 `.env` 中填写相同的 `CLOUD_HUAWEI_CLIENT_ID` 与 `CLOUD_HUAWEI_CLIENT_SECRET`。
