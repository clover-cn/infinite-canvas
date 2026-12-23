import { History, Plus } from "lucide-react";
import { motion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { aiMediaMetadata } from "@workbench/services/ai-media-provenance";
import { saveMediaDownload, generatedExportMessage } from "@workbench/services/save-download";
import mime from "mime";
import { toast } from "sonner";
import { useLocation, useSearchParams } from "react-router-dom";

import type { CanvasAssetInput } from "@infinite-canvas/plugin-sdk";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import type { StoredOutputAudio, StoredOutputImage, StoredOutputVideo } from "@infinite-canvas/shared/sync-records";
import { GenerationWorkspaceSheet } from "@workbench/components/generation-history";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { ImagePreviewGroup } from "@workbench/components/ui/image-preview-group";
import { PromptSelectDialog } from "@workbench/components/prompts/prompt-select-dialog";
import { AssetPickerModal } from "@workbench/components/canvas/asset-picker-modal";
import { useGroupedImagePreview } from "@workbench/hooks/use-grouped-image-preview";
import { useReferenceImages } from "@workbench/hooks/use-reference-images";
import { useReferencePaste } from "@workbench/hooks/use-reference-paste";
import { useCreateGeneration } from "./use-create-generation";
import { generationFailureNote } from "./create-agent-tools";
import { isRuntimeOptionKey, type RuntimeOptions } from "./create-runtime-config";
import { GenerationRecordDeletion, readGenerationRecords, submittingRecords } from "@workbench/services/generation-records";
import { storage } from "@workbench/services/storage/runtime";
import { readImageBlob } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";
import { saveGeneratedAsset } from "@workbench/stores/use-asset-store";
import { clearWorkOutcome, enterWorkTarget, removeWork } from "@workbench/stores/use-work-status-store";
import { findGroupModel, officialVoices, useConfigStore, useEffectiveConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { nanoid } from "nanoid";
import { takeCreateDraft, type PendingCreateRecreate } from "@workbench/services/create/draft";
import type { ReferenceImage } from "@workbench/types/image";
import { greeting } from "@workbench/lib/greeting";
import { createSessionId, createSessions, mergeSessions, sessionIdOf, sessionLogs, type AudioLog, type CreateKind, type CreateLog, type CreateMode, type ImageLog, type VideoLog } from "@workbench/services/create/logs";
import { agentSession, type CreateAgentItem } from "@workbench/services/create/agent-logs";
import { collectAgentImages, describeAgentImages } from "./create-agent-images";
import { useCreateAgent } from "./use-create-agent";
import { CreateAgentConversation } from "./components/create-agent-conversation";
import { CreateComposer } from "./components/create-composer";
import { CreateEntry, type CreateEntryActions } from "./components/create-entry";
import { CreateHistory } from "./components/create-history";
import { CreatePromptMarquee } from "./components/create-prompt-marquee";
import { useCreateAgentEnabled, useMobileWeb } from "@workbench/hooks/use-mobile-web";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { isNativeWorkbench, requiresGeneratedExport } from "@workbench/services/workbench-device";
import { getLanWorkspace, subscribeLanWorkspace } from "@workbench/services/lan-workspace";

const COMPACT_CREATE_QUERY = "(max-width: 63.99rem)";
// 空白欢迎页与会话流切换使用弹簧淡入，避免整屏内容单帧跳变。
const CREATE_VIEW_TRANSITION = { type: "spring", stiffness: 260, damping: 28, mass: 0.8 } as const;

function useNarrowCreateViewport() {
    const [narrow, setNarrow] = useState(() => (
        typeof window !== "undefined" && typeof window.matchMedia === "function"
            ? window.matchMedia(COMPACT_CREATE_QUERY).matches
            : false
    ));

    useEffect(() => {
        if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
        const media = window.matchMedia(COMPACT_CREATE_QUERY);
        const sync = () => setNarrow(media.matches);
        sync();
        media.addEventListener("change", sync);
        return () => media.removeEventListener("change", sync);
    }, []);

    return narrow;
}

export default function CreatePage() {
    const canUseAgent = useCreateAgentEnabled();
    const mobileWeb = useMobileWeb();
    const narrowViewport = useNarrowCreateViewport();
    // 手机、平板原生端及窄窗口均启用低高度输入卡片与空白页贴底布局。
    const compactCreate = mobileWeb || narrowViewport;
    const nativeWorkbench = isNativeWorkbench();
    const defaultType: CreateMode = canUseAgent ? "agent" : "image";
    const effectiveConfig = useEffectiveConfig(true);
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const [logs, setLogs] = useState<CreateLog[]>([]);
    const [activeSessionId, setActiveSessionId] = useState<string>(() => createSessionId());
    const [pickedType, setType] = useState<CreateMode>(defaultType);
    const type = !canUseAgent && pickedType === "agent" ? "image" : pickedType;
    const [prompt, setPrompt] = useState("");
    const [recreateBanner, setRecreateBanner] = useState<PendingCreateRecreate | null>(null);
    const draftTypeApplied = useRef(false);
    const [loaded, setLoaded] = useState(false);
    const location = useLocation();
    const [searchParams, setSearchParams] = useSearchParams();
    const sessionParam = searchParams.get("session");
    const promptParam = searchParams.get("prompt");
    const runParam = searchParams.get("run");
    const blockedAgentLink = !canUseAgent && searchParams.get("type") === "agent";
    const appliedPrompt = useRef<string | null>(null);
    const [referenceFilesReady, setReferenceFilesReady] = useState(true);
    const [promptDialogOpen, setPromptDialogOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [historyOpen, setHistoryOpen] = useState(false);
    const feed = useRef<HTMLDivElement>(null);
    const touched = useRef(false);
    const pageSignal = useRef(new AbortController());
    const pageAbort = () => pageSignal.current.signal;
    const { references, setReferences, acceptReferences, addReferenceFiles, pasteReferenceImages, readReference } = useReferenceImages();
    const { preview, open: openPreview } = useGroupedImagePreview();
    useReferencePaste((files) => void addReferenceFiles(files, pageAbort()), () => void pasteReferenceImages(pageAbort()));

    const upsert = useCallback((log: CreateLog) => setLogs((items) => [log, ...items.filter((item) => item.id !== log.id)]), []);
    const update = useCallback((id: string, updater: (log: CreateLog) => CreateLog) => setLogs((items) => items.map((item) => item.id === id ? updater(item) : item)), []);
    const remove = useCallback((ids: string[]) => setLogs((items) => items.filter((item) => !ids.includes(item.id))), []);
    const [runtimeOptions, setRuntimeOptions] = useState<RuntimeOptions>({});
    const [modelVoices, setModelVoices] = useState<Record<string, string>>({});
    const audioModel = effectiveConfig.audioModel;
    const generationConfig = useMemo(() => ({
        ...effectiveConfig, ...runtimeOptions,
        ...(officialVoices(audioModel) ? { audioVoice: modelVoices[audioModel] ?? "" } : {}),
    }), [effectiveConfig, runtimeOptions, audioModel, modelVoices]);
    const updateCreateConfig = useCallback(<K extends Exclude<keyof AiConfig, "channels">>(key: K, value: AiConfig[K]) => {
        if (key === "audioVoice" && officialVoices(audioModel)) setModelVoices(current => ({ ...current, [audioModel]: String(value) }));
        else if (isRuntimeOptionKey(key)) setRuntimeOptions((current) => ({ ...current, [key]: value }));
        else updateConfig(key, value);
    }, [audioModel, updateConfig]);
    const generation = useCreateGeneration({ upsert, update, remove }, pageSignal, generationConfig);
    const agent = useCreateAgent({ config: generationConfig, openConfigDialog });
    const agentThread = canUseAgent ? agent.threads.find((thread) => thread.id === activeSessionId) : undefined;
    const sessions = useMemo(() => {
        const merged = mergeSessions(createSessions(logs), agent.threads.map(agentSession));
        return canUseAgent ? merged : merged.filter((session) => !session.agent);
    }, [logs, agent.threads, canUseAgent]);
    const entries = useMemo(() => sessionLogs(logs, activeSessionId), [logs, activeSessionId]);
    const agentRunning = agent.runningSession === activeSessionId;
    const workspaceRuns = useSyncExternalStore(subscribeLanWorkspace, () => getLanWorkspace().runs);
    const remoteTurn = !agentRunning && workspaceRuns.some((run) => run.conversationId === activeSessionId);
    const activeMediaRun = !generation.runningSessions[activeSessionId] && workspaceRuns.some(({ target, sessionId }) =>
        sessionId === activeSessionId || target && "recordId" in target && entries.some((entry) => entry.id === target.recordId));
    const contextWindow = findGroupModel(effectiveConfig, effectiveConfig.textModel)?.model?.agentSettings?.contextWindow;
    const running = Boolean(generation.runningSessions[activeSessionId]) || Boolean(agent.runningSession) || remoteTurn;

    const applySessionMode = useCallback((id: string) => {
        if (agent.threads.some((thread) => thread.id === id)) setType("agent");
        else {
            const target = sessionLogs(logs, id)[0];
            if (target) setType(target.kind);
        }
    }, [agent.threads, logs]);

    useEffect(() => enterWorkTarget("session", activeSessionId), [activeSessionId]);

    useLayoutEffect(() => {
        const controller = new AbortController();
        pageSignal.current = controller;
        return () => controller.abort();
    }, []);

    useEffect(() => {
        const pending = takeCreateDraft();
        if (!pending) return;
        if (pending.type) {
            draftTypeApplied.current = true;
            setType(pending.type);
        }
        if (pending.prompt) setPrompt(pending.prompt);
        if (pending.runtimeOptions) setRuntimeOptions((current) => ({ ...current, ...pending.runtimeOptions }));
        if (pending.recreate) setRecreateBanner(pending.recreate);
        if (!pending.files.length) return;
        setReferenceFilesReady(false);
        void addReferenceFiles(pending.files, pageAbort()).finally(() => {
            if (!pageAbort().aborted) setReferenceFilesReady(true);
        });
        // 首页或提示词库带入的草稿只消费一次；已在创作页时通过导航切换也能立即生效。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [location.key]);

    useEffect(() => {
        if (!loaded) return;
        for (const log of logs) generation.resume(log);
    }, [loaded]);

    useEffect(() => {
        feed.current?.scrollTo({ top: feed.current.scrollHeight, behavior: "smooth" });
    }, [entries.length, agentThread?.updatedAt]);

    useEffect(() => {
        const controller = new AbortController();
        let epoch = 0;
        const refresh = () => {
            const read = ++epoch;
            void Promise.all([
                readGenerationRecords<ImageLog>("image", controller.signal),
                readGenerationRecords<VideoLog>("video", controller.signal),
                readGenerationRecords<AudioLog>("audio", controller.signal),
            ]).then(([images, videos, audios]) => {
                if (controller.signal.aborted || read !== epoch) return;
                const records: CreateLog[] = [
                    ...images.map((log) => ({ ...log, kind: "image" as const })),
                    ...videos.map((log) => ({ ...log, kind: "video" as const })),
                    ...audios.map((log) => ({ ...log, kind: "audio" as const })),
                ];
                setLogs((current) => {
                    const next = new Map(records.map((log) => [log.id, log]));
                    for (const log of current) if (submittingRecords.has(log.id)) next.set(log.id, log);
                    return [...next.values()];
                });
                setLoaded(true);
            }).catch((error) => {
                if (controller.signal.aborted || read !== epoch) return;
                console.error("[create] read records", error);
                toast.error("暂时无法读取创作记录。", workbenchMessageOptions.error);
                setLoaded(true);
            });
        };
        refresh();
        const subscriptions = [storage.imageRecords, storage.videoRecords, storage.audioRecords].map((collection) => collection.subscribe?.(() => refresh()));
        return () => { controller.abort(); subscriptions.forEach((unsubscribe) => unsubscribe?.()); };
    }, []);

    useEffect(() => {
        if (blockedAgentLink) {
            setSearchParams({}, { replace: true });
            return;
        }
        if (!promptParam) { appliedPrompt.current = null; return; }
        if (appliedPrompt.current === promptParam) return;
        appliedPrompt.current = promptParam;
        setPrompt(promptParam);
        const requestedType = searchParams.get("type");
        if (requestedType === "agent" || requestedType === "image" || requestedType === "video" || requestedType === "audio") setType(requestedType);
        const next = new URLSearchParams(searchParams);
        next.delete("prompt");
        next.delete("type");
        if (!next.has("session")) {
            touched.current = true;
            next.set("session", activeSessionId);
        }
        setSearchParams(next, { replace: true });
        // 首页提交的提示词只消费一次，避免刷新后覆盖当前输入。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [promptParam, blockedAgentLink]);

    useEffect(() => {
        if (sessionParam || promptParam || runParam) return;
        const id = createSessionId();
        setActiveSessionId(id);
        if (nativeWorkbench && !draftTypeApplied.current) setType(defaultType);
        draftTypeApplied.current = false;
        setSearchParams({ session: id }, { replace: true });
        // 创作页没有指定对话时始终从空白对话开始，不自动打开最近记录。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sessionParam, promptParam, runParam, nativeWorkbench, defaultType]);

    useEffect(() => {
        if (!sessionParam || !loaded || !agent.ready || sessionParam === activeSessionId) return;
        if (!canUseAgent && agent.threads.some(({ id }) => id === sessionParam)) {
            setSearchParams({}, { replace: true });
            return;
        }
        touched.current = true;
        preview?.close();
        clearWorkOutcome("session", sessionParam);
        setActiveSessionId(sessionParam);
        applySessionMode(sessionParam);
        // 侧栏切换对话时只按地址中的会话加载，不重新挑选最近记录。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sessionParam, loaded, agent.ready, activeSessionId, applySessionMode, canUseAgent]);

    const runGeneration = async (kind: CreateKind, text: string, onStarted?: () => void) => {
        touched.current = true;
        const options = { prompt: text, sessionId: activeSessionId, references: kind === "audio" ? [] : references, onStarted };
        if (kind === "image") await generation.generateImage(options);
        else if (kind === "video") await generation.generateVideo(options);
        else await generation.generateAudio(options);
    };

    const confirmAgentGeneration = async (item: Extract<CreateAgentItem, { role: "tool" }>, overrides: Partial<AiConfig>, selectedReferences: ReferenceImage[]) => {
        if (!agentThread || remoteTurn) return;
        const input = item.input && typeof item.input === "object" && "prompt" in item.input ? (item.input as { prompt?: unknown }).prompt : "";
        const text = typeof input === "string" ? input.trim() : "";
        if (!text) return;
        const kind = item.toolName === "generate_video" ? "video" : item.toolName === "generate_audio" ? "audio" : "image";
        touched.current = true;
        const patch = (updater: (current: Extract<CreateAgentItem, { role: "tool" }>) => Extract<CreateAgentItem, { role: "tool" }>) => agent.patchItem(agentThread.id, item.id, (current) => current.role === "tool" ? updater(current) : current);
        let logId: string | undefined;
        let linked = Promise.resolve();
        const providerErrors = new Map<string, unknown>();
        const options = {
            prompt: text, sessionId: agentThread.id, references: kind === "audio" ? [] : selectedReferences, overrides,
            onProviderError: (error: unknown, slotId = "") => providerErrors.set(slotId, error),
            onLog: (log: CreateLog) => {
                logId = log.id;
                linked = patch((current) => ({ ...current, logId: log.id })).catch((error) => console.error("[create-agent] save generation link", error));
            },
        };
        try {
            await patch((current) => ({ ...current, status: "generating", ...(kind === "audio" ? {} : { references: selectedReferences }) }));
            if (kind === "image") await generation.generateImage(options);
            else if (kind === "video") await generation.generateVideo(options);
            else await generation.generateAudio(options);
            await linked;
            if (!logId) {
                await patch((current) => ({ ...current, status: "waiting" }));
                return;
            }
            const stored = pageSignal.current.signal.aborted ? null : kind === "image" ? await storage.imageRecords.getItem<ImageLog>(logId)
                : kind === "video" ? await storage.videoRecords.getItem<VideoLog>(logId)
                    : await storage.audioRecords.getItem<AudioLog>(logId);
            const label = kind === "image" ? "图片" : kind === "video" ? "视频" : "音频";
            const imageLog = stored as ImageLog | null;
            const videoLog = stored as VideoLog | null;
            const audioLog = stored as AudioLog | null;
            const outputImages: ReferenceImage[] = kind === "image" && imageLog?.images.length
                ? imageLog.images.map((img, index) => ({
                    id: img.id,
                    name: imageLog.images.length > 1 ? `生成结果 ${index + 1}.png` : "生成结果.png",
                    type: img.mimeType || "image/png",
                    storageKey: img.storageKey,
                    ...(img.storageKey ? {} : { dataUrl: img.dataUrl }),
                }))
                : [];
            const completed = kind === "image" ? Boolean(imageLog?.images.length) : kind === "video" ? Boolean(videoLog?.video) : Boolean(audioLog?.audio);
            const failed = stored?.status === "failed" || (stored?.kind === "image" && stored.slots.some((slot) => slot.error));
            // 先把卡片状态与生成结果落盘，再启动续跑；续跑会以当前会话为快照，晚到的状态更新会被旧快照覆盖。
            await patch((current) => ({ ...current, status: "done", logId: logId ?? current.logId, ...(outputImages.length ? { outputs: outputImages } : {}) }));
            if (!pageSignal.current.signal.aborted && stored && (completed || failed)) {
                const nextItems = agentThread.items.map((current) => current.id === item.id && current.role === "tool"
                    ? { ...current, status: "done" as const, logId: logId ?? current.logId, ...(kind === "audio" ? {} : { references: selectedReferences }), ...(outputImages.length ? { outputs: outputImages } : {}) }
                    : current);
                const legacyOutputs = new Map<string, ReferenceImage[]>(
                    entries.filter((entry): entry is ImageLog => entry.kind === "image" && entry.images.length > 0).map((entry) => [
                        entry.id,
                        entry.images.map((img, index) => ({
                            id: img.id,
                            name: entry.images.length > 1 ? `生成结果 ${index + 1}.png` : "生成结果.png",
                            type: img.mimeType || "image/png",
                            storageKey: img.storageKey,
                            ...(img.storageKey ? {} : { dataUrl: img.dataUrl }),
                        })),
                    ]),
                );
                const outputLabels = completed && outputImages.length ? describeAgentImages(outputImages, collectAgentImages(nextItems, legacyOutputs)) : [];
                const nextReferences = !failed && outputImages.length ? outputImages : selectedReferences;
                const note = !failed
                    ? `用户已确认并完成了这次${label}生成，结果已写入创作记录${outputLabels.length ? `，生成结果编号：${outputLabels.join("、")}` : ""}。请继续执行规划中的后续步骤；${outputLabels.length ? "需要继续基于已有图片修改或生成视频时，请在 generate_image / generate_video 的 referenceIds 中传入对应编号" : "需要继续生成时直接创建新的待确认卡片"}。`
                    : generationFailureNote(stored, providerErrors, outputLabels);
                void agent.continueGeneration(agentThread.id, note, { references: nextReferences, carryError: failed });
            }
        } catch (error) {
            console.error("[create-agent] confirm generation", error);
            if (logId) void patch((current) => ({ ...current, status: "done", logId })).catch(() => {});
            toast.error("暂时无法保存生成卡片，请检查工作区连接。", workbenchMessageOptions.error);
        }
    };

    const rejectAgentGeneration = async (item: Extract<CreateAgentItem, { role: "tool" }>) => {
        if (!agentThread || remoteTurn) return;
        const patch = (updater: (current: Extract<CreateAgentItem, { role: "tool" }>) => Extract<CreateAgentItem, { role: "tool" }>) => agent.patchItem(agentThread.id, item.id, (current) => current.role === "tool" ? updater(current) : current);
        const note = "用户拒绝了这个生成卡片，没有生成任何内容。请根据用户意图调整提示词、参数或方式；需要时可以重新创建待确认卡片，或先询问用户。";
        // 先写入拒绝状态，避免续跑用旧快照把卡片覆盖回待确认。
        try {
            await patch((current) => ({ ...current, status: "rejected" }));
            void agent.continueGeneration(agentThread.id, note, { references: item.references ?? [] });
        } catch { toast.error("暂时无法保存生成卡片，请检查工作区连接。", workbenchMessageOptions.error); }
    };

    // 发送成功后输入框整体清空；本次生成使用清空前的参考图。
    const clearComposer = () => {
        setPrompt("");
        setReferences([]);
        setRecreateBanner(null);
    };

    const generate = () => {
        if (!prompt || running) return;
        if (type === "agent") {
            touched.current = true;
            const text = prompt;
            const sent = references;
            void agent.send(activeSessionId, text, { references: sent }, clearComposer);
            return;
        }
        void runGeneration(type, prompt, clearComposer);
    };

    const autoRun = useRef(false);
    useEffect(() => {
        if (blockedAgentLink || !runParam || autoRun.current || !loaded || !agent.ready || !prompt || !referenceFilesReady) return;
        autoRun.current = true;
        const next = new URLSearchParams(searchParams);
        next.delete("run");
        setSearchParams(next, { replace: true });
        generate();
        // 首页发送后直接提交，只执行一次。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [runParam, loaded, agent.ready, prompt, referenceFilesReady, blockedAgentLink]);

    const saveImage = async (log: ImageLog, image: StoredOutputImage) => {
        try {
            const saved = await saveGeneratedAsset({
                kind: "image", title: log.title || "生成结果", coverUrl: "", source: "创作",
                data: { dataUrl: image.dataUrl, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType },
                metadata: { source: "create-page", prompt: log.prompt, ...aiMediaMetadata({ kind: "image", storageKey: image.storageKey, url: image.dataUrl }, image.id) },
            });
            if (saved) toast.success("已加入我的资产", workbenchMessageOptions.success);
            else toast.error("资产已发生变化，请重新确认。", workbenchMessageOptions.error);
        } catch {
            toast.error("图片尚未保存到我的资产，请重试。", workbenchMessageOptions.error);
        }
    };

    const saveVideo = async (log: VideoLog, video: StoredOutputVideo) => {
        try {
            const saved = await saveGeneratedAsset({
                kind: "video", title: log.title || "生成视频", coverUrl: "", source: "创作",
                data: { url: video.url, storageKey: video.storageKey, width: video.width, height: video.height, bytes: video.bytes, mimeType: video.mimeType },
                metadata: { source: "create-page", prompt: log.prompt, ...aiMediaMetadata({ kind: "video", storageKey: video.storageKey, url: video.url }, video.id) },
            });
            if (saved) toast.success("已加入我的资产", workbenchMessageOptions.success);
            else toast.error("资产已发生变化，请重新确认。", workbenchMessageOptions.error);
        } catch {
            toast.error("视频尚未保存到我的资产，请重试。", workbenchMessageOptions.error);
        }
    };

    const saveAudio = async (log: AudioLog, audio: StoredOutputAudio) => {
        try {
            const saved = await saveGeneratedAsset({
                kind: "audio", title: log.title || "生成音频", coverUrl: "", source: "创作",
                data: { url: audio.url, storageKey: audio.storageKey, width: audio.width, height: audio.height, bytes: audio.bytes, mimeType: audio.mimeType },
                metadata: { source: "create-page", prompt: log.prompt, recordId: log.id, ...aiMediaMetadata({ kind: "audio", storageKey: audio.storageKey, url: audio.url }, audio.id) },
            });
            if (saved) toast.success("已加入我的资产", workbenchMessageOptions.success);
            else toast.error("资产已发生变化，请重新确认。", workbenchMessageOptions.error);
        } catch {
            toast.error("音频尚未保存到我的资产，请重试。", workbenchMessageOptions.error);
        }
    };

    const downloadImage = async (image: StoredOutputImage) => {
        const signal = pageAbort();
        try {
            const extension = mime.getExtension(image.mimeType) || "png";
            await saveMediaDownload("images", image.storageKey, () => readImageBlob(image.storageKey, image.dataUrl, { signal }),
                `image-${image.id.slice(0, 8)}.${extension}`, signal, { kind: "image", contentId: image.id });
        } catch (error) {
            if (!signal.aborted) toast.error(generatedExportMessage(error, "图片暂时无法下载，请重试。"), workbenchMessageOptions.error);
        }
    };

    const downloadAudio = async (audio: StoredOutputAudio) => {
        const signal = pageAbort();
        try {
            const extension = mime.getExtension(audio.mimeType) || (requiresGeneratedExport() && audio.mimeType === "audio/pcm" ? "pcm" : "mp3");
            await saveMediaDownload("media", audio.storageKey, () => readMediaBlob(audio.storageKey, audio.url, { signal }),
                `audio-${audio.id.slice(0, 8)}.${extension}`, signal, { kind: "audio", contentId: audio.id });
        } catch (error) {
            if (!signal.aborted) toast.error(generatedExportMessage(error, "音频暂时无法下载，请重试。"), workbenchMessageOptions.error);
        }
    };

    const downloadVideo = async (video: StoredOutputVideo) => {
        const signal = pageAbort();
        try {
            const extension = mime.getExtension(video.mimeType) || "mp4";
            await saveMediaDownload("media", video.storageKey, () => readMediaBlob(video.storageKey, video.url, { signal }),
                `video-${video.id.slice(0, 8)}.${extension}`, signal, { kind: "video", contentId: video.id });
        } catch (error) {
            if (!signal.aborted) toast.error(generatedExportMessage(error, "视频暂时无法下载，请重试。"), workbenchMessageOptions.error);
        }
    };

    const addReference = async (image: StoredOutputImage) => {
        const accepted = await acceptReferences([{ id: nanoid(), name: "生成结果.png", type: image.mimeType || "image/png", dataUrl: image.dataUrl, storageKey: image.storageKey }], pageAbort(), "append");
        if (accepted) toast.success("已加入参考图", workbenchMessageOptions.success);
    };

    const insertPickedAsset = async (payload: CanvasAssetInput) => {
        if (payload.kind === "text") setPrompt(payload.content);
        else if (payload.kind === "image") await acceptReferences([{ id: nanoid(), name: payload.title, type: payload.mimeType, dataUrl: payload.url, storageKey: payload.storageKey }], pageAbort(), "append");
        else toast.warning("创作页只能使用文本或图片资产。", workbenchMessageOptions.warning);
    };

    const reuse = async (log: CreateLog) => {
        setType(log.kind);
        setPrompt(log.prompt);
        await acceptReferences(log.references, pageAbort(), "replace");
    };

    const regenerate = async (log: CreateLog) => {
        if (running) return;
        touched.current = true;
        setType(log.kind);
        setPrompt(log.prompt);
        if (log.kind === "image") await generation.generateImage({ prompt: log.prompt, sessionId: activeSessionId, references: log.references });
        else if (log.kind === "video") await generation.generateVideo({ prompt: log.prompt, sessionId: activeSessionId, references: log.references });
        else await generation.generateAudio({ prompt: log.prompt, sessionId: activeSessionId, references: [] });
    };

    const createSession = () => {
        touched.current = true;
        draftTypeApplied.current = false;
        preview?.close();
        const id = createSessionId();
        setActiveSessionId(id);
        if (nativeWorkbench) setType(defaultType);
        setPrompt("");
        setReferences([]);
        setRecreateBanner(null);
        setSearchParams({ session: id }, { replace: true });
    };

    const openSession = (id: string) => {
        touched.current = true;
        preview?.close();
        clearWorkOutcome("session", id);
        setActiveSessionId(id);
        applySessionMode(id);
        setSearchParams({ session: id }, { replace: true });
    };

    const deleteSession = async (id: string) => {
        const targets = logs.filter((log) => sessionIdOf(log) === id);
        try {
            for (const kind of ["image", "video", "audio"] as const) {
                const ids = targets.filter((log) => log.kind === kind).map((log) => log.id);
                if (ids.length) await new GenerationRecordDeletion(kind, ids).remove(pageAbort());
            }
            remove(targets.map((log) => log.id));
            await agent.remove(id);
            removeWork("session", id);
            if (activeSessionId === id) createSession();
        } catch (error) {
            console.error("[create] delete session", error);
            toast.error("创作记录暂时无法删除，请稍后重试。", workbenchMessageOptions.error);
        }
    };

    const actions: CreateEntryActions = {
        signal: pageSignal.current.signal,
        onPreviewImage: (image, images = [image]) => {
            // 预览覆盖当前会话的全部生成图片，单张结果也能继续看上一张或下一张。
            const sessionImages = sessionLogs(logs, activeSessionId).flatMap((log) => log.kind === "image" ? log.images : []);
            const list = sessionImages.length ? sessionImages : images.length ? images : [image];
            const index = Math.max(0, list.findIndex((item) => item.id === image.id));
            void openPreview(list.map((item, order) => ({ id: `result:${item.id}`, aiContentId: item.id, alt: `生成结果 ${order + 1}`, storageKey: item.storageKey, url: item.dataUrl, signal: pageAbort() })), index);
        },
        onPreviewReference: (reference, references = [reference]) => {
            const list = references.length ? references : [reference];
            const index = Math.max(0, list.findIndex((item) => item.id === reference.id));
            void openPreview(list.map((item, order) => ({ id: `log-reference:${item.id}`, alt: `参考图 ${order + 1}`, storageKey: item.storageKey, url: item.url || item.dataUrl, signal: pageAbort() })), index);
        },
        onAddReference: addReference,
        onSaveImage: saveImage,
        onDownloadImage: downloadImage,
        onSaveVideo: saveVideo,
        onDownloadVideo: downloadVideo,
        onSaveAudio: saveAudio,
        onDownloadAudio: downloadAudio,
        onReuse: (log) => void reuse(log),
        onRegenerate: (log) => void regenerate(log),
        onWaitVideo: (log) => generation.waitVideoResult(log),
    };

    const session = sessions.find((item) => item.id === activeSessionId);
    const blank = !agentThread && !entries.length;
    const viewKey = blank ? "blank" : `session:${activeSessionId}`;
    // 首屏淡入由外层路由容器承担，挂载后再由页内响应空白态与会话切换。
    const hasMounted = useRef(false);
    useEffect(() => { hasMounted.current = true; }, []);
    const composerProps = {
        type,
        onTypeChange: setType,
        prompt,
        onPromptChange: setPrompt,
        references,
        running,
        config: generationConfig,
        updateConfig: updateCreateConfig,
        onGenerate: generate,
        onAddFiles: (files: File[]) => void addReferenceFiles(files, pageAbort()),
        onRemoveReference: (id: string) => setReferences((items) => items.filter((item) => item.id !== id)),
        onPreviewReference: (item: ReferenceImage, items: ReferenceImage[] = references) => {
            const list = items.length ? items : [item];
            const index = Math.max(0, list.findIndex((reference) => reference.id === item.id));
            void openPreview(list.map((reference, order) => ({
                id: `reference:${reference.id}`,
                alt: `参考图 ${order + 1}`,
                storageKey: reference.storageKey,
                url: reference.url || reference.dataUrl,
                signal: pageAbort(),
                read: (signal: AbortSignal) => readReference(reference, signal),
            })), index);
        },
        onOpenPrompts: () => setPromptDialogOpen(true),
        onOpenAssets: () => setAssetPickerOpen(true),
        openConfigDialog,
        onStop: agentRunning ? agent.stop : undefined,
        recreate: recreateBanner,
        onDismissRecreate: () => setRecreateBanner(null),
    };
    const composer = <CreateComposer {...composerProps} compact={compactCreate} />;

    return (
        <main className="flex h-full min-w-0 overflow-hidden bg-background text-foreground">
            <section className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background bg-[radial-gradient(#e5e7eb_1px,transparent_1px)] [background-size:16px_16px] dark:bg-[radial-gradient(rgba(245,245,244,.16)_1px,transparent_1px)]">
                <motion.div
                    key={viewKey}
                    initial={hasMounted.current ? { opacity: 0 } : false}
                    animate={{ opacity: 1 }}
                    transition={CREATE_VIEW_TRANSITION}
                    className="relative flex min-h-0 min-w-0 flex-1 flex-col"
                >
                    {blank ? (compactCreate ? (
                        <div className="relative flex min-h-0 flex-1 flex-col">
                            <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center-safe overflow-y-auto px-4 pb-4 pt-12 sm:px-6">
                                <Button type="button" variant="ghost" size="sm" className="absolute right-4 top-3 lg:hidden" onClick={() => setHistoryOpen(true)}><History data-icon="inline-start" />创作记录</Button>
                                <h2 className="text-balance text-center text-2xl font-semibold tracking-tight sm:text-3xl">{greeting()}，今天想要创作什么？</h2>
                                <CreatePromptMarquee onSelect={setPrompt} />
                            </div>
                            <div className="shrink-0 px-3 pb-2.5 pt-1 sm:px-6 sm:pb-4">
                                <div className="mx-auto w-full max-w-[1000px]"><CreateComposer {...composerProps} inline compact /></div>
                            </div>
                        </div>
                    ) : (
                        <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center-safe overflow-y-auto px-6 pb-10 pt-16 lg:pt-0">
                            <Button type="button" variant="ghost" size="sm" className="absolute right-4 top-4 lg:hidden" onClick={() => setHistoryOpen(true)}><History data-icon="inline-start" />创作记录</Button>
                            <h2 className="text-balance text-center text-3xl font-semibold tracking-tight sm:text-[38px]">{greeting()}，今天想要创作什么？</h2>
                            <CreatePromptMarquee onSelect={setPrompt} />
                            <div className="mt-8 w-full max-w-[1000px]"><CreateComposer {...composerProps} inline /></div>
                        </div>
                    )) : <>
                        <div ref={feed} className={cn("thin-scrollbar min-h-0 flex-1 overflow-y-auto", compactCreate ? "px-4 pb-44 pt-5 sm:px-6 sm:pb-48" : "px-6 pb-72 pt-8 lg:px-10 lg:pt-10")}>
                            <div className="mx-auto w-full max-w-[1000px]">
                                <div className={cn("flex items-center justify-between gap-4", compactCreate ? "mb-6" : "mb-10")}>
                                    <h2 className="min-w-0 truncate text-[26px] font-semibold tracking-[-0.03em]">{session?.title || "新对话"}</h2>
                                    <div className="flex shrink-0 items-center gap-2">
                                        <Button variant="outline" size="sm" onClick={createSession}><Plus data-icon="inline-start" />新建对话</Button>
                                        <Button variant="outline" size="sm" onClick={() => setHistoryOpen(true)}><History data-icon="inline-start" />创作记录</Button>
                                    </div>
                                </div>
                                {(remoteTurn || activeMediaRun) && <p role="status" className="mb-4 text-sm text-muted-foreground">{remoteTurn ? "该对话正在其他设备上生成。" : "生成中，结果会自动更新。"}</p>}
                                {agentThread ? (
                                    <CreateAgentConversation thread={agentThread} logs={entries} actions={actions} running={agentRunning || remoteTurn} agentMode={type === "agent"} compacting={agent.compacting} contextWindow={contextWindow} config={generationConfig} onConfirmGeneration={confirmAgentGeneration} onRejectGeneration={rejectAgentGeneration} />
                                ) : (
                                    <div className="flex flex-col gap-10">
                                        {entries.map((log) => <CreateEntry key={log.id} log={log} actions={actions} />)}
                                    </div>
                                )}
                            </div>
                        </div>
                        {composer}
                    </>}
                </motion.div>
            </section>
            <GenerationWorkspaceSheet
                side="right"
                title="创作记录"
                open={historyOpen}
                onOpenChange={setHistoryOpen}
                headerAction={
                    <Button type="button" variant="ghost" size="sm" className="h-8 gap-1 px-2.5 text-xs" onClick={() => { createSession(); setHistoryOpen(false); }}>
                        <Plus className="size-3.5" />新建
                    </Button>
                }
                bodyClassName="p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
            >
                <CreateHistory sessions={sessions} activeId={activeSessionId} loading={!loaded} onSelect={(id) => { openSession(id); setHistoryOpen(false); }} onDelete={(id) => void deleteSession(id)} />
            </GenerationWorkspaceSheet>
            <PromptSelectDialog open={promptDialogOpen} onOpenChange={setPromptDialogOpen} onSelect={setPrompt} />
            <AssetPickerModal open={assetPickerOpen} parentSignal={pageSignal.current.signal} onInsert={insertPickedAsset} onClose={() => setAssetPickerOpen(false)} />
            {preview ? <ImagePreviewGroup items={preview.items} current={preview.index} open onChange={preview.select} onOpenChange={(open) => { if (!open) preview.close(); }} /> : null}
        </main>
    );
}

