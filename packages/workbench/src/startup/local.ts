import { initializePlugins } from "../services/plugins/runtime";
import { createHttpStorage } from "../services/storage/http";
import { initializeStorage } from "../services/storage/runtime";
import { initializeChannels } from "../services/channels/runtime";
import { createHttpChannels } from "../services/channels/http";
import { initializeModels } from "../services/api/models/runtime";
import { initializeNetwork } from "../services/network/runtime";
import { createLocalNetwork } from "../services/network/local";
import { initializeWorkspaceConfig } from "../services/workspace-config/runtime";
import { createHttpWorkspaceConfig } from "../services/workspace-config/http";
import { loadWorkspaceConfig } from "../stores/use-workspace-config-store";
import { initializeStorageInspection } from "../services/storage-inspection/runtime";
import { createHttpStorageInspection } from "../services/storage-inspection/http";
import { initializeLanWorkspace } from "../services/lan-workspace";
import { getLanSyncStatus, refreshLocalLanState } from "../services/storage/lan-sync";
import { loadWorkbenchDevice } from "../services/workbench-device";
import { initializeVideoEditor } from "../services/video-editor/runtime";
import { createHttpVideoEditor } from "../services/video-editor/http";

export async function startLocal() {
    const [response] = await Promise.all([fetch("/api/storage/projects"), loadWorkbenchDevice(), refreshLocalLanState().catch(() => {})]);
    if (!response.ok) throw new Error("WORKSPACE_UNAVAILABLE");
    initializeLanWorkspace();
    const storage = createHttpStorage();
    initializeStorage(storage);
    initializeStorageInspection(createHttpStorageInspection());
    initializeWorkspaceConfig(createHttpWorkspaceConfig());
    await loadWorkspaceConfig();
    initializeNetwork(createLocalNetwork(location.origin));
    initializeVideoEditor(createHttpVideoEditor());
    initializeChannels(createHttpChannels(storage.subscribeChannels));
    const { loadAppPreferences, loadChannelConfig } = await import("../stores/use-config-store");
    await loadAppPreferences();
    await loadChannelConfig();
    const { cloudServiceUrl, cloudReleaseChannel, localPlatform } = getLanSyncStatus();
    if (cloudServiceUrl) {
        // 延迟导入云服务模块，避免在 initializeStorage 之前提前拉起依赖 storage 的 store。
        const { initializeCloudService } = await import("../services/cloud-service");
        initializeCloudService(cloudServiceUrl, cloudReleaseChannel || "stable", "", localPlatform ?? "cli");
    }
    const { createHttpModels } = await import("../services/api/models/http");
    initializeModels(createHttpModels());
    const { createHttpPlugins } = await import("../services/plugins/http");
    initializePlugins(createHttpPlugins());
}
