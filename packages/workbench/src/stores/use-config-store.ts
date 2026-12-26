import { StorageError } from "@infinite-canvas/shared/storage-data";
import { audioVoiceLabel } from "@workbench/lib/audio-generation";
import { resolveTrialVoice, trialPoolId } from "@infinite-canvas/shared/trial";
import { useTrialStore } from "./use-trial-store";
import { appPreferencesKey, appPreferencesSchema, sameLanValue, type ImageToolbarPreferences } from "@infinite-canvas/shared/lan-sync";
import { useMemo } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { nanoid } from "nanoid";
import { toast } from "sonner";

import { createSettingsWriter } from "@workbench/utils/settings-writer";
import { channels } from "@workbench/services/channels/runtime";
import { reportStorageError } from "@workbench/services/storage/status";
import { storage } from "@workbench/services/storage/runtime";
import { hasCloudService } from "@workbench/services/cloud-service";
import { getLanSyncStatus } from "@workbench/services/storage/lan-sync";
import { defaultCallScriptId } from "@workbench/lib/model-utils";
import { defaultGenerationOptions, normalizeGenerationOptions, type GenerationOptions } from "@workbench/lib/generation-options";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { callScriptsSaved, listCallScripts } from "./use-call-script-store";
import type { ModelChannel, ModelGroup, ChannelModel } from "@infinite-canvas/shared/channels";
import type { CallScript, ModelCapability } from "@infinite-canvas/shared/models";
import type { AgentModelSettings, ModelCall, ReasoningEffort } from "@infinite-canvas/shared/model-execution";

export type AiConfig = {
    agentSettings?: AgentModelSettings;
    channelMode: "remote" | "local";
    baseUrl: string;
    apiKey: string;
    channels: ModelChannel[];
    model: string;
    imageModel: string;
    videoModel: string;
    textModel: string;
    audioModel: string;
    audioVoice: string;
    audioFormat: string;
    audioSpeed: string;
    audioInstructions: string;
    videoSize: string;
    videoSeconds: string;
    vquality: string;
    videoGenerateAudio: string;
    videoWatermark: string;
    videoMode: string;
    systemPrompt: string;
    reasoningEffort: ReasoningEffort;
    models: string[];
    quality: string;
    size: string;
    background: string;
    count: string;
    canvasImageCount: string;
    proxyEnabled: boolean;
    proxyUrl: string;
    autoFocusOnSelect: boolean;
    imageToolbar: ImageToolbarPreferences;
    hideTrialModels: boolean;
    generationOptions: GenerationOptions;
};

export const CONFIG_STORE_KEY = "infinite-canvas-v1:ai_config_store";
const GROUP_MODEL_SEPARATOR = "::";
const OPENAI_BASE_URL = "https://api.openai.com";
export const LOCAL_PROXY_PACKAGE = "@basketikun/canvas-proxy";
export const DEFAULT_LOCAL_PROXY_URL = "http://127.0.0.1:23210";

export const defaultConfig: AiConfig = {
    channelMode: "local",
    baseUrl: OPENAI_BASE_URL,
    apiKey: "",
    channels: [{ id: "default", name: "默认渠道", baseUrl: "", groups: [] }],
    model: "",
    imageModel: "",
    videoModel: "",
    textModel: "",
    audioModel: "",
    audioVoice: "",
    audioFormat: "mp3",
    audioSpeed: "1",
    audioInstructions: "",
    videoSize: "1280x720",
    videoSeconds: "6",
    vquality: "720",
    videoGenerateAudio: "true",
    videoWatermark: "false",
    videoMode: "frames",
    systemPrompt: "",
    reasoningEffort: "medium",
    models: [],
    quality: "auto",
    size: "1:1",
    background: "",
    count: "1",
    canvasImageCount: "3",
    proxyEnabled: false,
    proxyUrl: DEFAULT_LOCAL_PROXY_URL,
    autoFocusOnSelect: false,
    imageToolbar: { visibility: {}, showLabels: false },
    hideTrialModels: false,
    generationOptions: defaultGenerationOptions,
};

type ConfigStore = {
    config: AiConfig;
    isConfigOpen: boolean;
    isModelSetupPromptOpen: boolean;
    awaitingTrialLogin: boolean;
    configSelection: { tab: string; channelId?: string; groupId?: string };
    configModel: string | null;
    autoFetchGroupId: string | null;
    shouldPromptContinue: boolean;
    updateConfig: <K extends Exclude<keyof AiConfig, "channels">>(key: K, value: AiConfig[K]) => void;
    isAiConfigReady: (config: AiConfig, model: string) => boolean;
    openConfigDialog: (shouldPromptContinue?: boolean, tab?: string, model?: string) => void;
    setConfigDialogOpen: (isOpen: boolean) => void;
    setModelSetupPromptOpen: (isOpen: boolean) => void;
    openChannelsConfigFromSetup: () => void;
    clearPromptContinue: () => void;
};

export const OPEN_CLOUD_ACCOUNT_EVENT = "workbench:open-cloud-account";

/** 判断当前运行环境是否启用云服务且尚未登录账号，可用于引导领取官方体验额度。 */
export function isCloudTrialLoginAvailable() {
    const status = getLanSyncStatus();
    const cloudAvailable = storage.kind === "server" ? Boolean(status.cloudServiceUrl) : hasCloudService();
    if (!cloudAvailable) return false;
    const loggedIn = Boolean(status.cloudAccount && status.phase !== "unauthorized");
    return !loggedIn;
}

/** 判断用户是否已经手动填写过任意自定义渠道配置或添加过模型。 */
export function hasConfiguredCustomChannel(config: AiConfig) {
    return config.channels.some((channel) => (
        Boolean(channel.baseUrl.trim())
        || channel.groups.some((group) => Boolean(group.apiKey || group.hasApiKey || group.models.length > 0))
    ));
}

/** 关闭配置/引导弹窗并拉起统一的云账号登录弹窗（鸿蒙端将自动调起华为账号面板）。 */
export function requestCloudAccountLogin(promptContinue = false) {
    useConfigStore.setState((state) => ({
        isConfigOpen: false,
        isModelSetupPromptOpen: false,
        awaitingTrialLogin: promptContinue || state.shouldPromptContinue,
    }));
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(OPEN_CLOUD_ACCOUNT_EVENT));
    }
}

export function boolConfig(value: string, fallback: boolean) {
    return value ? value === "true" : fallback;
}

export function findModelGroup(channels: ModelChannel[], groupId: string) {
    for (const channel of channels) {
        const group = channel.groups.find((item) => item.id === groupId);
        if (group) return { channel, group };
    }
}

export function findGroupModel(config: AiConfig, value: string) {
    const decoded = decodeGroupModel(value);
    if (decoded) {
        const target = findModelGroup(trialPoolId(decoded.groupId) ? useTrialStore.getState().channels : config.channels, decoded.groupId);
        return target && { ...target, model: target.group.models.find((item) => item.name === decoded.model) };
    }
    const matches = config.channels.flatMap((channel) => channel.groups.flatMap((group) => group.models.filter((model) => model.name === value).map((model) => ({ channel, group, model }))));
    return matches.length === 1 ? matches[0] : undefined;
}

export function modelCapabilityOf(config: AiConfig, value: string): ModelCapability | undefined {
    return findGroupModel(config, value)?.model?.capability;
}

export function resolveModelForCapability(config: AiConfig, currentModel: string | undefined, capability: ModelCapability) {
    const defaultModel = capability === "image" || capability === "audio" ? defaultMedia(config, capability) : capability === "video" ? config.videoModel : defaultTextModel(config);
    for (const model of [currentModel, defaultModel]) {
        if (!model) continue;
        const configuredCapability = modelCapabilityOf(config, model);
        // Keep unavailable selections visible so the readiness check blocks the
        // request. Only a known capability switch may choose another model.
        if (!configuredCapability || configuredCapability === capability) return model;
    }
    return "";
}

function localModels(config: AiConfig, capability?: ModelCapability) {
    if (!capability) return config.models;
    return config.channels.flatMap((channel) => channel.groups.flatMap((group) => group.models.filter((model) => model.capability === capability).map((model) => encodeGroupModel(group.id, model.name))));
}

export function selectableModelsByCapability(config: AiConfig, capability?: ModelCapability) {
    const local = localModels(config, capability);
    if (config.hideTrialModels || capability === "video") return local;
    const official = useTrialStore.getState().channels.filter(channel => !capability || channel.groups[0]?.models[0]?.capability === capability);
    return [...local, ...modelOptionsFromChannels(official)];
}

export function isTrialModel(value: string) {
    return Boolean(trialPoolId(decodeGroupModel(value)?.groupId));
}

export function officialVoices(value: string) {
    const decoded = decodeGroupModel(value);
    if (!decoded || !trialPoolId(decoded.groupId)) return;
    const catalog = useTrialStore.getState().channels.find(channel => channel.id === decoded.groupId)?.voices;
    return catalog && Object.hasOwn(catalog, decoded.model) ? catalog[decoded.model] : undefined;
}

export function selectedAudioVoice(config: AiConfig, model = config.audioModel) {
    const catalog = officialVoices(model);
    const options = catalog?.options;
    const value = resolveTrialVoice(catalog, config.audioVoice);
    return { value, options, label: audioVoiceLabel(value, options ?? config.generationOptions.audioVoice) };
}

export function officialText(value: string) {
    const decoded = decodeGroupModel(value);
    if (!decoded || !trialPoolId(decoded.groupId)) return;
    return useTrialStore.getState().channels.find(channel => channel.id === decoded.groupId)?.textModels?.[decoded.model];
}

export function defaultTextModel(config: AiConfig, agent = false) {
    if (config.textModel) return config.textModel;
    return selectableModelsByCapability(config, "text").find(value => !agent || !isTrialModel(value) || officialText(value)?.tools) ?? "";
}

function defaultMedia(config: AiConfig, capability: "image" | "audio") {
    const selected = capability === "image" ? config.imageModel : config.audioModel;
    return selected || selectableModelsByCapability(config, capability)[0] || "";
}

export function getModelConfigIssue(config: AiConfig, value: string, scripts: CallScript[] = listCallScripts(), requestedScriptId?: string) {
    const decoded = decodeGroupModel(value);
    const name = modelOptionName(value);
    const { channel, group, model } = findGroupModel(config, value) || {};
    if (isTrialModel(value) && !model) return {
        message: "官方体验模型不可用，请检查云账号登录状态或重新选择模型。",
        channelId: channel?.id, groupId: group?.id,
    };
    if (isTrialModel(value) && requestedScriptId && requestedScriptId !== model?.scriptId) return { message: "官方模型仅支持后台指定的调用方式。", channelId: channel?.id, groupId: group?.id };
    const scriptId = requestedScriptId ?? (model && (model.scriptId ?? defaultCallScriptId(model.name, model.capability)));
    const script = scripts.find((item) => item.id === scriptId);
    let reason: string;
    if (!value) reason = selectableModelsByCapability(config).length === 0 ? "noAvailableModels" : "modelRequired";
    else if (decoded && !group) reason = "groupUnavailable";
    else if (!channel || !group || !model) reason = "modelUnavailable";
    else if (!channel.baseUrl) reason = "baseUrlRequired";
    else if (!group.apiKey && !group.hasApiKey) reason = "apiKeyRequired";
    else if (!scriptId) reason = "scriptRequired";
    else if (!script) reason = "scriptUnavailable";
    else if (script.capability !== model.capability) reason = "scriptCapabilityMismatch";
    else if (!script.source) reason = "scriptEmpty";
    else return null;
    const noModelMessage = isCloudTrialLoginAvailable()
        ? "当前还没有可用模型，可登录账号领取免费生图体验点与 token，或在下方配置自定义渠道与模型。"
        : "当前还没有可用模型，请在下方填写服务地址、API Key 并添加模型。";
    return { message: ({ "noAvailableModels": noModelMessage, "modelRequired": "尚未选择模型，请关闭设置，在生成面板选择模型后重新发送。", "groupUnavailable": `模型「${name}」原来使用的渠道已不存在，请在生成面板重新选择。`, "modelUnavailable": `当前渠道无法确定模型「${name}」，请添加该模型，或在生成面板重新选择对应渠道的模型。`, "baseUrlRequired": `渠道「${channel?.name}」未填写服务地址，请编辑该渠道并填写服务地址。`, "apiKeyRequired": `渠道「${channel?.name}」未填写密钥，请编辑该渠道并填写 API Key。`, "scriptRequired": `模型「${name}」尚未选择调用方式，请在渠道设置中选择。`, "scriptUnavailable": `模型「${name}」所选调用方式已被删除或不可用，请在渠道设置中重新选择。`, "scriptCapabilityMismatch": `模型「${name}」所选调用方式与模型用途不匹配，请在渠道设置中重新选择。`, "scriptEmpty": `模型「${name}」所选调用方式没有内容，请重新选择或补全调用脚本。` } as Record<string, string>)[reason], channelId: channel?.id, groupId: group?.id };
}

export const useConfigStore = create<ConfigStore>()(persist(
    (set, get) => ({
        config: defaultConfig,
        isConfigOpen: false,
        isModelSetupPromptOpen: false,
        awaitingTrialLogin: false,
        configSelection: { tab: "builtin:channels" },
        configModel: null,
        autoFetchGroupId: null,
        shouldPromptContinue: false,
        updateConfig: (key, value) => set((state) => ({ config: { ...state.config, [key]: value } })),
        isAiConfigReady: (config, model) => !getModelConfigIssue(config, model),
        openConfigDialog: (shouldPromptContinue = false, tab = "builtin:channels", configModel: string | null = null) => {
            // 新用户未登录且尚无任何可用模型时，先弹出轻量二选一引导，避免直接陷入专业渠道表单。
            if (shouldPromptContinue && tab === "builtin:channels" && isCloudTrialLoginAvailable() && selectableModelsByCapability(get().config).length === 0) {
                set({ isModelSetupPromptOpen: true, isConfigOpen: false, shouldPromptContinue: true, configModel });
                return;
            }
            set({ isConfigOpen: true, isModelSetupPromptOpen: false, shouldPromptContinue, configSelection: { tab }, configModel });
        },
        setConfigDialogOpen: (isConfigOpen) => set({ isConfigOpen, configModel: null }),
        setModelSetupPromptOpen: (isModelSetupPromptOpen) => set((state) => ({
            isModelSetupPromptOpen,
            ...(isModelSetupPromptOpen ? {} : { configModel: null, shouldPromptContinue: false }),
        })),
        openChannelsConfigFromSetup: () => set((state) => ({
            isModelSetupPromptOpen: false,
            isConfigOpen: true,
            configSelection: { tab: "builtin:channels" },
            configModel: state.configModel,
            shouldPromptContinue: state.shouldPromptContinue,
        })),
        clearPromptContinue: () => set({ shouldPromptContinue: false }),
    }),
    {
        name: CONFIG_STORE_KEY,
        storage: createJSONStorage(() => localStorage),
        version: 3,
        partialize: (state) => {
            const { imageToolbar: _toolbar, reasoningEffort: _effort, ...config } = state.config;
            return { config: { ...config, audioVoice: defaultConfig.audioVoice, channels: [], models: [], apiKey: "", baseUrl: "" } };
        },
        merge: (persisted, current) => ({ ...current, config: {
            ...defaultConfig,
            ...(persisted as Pick<ConfigStore, "config"> | undefined)?.config,
            reasoningEffort: defaultConfig.reasoningEffort,
            audioVoice: defaultConfig.audioVoice, channels: [], models: [],
        } }),
    },
));

/** 读取工作区偏好，只同步偏好协议中的字段。浏览器现有偏好用于首次初始化。 */
export async function loadAppPreferences() {
    const read = async () => {
        const value = await storage.state.getItem<string>(appPreferencesKey);
        return value === null ? null : appPreferencesSchema.parse(JSON.parse(value));
    };
    type Preferences = NonNullable<Awaited<ReturnType<typeof read>>>;
    const changes = (config: AiConfig, previous: AiConfig) => {
        const before = appPreferencesSchema.parse(previous);
        const current = appPreferencesSchema.parse(config);
        return Object.fromEntries(Object.entries(current).filter(([key, value]) => !sameLanValue(value, before[key as keyof Preferences])));
    };
    let applying = false;
    const apply = (value: Preferences) => {
        applying = true;
        try {
            useConfigStore.setState(({ config }) => ({ config: {
                ...config,
                ...value,
                generationOptions: normalizeGenerationOptions(value.generationOptions ?? config.generationOptions),
            } }));
        } finally { applying = false; }
    };
    const saved = await read();
    if (saved) apply(saved);
    else {
        const initial = changes(useConfigStore.getState().config, defaultConfig);
        if (Object.keys(initial).length) await storage.state.setItem(appPreferencesKey, JSON.stringify(initial));
    }

    let revision = 0;
    let queue = Promise.resolve();
    const enqueue = (run: () => Promise<void>) => { queue = queue.then(run).catch(reportStorageError); };
    storage.state.subscribe?.((key) => {
        if (key !== null && key !== appPreferencesKey) return;
        const expected = revision;
        enqueue(async () => {
            const next = await read();
            if (next && revision === expected) apply(next);
        });
    });
    useConfigStore.subscribe(({ config }, previous) => {
        if (applying || config === previous.config || config.channels !== previous.config.channels) return;
        const patch = changes(config, previous.config);
        if (!Object.keys(patch).length) return;
        const expected = ++revision;
        enqueue(async () => {
            const next = { ...await read(), ...patch };
            await storage.state.setItem(appPreferencesKey, JSON.stringify(next));
            if (revision === expected) apply(appPreferencesSchema.parse(next));
        });
    });
}

export function useEffectiveConfig(agent = false) {
    const config = useConfigStore((state) => state.config);
    const official = useTrialStore(state => state.channels);
    return useMemo(() => ({ ...config, textModel: defaultTextModel(config, agent), imageModel: defaultMedia(config, "image"), audioModel: defaultMedia(config, "audio"), channelMode: "local" as const }), [config, official, agent]);
}

/**
 * 按模型名称去重，未选择调用方式的模型按名称和用途预选脚本。
 */
export function normalizeChannelModels(models: ChannelModel[]): ChannelModel[] {
    const seen = new Set<string>();
    return models.filter((model) => {
        if (seen.has(model.name)) return false;
        seen.add(model.name);
        return true;
    }).map((model) => ({ ...model, scriptId: model.scriptId ?? defaultCallScriptId(model.name, model.capability) }));
}

export function createModelGroup({ id = nanoid(), name = "新分组", apiKey = "", hasApiKey = false, models = [] }: Partial<ModelGroup> = {}): ModelGroup {
    return { id, name, apiKey, hasApiKey, models: normalizeChannelModels(models) };
}

export function createModelChannel({ id = nanoid(), name = "新渠道", baseUrl = "", groups = [] }: Partial<ModelChannel> = {}): ModelChannel {
    return { id, name, baseUrl, groups: groups.map(createModelGroup) };
}

export function encodeGroupModel(groupId: string, model: string) {
    return `${groupId}${GROUP_MODEL_SEPARATOR}${model}`;
}

export function decodeGroupModel(value: string) {
    const index = value.indexOf(GROUP_MODEL_SEPARATOR);
    if (index < 0) return null;
    return { groupId: value.slice(0, index), model: value.slice(index + GROUP_MODEL_SEPARATOR.length) };
}

export function modelOptionName(value: string) {
    return decodeGroupModel(value)?.model || value;
}

export function modelOptionLabel(config: AiConfig, value: string) {
    const decoded = decodeGroupModel(value);
    if (!decoded) return value;
    const target = findGroupModel(config, value);
    if (!target) return decoded.model;
    return trialPoolId(decoded.groupId) ? `${decoded.model}（${target.channel.name} / ${target.group.name}）` : `${decoded.model}（${target.channel.name}）`;
}

export function modelOptionsFromChannels(channels: ModelChannel[]) {
    return channels.flatMap((channel) => channel.groups.flatMap((group) => group.models.map((model) => encodeGroupModel(group.id, model.name))));
}

export function normalizeModelOptionValue(value: string | undefined, channels: ModelChannel[]) {
    if (!value) return "";
    if (decodeGroupModel(value)) return value;
    const matches = channels.flatMap((channel) => channel.groups.filter((group) => group.models.some((model) => model.name === value)));
    return matches.length === 1 ? encodeGroupModel(matches[0].id, value) : value;
}

export function resolveModelRequestConfig(config: AiConfig, value: string, requestedScriptId?: string): ModelCall {
    const issue = getModelConfigIssue(config, value, undefined, requestedScriptId);
    if (issue) throw new Error(issue.message);
    const { channel, group, model } = findGroupModel(config, value)!;
    const scriptId = requestedScriptId ?? model!.scriptId ?? defaultCallScriptId(model!.name, model!.capability);
    const callScript = listCallScripts().find((item) => item.id === scriptId)!;
    return {
        groupId: group.id,
        ...(trialPoolId(group.id) && { trialAccount: useTrialStore.getState().account }),
        model: model!.name,
        baseUrl: channel.baseUrl,
        apiKey: group.apiKey,
        systemPrompt: config.systemPrompt,
        reasoningEffort: config.reasoningEffort,
        scriptId,
        script: callScript.source,
        agentSettings: model!.agentSettings,
    };
}

export function normalizeLocalProxyUrl(value: string) {
    const trimmed = value.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export const channelWrites = createSettingsWriter(async (value: ModelChannel[]) => {
    try {
        const saved = await channels.save(value);
        if (useConfigStore.getState().config.channels === value) {
            useConfigStore.setState((state) => ({ config: withChannels(state.config, saved) }));
        }
    } catch (error) {
        throw error instanceof StorageError ? error : new StorageError("STORAGE_UNAVAILABLE");
    }
});

export function loadChannelConfig(readOnly = false) {
    const apply = (value: ModelChannel[]) => useConfigStore.setState((state) => ({ config: withChannels(state.config, value.map(createModelChannel)) }));
    const ready = (async () => {
        const saved = await channels.load();
        // 首次启动只在界面显示默认渠道，有实际编辑后才保存并参与同步。
        apply(saved ?? (readOnly ? [] : defaultConfig.channels));
        if (!readOnly) void importChannelFromUrl();
    })();
    if (!readOnly) {
        let sequence = 0;
        channels.subscribe?.(() => {
            const update = ++sequence;
            void (async () => {
                await ready;
                await Promise.all([channelWrites.flush().catch(() => {}), callScriptsSaved.catch(() => {})]);
                if (update !== sequence) return;
                const previous = useConfigStore.getState().config.channels;
                const saved = await channels.load();
                if (update === sequence && useConfigStore.getState().config.channels === previous) apply(saved ?? defaultConfig.channels);
            })().catch(reportStorageError);
        });
    }
    return ready;
}

/** 地址栏带 baseUrl 与 apiKey 时补齐渠道，读取后立即从地址栏移除；模型由渠道设置面板自动拉取。 */
async function importChannelFromUrl() {
    const params = new URLSearchParams(location.search);
    const baseUrl = (params.get("baseUrl") ?? params.get("baseurl"))?.replace(/\/+$/, "");
    const apiKey = params.get("apiKey") ?? params.get("apikey");
    if (!baseUrl) return;
    ["baseUrl", "baseurl", "apiKey", "apikey"].forEach((key) => params.delete(key));
    history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}${location.hash}`);
    if (apiKey) toast.warning("温馨提示：您的密钥出现在了网页地址中，建议使用完后轮换密钥，避免泄漏。", { ...workbenchMessageOptions.warning, duration: 15000 });
    const current = useConfigStore.getState().config.channels;
    const existing = current.find((item) => item.baseUrl.replace(/\/+$/, "") === baseUrl);
    const existingGroup = existing?.groups[0];
    if (existing && (!apiKey || existingGroup?.apiKey === apiKey)) {
        useConfigStore.setState({ isConfigOpen: true, configSelection: { tab: "builtin:channels", channelId: existing.id, groupId: existingGroup?.id } });
        return;
    }
    let host: string[];
    try {
        host = new URL(baseUrl).hostname.split(".");
    } catch {
        toast.error("链接中的服务地址无效，需要以 http:// 或 https:// 开头。", workbenchMessageOptions.error);
        return;
    }
    if (existing && existingGroup && !existingGroup.apiKey && !existingGroup.hasApiKey) {
        const updatedGroup = { ...existingGroup, apiKey: apiKey ?? "", hasApiKey: Boolean(apiKey) };
        const next = { ...existing, groups: [updatedGroup] };
        void updateChannels(current.map((item) => item === existing ? next : item));
        useConfigStore.setState({ isConfigOpen: true, configSelection: { tab: "builtin:channels", channelId: existing.id, groupId: updatedGroup.id }, autoFetchGroupId: apiKey ? updatedGroup.id : null });
        return;
    }
    const baseName = host.at(-2) ?? host[0];
    const sameNameCount = current.filter((item) => item.name === baseName || item.name.startsWith(`${baseName} `)).length;
    const group = createModelGroup({ name: "默认分组", apiKey: apiKey ?? "", hasApiKey: Boolean(apiKey) });
    const channel = createModelChannel({ name: sameNameCount ? `${baseName} ${sameNameCount + 1}` : baseName, baseUrl, groups: [group] });
    void updateChannels([...current, channel]);
    useConfigStore.setState({ isConfigOpen: true, configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: group.id }, autoFetchGroupId: apiKey ? group.id : null });
}

export function updateChannels(value: ModelChannel[]) {
    value = value.map(createModelChannel);
    useConfigStore.setState((state) => ({ config: withChannels(state.config, value) }));
    return channelWrites.save(value);
}

function withChannels(config: AiConfig, channels: ModelChannel[]): AiConfig {
    const next: AiConfig = {
        ...config,
        channels,
        models: modelOptionsFromChannels(channels),
    };
    return {
        ...next,
        generationOptions: normalizeGenerationOptions(config.generationOptions),
        imageModel: pickDefaultModel(next, "image", config.imageModel),
        videoModel: pickDefaultModel(next, "video", config.videoModel),
        textModel: pickDefaultModel(next, "text", config.textModel),
        audioModel: pickDefaultModel(next, "audio", config.audioModel),
    };
}

function pickDefaultModel(config: AiConfig, capability: ModelCapability, current: string) {
    const options = localModels(config, capability);
    const normalized = normalizeModelOptionValue(current, config.channels);
    return current ? normalized : options[0] || "";
}

