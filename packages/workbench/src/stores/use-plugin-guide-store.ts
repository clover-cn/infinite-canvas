import { create } from "zustand";
import {
    canvasSideTabs,
    layouts,
    menus,
    nodes,
    nodeTools,
    pages,
    panels,
    settings,
    syncTransports,
    themes,
} from "@infinite-canvas/plugin-sdk/builtin";
import type { InstalledPlugin } from "@infinite-canvas/shared/plugins";
import { pluginRegistry } from "@workbench/lib/plugins/registry";
import { useConfigStore } from "@workbench/stores/use-config-store";

const PLUGIN_GUIDE_DONE_KEY = "infinite-canvas:plugin-guide-done";

export type PluginDiscoverStep = "idle" | "discover" | "enable";
export type PluginSettingsTab = "mine" | "install";

export type PluginGuideTarget =
    | { kind: "page"; pluginId: string; pluginName: string; pageId: string; pageTitle: string; to: string }
    | { kind: "canvas"; pluginId: string; pluginName: string }
    | { kind: "appearance"; pluginId: string; pluginName: string }
    | { kind: "settings"; pluginId: string; pluginName: string; entryId: string; tabTitle: string }
    | { kind: "generic"; pluginId: string; pluginName: string };

function readGuideDone() {
    if (typeof window === "undefined") return true;
    try {
        return localStorage.getItem(PLUGIN_GUIDE_DONE_KEY) === "1";
    } catch {
        return false;
    }
}

function saveGuideDone() {
    if (typeof window === "undefined") return;
    try {
        localStorage.setItem(PLUGIN_GUIDE_DONE_KEY, "1");
    } catch {
        // 本地存储不可写时仅保留当前会话的完成状态
    }
}

/** 按新启用插件实际注册的扩展点，自动判断启用后应该引导用户去哪里打开。 */
export function resolvePluginGuideTarget(record: InstalledPlugin): PluginGuideTarget {
    const pluginId = record.package.infiniteCanvas.id;
    const pluginName = record.package.infiniteCanvas.name;

    const pageEntry = pluginRegistry
        .getSnapshot(pages)
        .find((entry) => entry.pluginId === pluginId && entry.value.navigation);
    if (pageEntry) {
        return {
            kind: "page",
            pluginId,
            pluginName,
            pageId: pageEntry.id,
            pageTitle: pageEntry.value.title,
            to: `/extensions/${encodeURIComponent(pageEntry.id)}`,
        };
    }

    const hasAppearance = pluginRegistry.getSnapshot(themes).some((entry) => entry.pluginId === pluginId)
        || pluginRegistry.getSnapshot(layouts).some((entry) => entry.pluginId === pluginId);
    if (hasAppearance) {
        return { kind: "appearance", pluginId, pluginName };
    }

    const hasCanvas = pluginRegistry.getSnapshot(nodes).some((entry) => entry.pluginId === pluginId)
        || pluginRegistry.getSnapshot(nodeTools).some((entry) => entry.pluginId === pluginId)
        || pluginRegistry.getSnapshot(menus).some((entry) => entry.pluginId === pluginId)
        || pluginRegistry.getSnapshot(panels).some((entry) => entry.pluginId === pluginId)
        || pluginRegistry.getSnapshot(canvasSideTabs).some((entry) => entry.pluginId === pluginId);
    if (hasCanvas) {
        return { kind: "canvas", pluginId, pluginName };
    }

    const settingEntry = [
        ...pluginRegistry.getSnapshot(settings),
        ...pluginRegistry.getSnapshot(syncTransports),
    ].find((entry) => entry.pluginId === pluginId);
    if (settingEntry) {
        return {
            kind: "settings",
            pluginId,
            pluginName,
            entryId: settingEntry.id,
            tabTitle: settingEntry.value.title,
        };
    }

    return { kind: "generic", pluginId, pluginName };
}

type PluginGuideStore = {
    initialized: boolean;
    /** 一次性首次发现插件引导状态。 */
    discoverStep: PluginDiscoverStep;
    /** 每次新安装插件后的通用打开定位目标，不受首次引导是否完成限制。 */
    launchTarget: PluginGuideTarget | null;
    /** 从「管理」或「+」入口打开插件页时指定的初始子页签。 */
    requestedTab: PluginSettingsTab | null;
    syncInitialPlugins: (plugins: readonly InstalledPlugin[]) => void;
    openPluginsEntry: (tab?: PluginSettingsTab) => void;
    consumeRequestedTab: () => PluginSettingsTab | null;
    enterPluginsPage: () => void;
    leavePluginsModal: () => void;
    notifyPluginInstalled: (record: InstalledPlugin, isNewInstall: boolean) => void;
    notifyPluginEnabled: (record: InstalledPlugin) => void;
    dismissDiscover: () => void;
    clearLaunchTarget: () => void;
};

export const usePluginGuideStore = create<PluginGuideStore>((set, get) => ({
    initialized: false,
    discoverStep: "idle",
    launchTarget: null,
    requestedTab: null,
    syncInitialPlugins: (plugins) => {
        if (get().initialized) return;
        if (readGuideDone()) {
            set({ initialized: true, discoverStep: "idle" });
            return;
        }
        // 已启用过任意插件的老用户静默跳过首次发现引导。
        if (plugins.some((item) => item.enabled)) {
            saveGuideDone();
            set({ initialized: true, discoverStep: "idle" });
            return;
        }
        set({ initialized: true, discoverStep: "discover" });
    },
    openPluginsEntry: (tab) => {
        set((state) => ({
            discoverStep: state.discoverStep === "discover" ? "enable" : state.discoverStep,
            requestedTab: tab ?? null,
        }));
        useConfigStore.getState().openConfigDialog(false, "builtin:plugins");
    },
    consumeRequestedTab: () => {
        const tab = get().requestedTab;
        if (tab) set({ requestedTab: null });
        return tab;
    },
    enterPluginsPage: () => {
        if (get().discoverStep === "discover") set({ discoverStep: "enable" });
    },
    leavePluginsModal: () => {
        // 用户未启动任何插件就关闭设置弹窗时，回到发现阶段，避免状态停留在弹窗内。
        if (get().discoverStep === "enable") set({ discoverStep: "discover" });
    },
    notifyPluginInstalled: (record, isNewInstall) => {
        const { discoverStep } = get();
        const inFirstRun = discoverStep === "discover" || discoverStep === "enable";
        // 仅新安装（或首次引导期间）触发打开定位引导，避免更新已有插件时反复打扰。
        if (!isNewInstall && !inFirstRun) return;
        if (inFirstRun) saveGuideDone();
        set({
            initialized: true,
            discoverStep: "idle",
            launchTarget: resolvePluginGuideTarget(record),
        });
    },
    notifyPluginEnabled: (record) => {
        const { discoverStep } = get();
        // 已有插件手动切换开关时，仅在首次引导阶段衔接打开引导，平时不反复打扰。
        if (discoverStep !== "discover" && discoverStep !== "enable") return;
        saveGuideDone();
        set({
            initialized: true,
            discoverStep: "idle",
            launchTarget: resolvePluginGuideTarget(record),
        });
    },
    dismissDiscover: () => {
        saveGuideDone();
        set({ initialized: true, discoverStep: "idle" });
    },
    clearLaunchTarget: () => {
        set({ launchTarget: null });
    },
}));
