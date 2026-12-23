import { BookOpen, FolderPlus, ImagePlus, LoaderCircle, Plus, Send, SlidersHorizontal, Square, WandSparkles, X } from "lucide-react";
import { useId, useRef, type ReactNode } from "react";
import { motion } from "motion/react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@infinite-canvas/plugin-sdk/ui/tooltip";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { AudioSettingsPanel } from "@workbench/components/audio-settings-panel";
import { CreateAgentSettings } from "./create-agent-settings";
import { useCreateSettingsPopover } from "./use-create-settings-popover";
import { ImageSettingsPanel, imageSizeLabel } from "@workbench/components/image-settings-panel";
import { ImageThumbnail } from "@workbench/components/image-thumbnail";
import { ModelPicker } from "@workbench/components/model-picker";
import { VideoSettingsPanel, videoResolutionLabel, videoSecondsLabel, videoSizeLabel } from "@workbench/components/video-settings-panel";
import { audioFormatLabel, audioSpeedLabel } from "@workbench/lib/audio-generation";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { useCreateAgentEnabled } from "@workbench/hooks/use-mobile-web";
import { selectedAudioVoice, type AiConfig } from "@workbench/stores/use-config-store";
import type { ReferenceImage } from "@workbench/types/image";
import type { PendingCreateRecreate } from "@workbench/services/create/draft";
import type { CreateMode } from "@workbench/services/create/logs";
import { PromptImage } from "@workbench/components/prompts/prompt-image";
import { CreationPromptEditor } from "./create-prompt-editor";

const createTypes = [["agent", "Agent 模式", "Agent"], ["image", "图片创作", "图片"], ["video", "视频创作", "视频"], ["audio", "音频创作", "音频"]] as const;

type UpdateAiConfig = <K extends Exclude<keyof AiConfig, "channels">>(key: K, value: AiConfig[K]) => unknown;

export function CreateComposer({ type, onTypeChange, prompt, onPromptChange, references, running, config, updateConfig, onGenerate, onAddFiles, onRemoveReference, onPreviewReference, onOpenPrompts, onOpenAssets, openConfigDialog, onStop, recreate, onDismissRecreate, inline = false, compact = false }: {
    type: CreateMode;
    onTypeChange: (type: CreateMode) => void;
    prompt: string;
    onPromptChange: (prompt: string) => void;
    references: ReferenceImage[];
    running: boolean;
    config: AiConfig;
    updateConfig: UpdateAiConfig;
    onGenerate: () => void;
    onAddFiles: (files: File[]) => void;
    onRemoveReference: (id: string) => void;
    onPreviewReference: (reference: ReferenceImage, references?: ReferenceImage[]) => void;
    onOpenPrompts: () => void;
    onOpenAssets: () => void;
    openConfigDialog: (shouldPromptContinue?: boolean) => void;
    onStop?: () => void;
    recreate?: PendingCreateRecreate | null;
    onDismissRecreate?: () => void;
    inline?: boolean;
    /** 手机、平板及窄屏使用紧凑输入卡片：无参考图时隐藏顶部占位行并压低编辑区高度。 */
    compact?: boolean;
}) {
    const fileInput = useRef<HTMLInputElement>(null);
    const settings = useCreateSettingsPopover();
    const canUseAgent = useCreateAgentEnabled();
    const availableTypes = canUseAgent ? createTypes : createTypes.filter(([value]) => value !== "agent");
    // 输入框会在空白页和底部之间换位，按实例区分滑动指示条，避免跨位置飞入。
    const typeIndicatorId = useId();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const disabled = !prompt || running;
    const summary = type === "agent" ? "" : type === "image"
        ? `${imageSizeLabel(config.size).replace(/^(\d+)k/i, "$1K")} · ${Math.max(1, Math.min(10, Number(config.count) || 1))} 张`
        : type === "video"
            ? `${videoResolutionLabel(config.vquality)} · ${videoSizeLabel(config.videoSize)} · ${videoSecondsLabel(config.videoSeconds)}`
            : [selectedAudioVoice(config).label, audioFormatLabel(config.audioFormat), audioSpeedLabel(config.audioSpeed)].filter(Boolean).join(" · ");
    const modelKey = type === "agent" ? "textModel" : type === "image" ? "imageModel" : type === "video" ? "videoModel" : "audioModel";
    const showReferenceStrip = !compact || references.length > 0;
    return (
        <div className={inline
            ? "relative w-full"
            : cn(
                "pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-background via-background to-transparent",
                compact ? "px-3 pb-2.5 pt-5 sm:px-6 sm:pb-4" : "px-3 pb-3 pt-12 sm:px-6 sm:pb-5",
            )}
        >
            <div
                className={cn(
                    "pointer-events-auto mx-auto max-w-[1000px] border bg-card",
                    compact
                        ? "rounded-[22px] px-3.5 pb-3 pt-3 shadow-[0_12px_36px_rgba(0,0,0,0.08)] sm:px-4 sm:pb-3.5 sm:pt-3.5"
                        : "rounded-[24px] px-3 pb-3 pt-3 shadow-[0_16px_50px_rgba(0,0,0,0.09)] sm:px-4",
                )}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                    event.preventDefault();
                    if (event.dataTransfer.files.length) onAddFiles(Array.from(event.dataTransfer.files));
                }}
            >
                {recreate ? (
                    <div className="mb-2 flex items-center gap-2.5 rounded-xl border border-border/70 bg-muted/45 px-2.5 py-1.5 text-xs">
                        {recreate.coverUrl ? (
                            <PromptImage url={recreate.coverUrl} alt="" className="size-9 shrink-0 rounded-lg" />
                        ) : (
                            <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                                <WandSparkles className="size-4" />
                            </span>
                        )}
                        <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 font-medium text-foreground">
                                <WandSparkles className="size-3.5 shrink-0 text-primary" />
                                <span className="truncate">{`做同款 · ${recreate.title}`}</span>
                            </div>
                            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                                {recreate.needsReference ? "可先上传你的参考图替换主体，或直接点击发送生成" : "已自动填入同款提示词与参数，可直接发送或补充参考图"}
                            </p>
                        </div>
                        {type !== "audio" ? (
                            <Button type="button" size="xs" variant="outline" className="shrink-0 rounded-full" onClick={() => fileInput.current?.click()}>
                                <ImagePlus className="size-3.5" />
                                <span className="hidden sm:inline">上传参考图</span>
                                <span className="sm:hidden">传图</span>
                            </Button>
                        ) : null}
                        {onDismissRecreate ? (
                            <button
                                type="button"
                                aria-label="关闭做同款提示"
                                className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                onClick={onDismissRecreate}
                            >
                                <X className="size-3.5" />
                            </button>
                        ) : null}
                    </div>
                ) : null}
                {showReferenceStrip && (
                    <div className={cn("flex items-center overflow-x-auto", compact ? "mb-1.5 gap-2 pb-0.5" : "min-h-[84px] gap-3 px-1 py-2")}>
                        {!compact && (
                            <button
                                type="button"
                                className="grid h-[72px] w-14 shrink-0 -rotate-6 place-items-center rounded-sm border border-dashed bg-muted/60 text-muted-foreground transition hover:rotate-0 hover:bg-muted hover:text-foreground"
                                onClick={() => fileInput.current?.click()}
                            >
                                <Plus className="size-5" />
                                <span className="sr-only">添加参考图</span>
                            </button>
                        )}
                        <TooltipProvider delayDuration={120}>
                            {references.map((item, index) => (
                                <Tooltip key={item.id}>
                                    <TooltipTrigger asChild>
                                        <div className={cn("group relative shrink-0 overflow-hidden border", compact ? "size-12 rounded-lg" : "h-[72px] w-14 rounded-sm")}>
                                            <button type="button" className="block size-full cursor-zoom-in" aria-label={`查看${item.name}`} onClick={() => onPreviewReference(item, references)}>
                                                {item.storageKey
                                                    ? <ImageThumbnail storageKey={item.storageKey} alt={item.name} className="size-full" />
                                                    : item.url || item.dataUrl ? <img src={item.url || item.dataUrl} alt={item.name} className="size-full object-cover" /> : null}
                                            </button>
                                            <button
                                                type="button"
                                                className={cn(
                                                    "absolute right-1 top-1 rounded-full bg-background/90 p-1 text-foreground shadow-sm transition",
                                                    compact ? "opacity-100" : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100",
                                                )}
                                                onClick={() => onRemoveReference(item.id)}
                                            >
                                                <X className="size-3" />
                                                <span className="sr-only">移除参考图</span>
                                            </button>
                                        </div>
                                    </TooltipTrigger>
                                    <TooltipContent side="top" sideOffset={8} className="border-0 bg-transparent p-0 text-inherit shadow-none [&>svg]:hidden">
                                        <div className="overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-xl">
                                            {item.storageKey
                                                ? <ImageThumbnail storageKey={item.storageKey} alt={item.name} className="size-32" />
                                                : item.url || item.dataUrl ? <img src={item.url || item.dataUrl} alt={item.name} className="size-32 object-cover" /> : null}
                                            <div className="max-w-32 truncate border-t px-2 py-1 text-[11px]">图片{index + 1} · {item.name}</div>
                                        </div>
                                    </TooltipContent>
                                </Tooltip>
                            ))}
                        </TooltipProvider>
                        {compact && (
                            <button
                                type="button"
                                className="grid size-12 shrink-0 place-items-center rounded-lg border border-dashed bg-muted/60 text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                onClick={() => fileInput.current?.click()}
                            >
                                <Plus className="size-4" />
                                <span className="sr-only">添加参考图</span>
                            </button>
                        )}
                    </div>
                )}
                <CreationPromptEditor
                    value={prompt}
                    references={references}
                    placeholder={type === "agent" ? "描述你想完成的任务，Agent 会先给出生成卡片，确认后再生成…" : type === "image" ? "描述画面主体、风格、构图、光线和用途，输入 @ 引用参考图…" : type === "video" ? "描述镜头运动、主体动作、场景氛围和画面风格，输入 @ 引用参考图…" : "描述要生成的声音内容、语气和用途，例如温暖自然的中文旁白…"}
                    onChange={onPromptChange}
                    onSubmit={onGenerate}
                    compact={compact}
                />
                <div className={cn("flex flex-wrap items-center", compact ? "mt-2.5 gap-0.5 sm:gap-1.5" : "mt-1.5 gap-1 sm:gap-2")}>
                    <Select value={type} onValueChange={(value) => onTypeChange(value as CreateMode)}>
                        <SelectTrigger size="sm" aria-label="创作类型" className="shrink-0 rounded-full sm:hidden"><SelectValue /></SelectTrigger>
                        <SelectContent>{availableTypes.map(([value, , short]) => <SelectItem key={value} value={value}>{short}</SelectItem>)}</SelectContent>
                    </Select>
                    <div className="relative hidden shrink-0 sm:flex items-center rounded-full border bg-muted/60 p-0.5" role="tablist" aria-label="创作类型">
                        {availableTypes.map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                role="tab"
                                aria-selected={type === value}
                                className={cn(
                                    "relative h-7 rounded-full px-3 text-sm transition-colors",
                                    type === value ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                                )}
                                onClick={() => onTypeChange(value)}
                            >
                                {type === value ? <motion.span layoutId={typeIndicatorId} className="absolute inset-0 rounded-full bg-background shadow-sm dark:bg-input/80" transition={{ type: "spring", stiffness: 500, damping: 34 }} /> : null}
                                <span className="relative">{label}</span>
                            </button>
                        ))}
                    </div>
                    <ModelPicker
                        config={config}
                        value={type === "agent" ? config.textModel : config[modelKey] || config.model}
                        agent={type === "agent"}
                        capability={type === "agent" ? "text" : type}
                        imageCount={Math.max(1, Math.min(10, Number(config.count) || 1))}
                        onChange={(model) => updateConfig(modelKey, model)}
                        className="min-w-12 flex-1 gap-0.5 px-1 sm:max-w-[220px] sm:min-w-[9rem] sm:flex-none sm:gap-2 sm:px-2.5"
                        onMissingConfig={() => openConfigDialog(false)}
                    />
                    {type === "agent" ? <CreateAgentSettings /> : <Popover open={settings.open} onOpenChange={settings.setOpen}>
                        <PopoverTrigger asChild>
                            <Button type="button" variant="outline" aria-label="生成参数" className="h-8 shrink-0 rounded-full px-2.5 font-normal sm:px-3">
                                <SlidersHorizontal data-icon="inline-start" />
                                <span className="hidden truncate sm:inline">{summary}</span>
                            </Button>
                        </PopoverTrigger>
                        <PopoverContent align="start" side="top" collisionPadding={12} onOpenAutoFocus={(event) => event.preventDefault()}
                            onCloseAutoFocus={settings.onCloseAutoFocus}
                            className={cn("thin-scrollbar overflow-y-auto overscroll-contain p-4", type === "image" ? "max-h-[min(680px,var(--radix-popover-content-available-height,70dvh))] w-[min(520px,calc(100vw-24px))]" : "max-h-[min(560px,var(--radix-popover-content-available-height,70dvh))] w-[min(340px,calc(100vw-24px))]")}>
                            {type === "image"
                                ? <ImageSettingsPanel config={config} onConfigChange={(key, value) => updateConfig(key, value)} theme={theme} showTitle={false} className="w-full space-y-4" />
                                : type === "video"
                                    ? <VideoSettingsPanel config={config} onConfigChange={(key, value) => updateConfig(key, value)} theme={theme} showTitle={false} className="w-full space-y-4" />
                                    : <AudioSettingsPanel config={config} onConfigChange={(key, value) => updateConfig(key, value)} onCustomizeVoice={settings.customizeVoice} theme={theme} showTitle={false} className="w-full space-y-4" />}
                        </PopoverContent>
                    </Popover>}
                    <TooltipProvider>
                        {compact && <ComposerTool label="添加参考图" icon={<ImagePlus className="size-4" />} compact onClick={() => fileInput.current?.click()} />}
                        <ComposerTool label="提示词库" icon={<BookOpen className="size-4" />} compact={compact} onClick={onOpenPrompts} />
                        <ComposerTool label="我的资产" icon={<FolderPlus className="size-4" />} compact={compact} onClick={onOpenAssets} />
                    </TooltipProvider>
                    <Button type="button" size={compact ? "icon-sm" : "icon"} className={cn("ml-auto shrink-0 rounded-full", compact && "sm:size-9")} disabled={running ? !onStop : disabled} aria-busy={running} onClick={running && onStop ? onStop : onGenerate}>
                        {running && onStop ? <Square className="size-4 fill-current" /> : running ? <LoaderCircle className="animate-spin" /> : <Send />}
                        <span className="sr-only">{running && onStop ? "停止" : "生成"}</span>
                    </Button>
                </div>
            </div>
            <input
                ref={fileInput}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(event) => {
                    if (event.target.files) onAddFiles(Array.from(event.target.files));
                    event.target.value = "";
                }}
            />
        </div>
    );
}

function ComposerTool({ label, icon, compact = false, onClick }: { label: string; icon: ReactNode; compact?: boolean; onClick: () => void }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon-sm" className={compact ? "size-7 sm:size-8" : undefined} aria-label={label} onClick={onClick}>{icon}</Button>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    );
}
