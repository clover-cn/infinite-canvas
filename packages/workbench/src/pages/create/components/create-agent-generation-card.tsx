import { CheckCircle2, Clock3, Image as ImageIcon, LoaderCircle, Music, SlidersHorizontal, Video, X, XCircle } from "lucide-react";
import { useState } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import type { ModelCapability } from "@infinite-canvas/shared/models";
import { AudioSettingsPanel } from "@workbench/components/audio-settings-panel";
import { useCreateSettingsPopover } from "./use-create-settings-popover";
import { ImageThumbnail } from "@workbench/components/image-thumbnail";
import { ImageSettingsPanel, imageQualityLabel, imageSizeLabel } from "@workbench/components/image-settings-panel";
import { ModelPicker } from "@workbench/components/model-picker";
import { VideoSettingsPanel, videoResolutionLabel, videoSecondsLabel, videoSizeLabel } from "@workbench/components/video-settings-panel";
import { audioFormatLabel, audioSpeedLabel } from "@workbench/lib/audio-generation";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { officialVoices, selectedAudioVoice, selectableModelsByCapability, useConfigStore, type AiConfig } from "@workbench/stores/use-config-store";
import { clampVideoSeconds, computeMediaSize, computeVideoSize, inferMediaRatio, inferMediaScale, inferVideoRatio, parseVideoResolution } from "@workbench/lib/media-size";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import type { CreateAgentItem } from "@workbench/services/create/agent-logs";
import type { CreateLog } from "@workbench/services/create/logs";
import type { ReferenceImage } from "@workbench/types/image";
import { CreateEntry, type CreateEntryActions } from "./create-entry";

type GenerationKind = "image" | "video" | "audio";
type ToolItem = Extract<CreateAgentItem, { role: "tool" }>;

const kindMeta: Record<GenerationKind, { label: string; icon: typeof ImageIcon; capability: ModelCapability; modelKey: "imageModel" | "videoModel" | "audioModel" }> = {
    image: { label: "生成图片", icon: ImageIcon, capability: "image", modelKey: "imageModel" },
    video: { label: "生成视频", icon: Video, capability: "video", modelKey: "videoModel" },
    audio: { label: "生成音频", icon: Music, capability: "audio", modelKey: "audioModel" },
};

const statusMeta = {
    running: { label: "准备中…", className: "border-border bg-background text-muted-foreground", icon: LoaderCircle, spin: true },
    waiting: { label: "待确认", className: "border-amber-600/30 bg-amber-500/10 text-amber-700 dark:text-amber-400", icon: Clock3, spin: false },
    paused: { label: "等待查询", className: "border-amber-600/30 bg-amber-500/10 text-amber-700 dark:text-amber-400", icon: Clock3, spin: false },
    generating: { label: "生成中…", className: "border-border bg-background text-muted-foreground", icon: LoaderCircle, spin: true },
    done: { label: "已完成", className: "border-emerald-600/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400", icon: CheckCircle2, spin: false },
    failed: { label: "失败", className: "border-destructive/30 bg-destructive/10 text-destructive", icon: XCircle, spin: false },
    rejected: { label: "已拒绝", className: "border-border bg-background text-muted-foreground", icon: XCircle, spin: false },
} as const;

function kindOf(toolName: string): GenerationKind | null {
    return toolName === "generate_image" ? "image" : toolName === "generate_video" ? "video" : toolName === "generate_audio" ? "audio" : null;
}

function draftValues(kind: GenerationKind | null, input: unknown, config: AiConfig): Partial<AiConfig> {
    if (!kind) return {};
    const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    const values: Partial<AiConfig> = {};
    const model = typeof raw.model === "string" ? raw.model : "";
    if (model && selectableModelsByCapability(config, kind).includes(model)) {
        if (kind === "image") values.imageModel = model;
        else if (kind === "video") values.videoModel = model;
        else values.audioModel = model;
    }
    if (kind === "image") {
        if (typeof raw.quality === "string" && raw.quality) values.quality = raw.quality;
        const scale = typeof raw.scale === "string" && raw.scale.trim() ? raw.scale.trim() : undefined;
        const ratio = typeof raw.ratio === "string" && raw.ratio.trim() ? raw.ratio.trim() : undefined;
        if (scale || ratio) {
            const currentRatio = inferMediaRatio(config.size || "auto");
            const effectiveScale = scale ?? inferMediaScale(config.size || "auto");
            const effectiveRatio = ratio ?? (currentRatio === "auto" ? "1:1" : currentRatio);
            values.size = computeMediaSize(effectiveScale, effectiveRatio);
        }
        if (typeof raw.count === "number" && Number.isFinite(raw.count)) values.count = String(Math.max(1, Math.min(10, Math.floor(raw.count))));
    } else if (kind === "video") {
        const resolution = typeof raw.resolution === "string" && raw.resolution.trim() ? parseVideoResolution(raw.resolution) : undefined;
        const ratio = typeof raw.ratio === "string" && raw.ratio.trim() ? raw.ratio.trim() : undefined;
        if (resolution) values.vquality = resolution;
        if (resolution || ratio) {
            const effectiveResolution = resolution ?? parseVideoResolution(config.vquality);
            const effectiveRatio = ratio ?? inferVideoRatio(config.videoSize || "auto");
            if (ratio || effectiveRatio !== "auto") values.videoSize = computeVideoSize(effectiveResolution, effectiveRatio);
        }
        if (typeof raw.seconds === "number" && Number.isFinite(raw.seconds)) values.videoSeconds = clampVideoSeconds(String(raw.seconds));
        if (typeof raw.generateAudio === "boolean") values.videoGenerateAudio = String(raw.generateAudio);
        if (typeof raw.watermark === "boolean") values.videoWatermark = String(raw.watermark);
        if (raw.mode === "frames" || raw.mode === "reference") values.videoMode = raw.mode;
    } else {
        if (typeof raw.voice === "string" && raw.voice) values.audioVoice = raw.voice;
        if (typeof raw.format === "string" && raw.format) values.audioFormat = raw.format;
        if (typeof raw.speed === "string" && raw.speed) values.audioSpeed = raw.speed;
        if (typeof raw.instructions === "string" && raw.instructions.trim()) values.audioInstructions = raw.instructions.trim();
    }
    return values;
}

function readPrompt(input: unknown) {
    if (!input || typeof input !== "object" || !("prompt" in input)) return "";
    const prompt = (input as { prompt?: unknown }).prompt;
    return typeof prompt === "string" ? prompt.trim() : "";
}

function summary(kind: GenerationKind, config: AiConfig) {
    if (kind === "image") return `${imageQualityLabel(config.quality || "auto")} · ${imageSizeLabel(config.size || "auto")} · ${Math.max(1, Number(config.count) || 1)} 张`;
    if (kind === "video") return `${videoResolutionLabel(config.vquality)} · ${videoSizeLabel(config.videoSize)} · ${videoSecondsLabel(config.videoSeconds)}`;
    return [selectedAudioVoice(config).label, audioFormatLabel(config.audioFormat), audioSpeedLabel(config.audioSpeed)].filter(Boolean).join(" · ");
}

export function CreateAgentGenerationCard({ item, config, log, actions, onConfirm, onReject }: {
    item: ToolItem;
    config: AiConfig;
    log?: CreateLog;
    actions: CreateEntryActions;
    onConfirm: (overrides: Partial<AiConfig>, references: ReferenceImage[]) => Promise<void>;
    onReject: () => void;
}) {
    const kind = kindOf(item.toolName);
    const settings = useCreateSettingsPopover();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const [values, setValues] = useState<Partial<AiConfig>>(() => draftValues(kind, item.input, config));
    const [cardReferences, setCardReferences] = useState<ReferenceImage[]>(() => item.references ?? []);
    const [busy, setBusy] = useState(false);
    if (!kind) return null;
    const meta = kindMeta[kind];
    const panelConfig = { ...config, ...values };
    if (kind === "audio" && values.audioVoice === undefined && panelConfig.audioModel !== config.audioModel) panelConfig.audioVoice = "";
    const prompt = readPrompt(item.input);
    // 有生成记录时以记录状态为准，避免旧会话快照把已生成的卡片显示成「失败」或一直「生成中」。
    const displayStatus = log
        ? (log.status === "success" ? "done"
            : log.status === "failed" || log.status === "interrupted" ? "failed"
                : log.kind === "video" && log.error ? "paused"
                    : "generating")
        : item.status;
    const status = statusMeta[displayStatus];
    const compact = Boolean(log) || item.status === "rejected";
    const displayedReferences = compact ? (item.references ?? []) : cardReferences;
    const StatusIcon = status.icon;
    const Icon = meta.icon;
    const disabled = busy || item.status === "running" || item.status === "generating";
    const update = (key: keyof AiConfig, value: string) => {
        const reset = key === "audioModel" && value !== panelConfig.audioModel && (officialVoices(value) || officialVoices(panelConfig.audioModel));
        setValues(current => ({ ...current, [key]: value, ...(reset ? { audioVoice: "" } : {}) }));
    };

    return (
        <div className="space-y-4">
        <section className="not-prose w-full overflow-hidden rounded-xl border bg-card">
            <div className="flex items-center justify-between gap-3 border-b bg-muted/30 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                    <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate text-sm font-medium">{meta.label}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">由 Agent 发起</span>
                </div>
                <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] leading-5 ${status.className}`}>
                    <StatusIcon className={`size-3${status.spin ? " animate-spin" : ""}`} aria-hidden="true" />
                    {status.label}
                </span>
            </div>
            <div className={compact ? "space-y-2 p-3" : "space-y-3 p-3"}>
                {prompt ? (compact
                    ? <div className="rounded-lg bg-muted/40 px-3 py-2"><p className="line-clamp-2 overflow-hidden break-words text-sm leading-6 text-muted-foreground" style={{ maxHeight: "3rem" }} title={prompt}>{prompt.replace(/\s+/g, " ")}</p></div>
                    : <p className="whitespace-pre-wrap break-words rounded-lg bg-muted/40 px-3 py-2 text-sm leading-6">{prompt}</p>) : null}
                {displayedReferences.length ? <div className="flex flex-wrap items-center gap-2">
                    {displayedReferences.map((reference) => <div key={reference.id} className={`group relative ${compact ? "size-10" : "size-12"} shrink-0 overflow-hidden rounded-lg border bg-muted`} title={reference.name}>
                        <button type="button" className="block size-full cursor-zoom-in" aria-label={`查看参考图 ${reference.name}`} onClick={() => actions.onPreviewReference(reference, displayedReferences)}>
                            {reference.storageKey ? <ImageThumbnail storageKey={reference.storageKey} alt={reference.name} className="size-full" /> : reference.url || reference.dataUrl ? <img src={reference.url || reference.dataUrl} alt={reference.name} className="size-full object-cover" /> : null}
                        </button>
                        {!compact && !disabled ? <button
                            type="button"
                            aria-label={`移除参考图 ${reference.name}`}
                            onClick={() => setCardReferences((current) => current.filter((entry) => entry.id !== reference.id))}
                            className="absolute right-0.5 top-0.5 rounded-full bg-background/90 p-0.5 text-foreground shadow-sm transition hover:bg-background"
                        >
                            <X className="size-3" />
                        </button> : null}
                    </div>)}
                </div> : null}
                {compact ? (item.status === "rejected" ? <p className="text-xs text-muted-foreground">已拒绝这张生成卡片，等 Agent 调整后续操作。</p> : null) : <>
                <div className="flex flex-wrap items-center gap-2">
                    <ModelPicker config={config} value={panelConfig[meta.modelKey]} capability={meta.capability} className="max-w-[220px]"
                        onChange={(model) => update(meta.modelKey, model)} onMissingConfig={() => openConfigDialog(true, "builtin:channels")} />
                    <Popover open={settings.open} onOpenChange={settings.setOpen}>
                        <PopoverTrigger asChild>
                            <Button type="button" variant="outline" className="h-8 min-w-0 rounded-full px-3 font-normal">
                                <SlidersHorizontal data-icon="inline-start" />
                                <span className="truncate">{summary(kind, panelConfig)}</span>
                            </Button>
                        </PopoverTrigger>
                        <PopoverContent align="start" side="top" collisionPadding={12} onOpenAutoFocus={(event) => event.preventDefault()}
                            onCloseAutoFocus={settings.onCloseAutoFocus}
                            className="thin-scrollbar max-h-[min(560px,var(--radix-popover-content-available-height,70dvh))] w-[min(520px,calc(100vw-24px))] overflow-y-auto overscroll-contain p-4">
                            {kind === "image" ? <ImageSettingsPanel config={panelConfig} onConfigChange={update} theme={theme} showTitle={false} className="w-full space-y-4" />
                                : kind === "video" ? <VideoSettingsPanel config={panelConfig} onConfigChange={update} theme={theme} showTitle={false} className="w-full space-y-4" />
                                    : <AudioSettingsPanel config={panelConfig} onConfigChange={update} onCustomizeVoice={settings.customizeVoice} theme={theme} showTitle={false} className="w-full space-y-4" />}
                        </PopoverContent>
                    </Popover>
                    <div className="ml-auto flex items-center gap-2">
                        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => { if (!busy) onReject(); }}>拒绝</Button>
                        <Button type="button" size="sm" disabled={disabled || !prompt} aria-busy={disabled} onClick={async () => {
                            if (busy) return;
                            setBusy(true);
                            try { await onConfirm(kind === "audio" ? { ...values, audioVoice: selectedAudioVoice(panelConfig).value } : values, cardReferences); } finally { setBusy(false); }
                        }}>
                            {disabled ? <LoaderCircle className="size-4 animate-spin" /> : null}
                            {item.status === "generating" ? "生成中…" : "确认生成"}
                        </Button>
                    </div>
                </div>
                </>}
            </div>
        </section>
        {log ? <CreateEntry log={log} actions={actions} hidePrompt /> : null}
        </div>
    );
}
