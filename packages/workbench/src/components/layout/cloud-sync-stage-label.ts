import type { CloudSyncStage } from "@infinite-canvas/shared/cloud-sync";

const syncStageLabels = {
    "reading-records": "正在读取工作区记录…",
    "applying-records": "正在同步记录和素材到此设备…",
    scripts: "正在同步自定义调用脚本…",
    channels: "正在同步模型渠道…",
    appPreferences: "正在同步工作台偏好…",
    library: "正在同步素材库…",
    styles: "正在同步风格库…",
    imageStyles: "正在同步图片风格与色卡…",
    projects: "正在同步画布及其素材…",
    chats: "正在同步聊天记录及其素材…",
    agentRecords: "正在同步创作对话及其素材…",
    imageRecords: "正在同步图片创作记录及其素材…",
    videoRecords: "正在同步视频创作记录及其素材…",
    audioRecords: "正在同步音频创作记录及其素材…",
} satisfies Record<CloudSyncStage, string>;

export function cloudSyncStageLabel(stage?: CloudSyncStage) {
    return stage ? syncStageLabels[stage] : "正在同步到此设备…";
}
