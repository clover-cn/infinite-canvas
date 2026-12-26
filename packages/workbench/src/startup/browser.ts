import { initializePlugins } from "../services/plugins/runtime";
import { createBrowserStorage } from "../services/storage/browser";
import { prepareBrowserStorage } from "../services/storage/browser-stores";
import { initializeStorage } from "../services/storage/runtime";
import { initializeChannels } from "../services/channels/runtime";
import { createBrowserChannels } from "../services/channels/browser";
import { initializeModels } from "../services/api/models/runtime";
import { initializeNetwork } from "../services/network/runtime";
import { initializeWorkspaceConfig } from "../services/workspace-config/runtime";
import { createBrowserWorkspaceConfig } from "../services/workspace-config/browser";
import { loadWorkspaceConfig } from "../stores/use-workspace-config-store";
import { initializeStorageInspection } from "../services/storage-inspection/runtime";
import { createBrowserStorageInspection, startBrowserRetention } from "../services/storage-inspection/browser";
import { isNativeWorkbench, loadWorkbenchDevice } from "../services/workbench-device";
import { initializeVideoEditor } from "../services/video-editor/runtime";
import { resumeLanSync, withLanSync } from "../services/storage/lan-sync";

export async function startBrowser() {
    await Promise.all([prepareBrowserStorage(), loadWorkbenchDevice()]);
    const { storage, channels } = withLanSync(createBrowserStorage(), createBrowserChannels());
    initializeStorage(storage);
    initializeStorageInspection(createBrowserStorageInspection());
    initializeWorkspaceConfig(createBrowserWorkspaceConfig());
    await loadWorkspaceConfig();
    if (isNativeWorkbench()) {
        const [{ createMobileNetwork }, { createMobileVideoEditor }] = await Promise.all([
            import("../services/network/mobile"),
            import("../services/video-editor/mobile"),
        ]);
        initializeNetwork(createMobileNetwork());
        initializeVideoEditor(createMobileVideoEditor());
    } else {
        const [{ createBrowserNetwork }, { createWebVideoEditor }] = await Promise.all([
            import("../services/network/browser"),
            import("../services/video-editor/web"),
        ]);
        initializeNetwork(createBrowserNetwork());
        initializeVideoEditor(createWebVideoEditor());
    }
    await startBrowserRetention().catch((error) => console.warn("跳过本次未使用文件自动回收", error));
    // 模型脚本库在导入时读取存储，必须等存储初始化后再加载。
    const { createBrowserModels } = await import("../services/api/models/browser");
    initializeChannels(channels);
    const { loadAppPreferences, loadChannelConfig } = await import("../stores/use-config-store");
    await loadAppPreferences();
    await loadChannelConfig();
    initializeModels(createBrowserModels());
    const { createBrowserPlugins } = await import("../services/plugins/browser");
    initializePlugins(createBrowserPlugins());
    void resumeLanSync().catch((error) => console.error("[局域网同步] 读取连接失败", error));
}
