import type { CanvasNodeContext, PluginContext } from "@infinite-canvas/plugin-sdk";

export type ImageToolId = "stamp" | "signature";

export type ImageToolsSettings = {
    /** 是否在左侧主导航显示「图像工具」页面入口。 */
    showInSidebar: boolean;
};

const SETTINGS_KEY = "settings";
const defaultSettings: ImageToolsSettings = { showInSidebar: true };

export type CanvasToolSession = {
    nodeCtx: CanvasNodeContext;
    sourceBlob: Blob;
    title: string;
    initialTool: ImageToolId;
};

const settingListeners = new Set<() => void>();
const modalListeners = new Set<() => void>();

let settingsSnapshot: ImageToolsSettings = defaultSettings;
let settingsCtx: PluginContext | null = null;
let activeModal: CanvasToolSession | null = null;

function notifySettings() {
    for (const listener of settingListeners) listener();
}

function notifyModal() {
    for (const listener of modalListeners) listener();
}

export async function initImageToolsState(ctx: PluginContext) {
    settingsCtx = ctx;
    const saved = await ctx.storage.get<Partial<ImageToolsSettings>>(SETTINGS_KEY);
    settingsSnapshot = {
        showInSidebar: saved?.showInSidebar !== false,
    };
    notifySettings();
}

export function resetImageToolsState() {
    settingsCtx = null;
    settingsSnapshot = defaultSettings;
    activeModal = null;
    notifySettings();
    notifyModal();
}

export function getImageToolsSettings(): ImageToolsSettings {
    return settingsSnapshot;
}

export function subscribeImageToolsSettings(listener: () => void) {
    settingListeners.add(listener);
    return () => { settingListeners.delete(listener); };
}

export async function updateImageToolsSettings(patch: Partial<ImageToolsSettings>) {
    settingsSnapshot = { ...settingsSnapshot, ...patch };
    notifySettings();
    if (settingsCtx && !settingsCtx.signal.aborted) {
        await settingsCtx.storage.set(SETTINGS_KEY, settingsSnapshot);
    }
}

export function getCanvasToolSession(): CanvasToolSession | null {
    return activeModal;
}

export function subscribeCanvasToolSession(listener: () => void) {
    modalListeners.add(listener);
    return () => { modalListeners.delete(listener); };
}

export function openCanvasToolSession(session: CanvasToolSession) {
    activeModal = session;
    notifyModal();
}

export function closeCanvasToolSession() {
    if (!activeModal) return;
    activeModal = null;
    notifyModal();
}
