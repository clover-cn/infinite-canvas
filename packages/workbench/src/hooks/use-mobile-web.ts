import { useSyncExternalStore } from "react";
import { network } from "@workbench/services/network/runtime";
import { getLanSyncStatus, subscribeLanSyncStatus } from "@workbench/services/storage/lan-sync";
import { storage } from "@workbench/services/storage/runtime";
import { isNativeWorkbench } from "@workbench/services/workbench-device";

const mobileInput = "(pointer: coarse) and (hover: none)";

function subscribe(onChange: () => void) {
    if (isNativeWorkbench() || network.kind !== "browser") return () => {};
    const query = window.matchMedia(mobileInput);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
}

function isMobileWeb() {
    if (isNativeWorkbench()) return true;
    if (network.kind !== "browser") return false;
    return /Android|iPhone|iPad|iPod|HarmonyOS|OpenHarmony/i.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) || window.matchMedia(mobileInput).matches;
}

export function useMobileWeb() {
    return useSyncExternalStore(subscribe, isMobileWeb, () => false);
}

/** 创作 Agent 在原生 App 单独开放，画布 Agent 继续按设备限制。 */
export function useCreateAgentEnabled() {
    const mobile = useMobileWeb();
    return !mobile || isNativeWorkbench();
}

/** 当前是否运行在 Electron 桌面端宿主下。 */
export function useDesktopHost() {
    const lanStatus = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus, getLanSyncStatus);
    return storage.kind === "server" && lanStatus.localPlatform === "desktop";
}
