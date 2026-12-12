# 星序画布文档索引

## 项目介绍

- [快速开始](/docs/overview/quick-start)
- [Codex App 插件](/docs/overview/codex-app-plugin)
- [功能介绍](/docs/overview/features)
- [Render 部署](/docs/overview/render)
- [Docker 部署](/docs/overview/docker)
- [第三方提示词来源](/docs/overview/third-party-prompt-repositories)

## 操作手册

- [画布节点操作手册](/docs/canvas/canvas-node-manual)
- [画布快捷键](/docs/canvas/canvas-shortcuts)

## 开发与数据

- [本地开发](/docs/development/local-development)
- [Web 与本地服务架构](/docs/development/local-server-architecture)
- [云服务管理后台 UI 规范](/docs/development/cloud-admin-ui)
- [MCP 连接与画布聊天](/docs/development/canvas-mcp)
- [调用脚本开发](/docs/development/call-scripts)
- [脚本包与分享](/docs/development/call-script-packages)
- [内置调用方式](/docs/development/builtin-call-scripts)
- [插件开发](/docs/development/plugin-development)
- [画布数据结构](/docs/development/canvas-data-structure)

## 商务合作

- [开源协议](/docs/business/license)
- [商务合作](/docs/business/business)

## 支持与安全

- [漏洞提交](/docs/support/security)
- [项目支持](/docs/support/project-support)

## 项目进度

- [更新日志](/docs/progress/changelog)
- [待测试](/docs/progress/pending-test)
- [TODO](/docs/progress/todo)
- [云端与局域网同步巡检](/docs/progress/sync-review)

## 说明

- 推荐使用 CLI 本地版：作品、渠道凭据保存在启动时选定的目录，外部 Agent 通过 MCP 操作画布。
- 纯 Web 版为静态站点：作品与 API Key 保存在当前浏览器，由浏览器直接请求模型服务，不支持外部 Agent 连接。
- Web 与 CLI 默认分别使用浏览器和工作区目录保存数据。云端同步需配置云服务并连接工作区，局域网同步需配对设备。WebDAV 同步插件独立配置。
