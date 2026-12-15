import { useSyncExternalStore } from "react";
import type { PluginSettings } from "@infinite-canvas/plugin-sdk";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import {
    getImageToolsSettings,
    subscribeImageToolsSettings,
    updateImageToolsSettings,
} from "../lib/state";

function ImageToolsSettingsView() {
    const settings = useSyncExternalStore(subscribeImageToolsSettings, getImageToolsSettings);

    return (
        <div className="space-y-4 text-sm">
            <div className="rounded-xl border border-border/80 bg-card/50 p-4">
                <label className="flex cursor-pointer items-center justify-between gap-4">
                    <div className="space-y-1">
                        <p className="font-medium text-foreground">在侧栏显示「图像工具」</p>
                        <p className="text-xs text-muted-foreground">
                            开启后将在左侧主导航显示独立「图像工具」页面；关闭后仍可在画布图片节点工具条中使用快捷入口。
                        </p>
                    </div>
                    <Switch
                        checked={settings.showInSidebar}
                        onCheckedChange={(showInSidebar) => void updateImageToolsSettings({ showInSidebar })}
                    />
                </label>
            </div>
        </div>
    );
}

export const imageToolsSettings: PluginSettings = {
    id: "image-tools:settings",
    title: "图像工具",
    Content: () => <ImageToolsSettingsView />,
};
