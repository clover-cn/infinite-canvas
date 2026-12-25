import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUp, LoaderCircle, Maximize2, Sparkles, Square, Undo2 } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@infinite-canvas/plugin-sdk/ui/tooltip";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { CanvasDialog } from "./canvas-dialog";

import { ModelPicker } from "@workbench/components/model-picker";
import { getGenerationCount } from "@workbench/lib/canvas/canvas-generation-helpers";
import { defaultAudioCloneInstructions } from "@workbench/lib/audio-generation";
import { defaultConfig, findGroupModel, getModelConfigIssue, officialVoices, resolveModelForCapability, useConfigStore, useEffectiveConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { requestImageQuestion } from "@workbench/services/api/image";
import { listCallScripts, useCallScriptStore } from "@workbench/stores/use-call-script-store";
import { defaultCallScriptId } from "@workbench/lib/model-utils";
import { audioReferenceError, modelErrorMessages, ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { computeMediaSize, inferMediaScale } from "@workbench/lib/media-size";
import { getNodeDefinition } from "@workbench/lib/canvas/node-registry";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { CanvasImageSettingsPopover } from "./canvas-image-settings-popover";
import { CanvasPromptLibrary } from "./canvas-prompt-library";
import { CanvasAudioSettingsPopover, type CanvasAudioSettingKey } from "./canvas-audio-settings-popover";
import { CanvasPromptChipInput } from "./canvas-prompt-chip-input";
import { CanvasVideoSettingsPopover } from "./canvas-video-settings-popover";
import { CanvasTextSettingsPopover } from "./canvas-text-settings-popover";
import { type CanvasGenerationMode, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasNodeContext, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { canvasApply, nodeStop } from "@infinite-canvas/plugin-sdk/builtin";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { buildNodeMentionReferences } from "@workbench/lib/canvas/canvas-resource-references";
import { applyNodeConfigPatch } from "@workbench/lib/canvas/canvas-node-factory";
import { isNodeGenerationStopped } from "@workbench/lib/canvas/confirm-node-stop";
import { CanvasNodeReferenceBar } from "./canvas-node-reference-bar";

export type CanvasNodeGenerationMode = CanvasGenerationMode;

type CanvasNodePromptPanelProps = {
    ctx: CanvasNodeContext;
    mode: CanvasNodeGenerationMode;
    onGenerate: (prompt: string) => Promise<unknown>;
    onImageSettingsOpenChange?: (open: boolean) => void;
};

export function CanvasNodePromptPanel({ ctx, mode, onGenerate, onImageSettingsOpenChange }: CanvasNodePromptPanelProps) {
    const { node, isGenerating: isRunning } = ctx;
    const nodeLoading = node.metadata?.status === "loading"
        || Boolean(node.metadata?.images?.some((image) => image.status === "loading"))
        || Boolean(node.metadata?.texts?.some((text) => text.status === "loading"));
    const isBusy = isRunning || nodeLoading;
    const canStop = isRunning && ctx.commands.canExecute(nodeStop, { nodeId: node.id }, { scope: ctx.scope });
    // 仅增删连线时节点本身可能不变，面板直接订阅连线以同步刷新参考栏。
    const connections = useSyncExternalStore(ctx.subscribe, ctx.getConnections);
    // 上游音频可能在连线建立后才生成，完成时同步更新克隆模式。
    const audioNodes = useSyncExternalStore(ctx.subscribe, () => mode === "audio" ? ctx.getNodes() : null);
    const nodes = audioNodes ?? ctx.getNodes();
    const connectedNodes = ctx.getUpstream();
    const mentionReferences = buildNodeMentionReferences(node, nodes, connections, ctx.scope);
    const globalConfig = useEffectiveConfig();
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const fixedRatio = mode === "image" ? getNodeDefinition(node.type)?.useBuiltinPanel?.imageAspectRatio : undefined;
    const nodeConfig = buildNodeConfig(globalConfig, node, mode);
    // 固定宽高比的节点只保留分辨率选择，尺寸统一按该比例换算，一次生成一张。
    const config = fixedRatio ? { ...nodeConfig, size: computeMediaSize(inferMediaScale(nodeConfig.size) === "auto" ? "2k" : inferMediaScale(nodeConfig.size), fixedRatio), count: "1" } : nodeConfig;
    const hasTextContent = mode === "text" && Boolean(node.metadata?.content);
    const hasImageContent = mode === "image" && Boolean(node.metadata?.storageKey || node.metadata?.content);
    const canUseReferences = mentionReferences.some((reference) => reference.nodeId !== node.id && (mode === "audio" ? reference.kind === "text" : mode !== "text" || reference.kind === "text" || reference.kind === "image"));
    const [prompt, setPrompt] = useState(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
    const audioCount = mode === "audio" ? mentionReferences.filter((item) => item.nodeId !== node.id && item.kind === "audio").length : 0;
    const audioModel = mode === "audio" ? findGroupModel(config, config.model)?.model : undefined;
    const scriptId = audioModel && (audioModel.scriptId ?? defaultCallScriptId(audioModel.name, "audio"));
    const script = useCallScriptStore((state) => scriptId ? listCallScripts(state.scripts, state.removedBuiltinIds, state.pluginScripts).find((item) => item.id === scriptId) : undefined);
    const missingAudio = mode === "audio" && connectedNodes.some((item) => item.type === "audio" && !item.metadata?.storageKey && !item.metadata?.content);
    const audioIssue = missingAudio ? "MODEL_REFERENCE_MISSING" : script && audioReferenceError(script, audioCount);
    const cloneMode = audioCount ? (scriptId === "mimo-voiceclone" ? "mimo" : "reference") : undefined;
    const hasPrompt = mode === "audio" ? parseComposerTokens(prompt).some((token) => token.type === "text" && token.value.trim()) : Boolean(prompt);
    const canPolishMode = mode === "image" || mode === "video" || mode === "audio";
    const hasTypedPrompt = canPolishMode && parseComposerTokens(prompt).some((token) => token.type === "text" && token.value.trim().length > 0);
    const canSubmit = !audioIssue && (hasPrompt || canUseReferences);
    const audioNotice = audioIssue ? modelErrorMessages[audioIssue] : cloneMode ? "声音克隆 · 生成时将参考音频发送至所选模型，请仅使用已获授权的声音。" : "";
    const notice = audioNotice && <p role="status" className="mb-1 px-1 text-xs leading-5" style={{ color: audioIssue && !missingAudio ? "var(--destructive)" : theme.node.muted }}>{audioNotice}</p>;
    const [expanded, setExpanded] = useState(false);
    const [isPolishing, setIsPolishing] = useState(false);
    const [polishLabel, setPolishLabel] = useState("");
    const [polishUndoPrompt, setPolishUndoPrompt] = useState<string | null>(null);
    const polishAbortRef = useRef<AbortController | null>(null);
    const report = (error: unknown) => { if (!ctx.scope.signal.aborted) void toast.error(error instanceof ModelExecutionError ? error.message : getPluginErrorMessage(error), workbenchMessageOptions.error); };
    const onConfigChange = (nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => {
        const current = ctx.getNode(nodeId);
        if (!current) return;
        const next = applyNodeConfigPatch(structuredClone(current) as CanvasNodeData, patch);
        const size = next.width !== current.width || next.height !== current.height ? { width: next.width, height: next.height, position: next.position } : undefined;
        void ctx.commands.execute(canvasApply, { ops: [{ type: "update_node", id: nodeId, metadata: patch, patch: size }] }, { scope: ctx.scope }).catch(report);
    };
    const onStartReferenceSelection = (nodeId: string) => { void hostActions.nodeSelectReferences({ nodeId }, ctx.scope.signal).catch(report); };
    const onDisconnectReference = (fromNodeId: string, toNodeId: string) => {
        const ids = ctx.getConnections().filter((edge) => edge.fromNodeId === fromNodeId && edge.toNodeId === toNodeId).map((edge) => edge.id);
        void ctx.commands.execute(canvasApply, { ops: [{ type: "delete_connections", ids }] }, { scope: ctx.scope }).catch(report);
    };

    // 切换节点或卸载时中止进行中的润色请求，并恢复目标节点草稿。
    useEffect(() => {
        polishAbortRef.current?.abort();
        polishAbortRef.current = null;
        setIsPolishing(false);
        setPolishUndoPrompt(null);
        setPrompt(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
        return () => {
            polishAbortRef.current?.abort();
            polishAbortRef.current = null;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [node.id]);

    const updatePrompt = (value: string, keepUndo = false) => {
        if (!keepUndo) setPolishUndoPrompt(null);
        setPrompt(value);
        onConfigChange(node.id, { composerContent: value });
    };

    // 对图像、视频、音频节点中已输入的提示词调用文本模型进行就地 AI 润色。
    const handlePolishPrompt = async () => {
        if (!canPolishMode) return;
        if (isPolishing) {
            polishAbortRef.current?.abort();
            return;
        }
        const rawPrompt = prompt;
        const refTokens: string[] = [];
        const sanitizedInput = parseComposerTokens(rawPrompt).map((token) => {
            if (token.type === "text") return token.value;
            const index = refTokens.push(token.value);
            return `[[REF_${index}]]`;
        }).join("").trim();
        if (!sanitizedInput || !hasTypedPrompt) return;

        const textModel = resolveModelForCapability(globalConfig, globalConfig.textModel, "text");
        if (!textModel) {
            toast.error("请先在「设置 → 渠道」配置可用的文本模型后再使用 AI 润色", workbenchMessageOptions.error);
            openConfigDialog(true, "builtin:channels");
            return;
        }
        const textConfig: AiConfig = { ...globalConfig, model: textModel, textModel, systemPrompt: "" };
        const issue = getModelConfigIssue(textConfig, textModel);
        if (issue) {
            toast.error(issue.message, workbenchMessageOptions.error);
            openConfigDialog(true, "builtin:channels", textModel);
            return;
        }

        const controller = new AbortController();
        polishAbortRef.current = controller;
        const signal = AbortSignal.any([ctx.scope.signal, controller.signal]);
        setIsPolishing(true);
        setPolishLabel("正在连接…");
        try {
            const systemPrompt = buildPolishSystemPrompt(mode, { hasImageContent, cloneMode });
            const answer = await requestImageQuestion(
                textConfig,
                [{ role: "system", content: systemPrompt }, { role: "user", content: sanitizedInput }],
                () => {},
                { signal, onPhase: phase => setPolishLabel(phase === "reasoning" ? "AI 正在思考…" : "润色中") },
            );
            if (signal.aborted || polishAbortRef.current !== controller) return;
            let polished = answer.trim();
            if (!polished) {
                toast.error("AI 润色返回为空，请重试", workbenchMessageOptions.error);
                return;
            }
            // 还原内部节点引用令牌，若模型遗漏则自动补回开头，避免丢失 @ 引用。
            const missingRefs: string[] = [];
            refTokens.forEach((rawToken, idx) => {
                const placeholder = `[[REF_${idx + 1}]]`;
                if (polished.includes(placeholder)) polished = polished.split(placeholder).join(rawToken);
                else missingRefs.push(rawToken);
            });
            if (missingRefs.length) polished = `${missingRefs.join(" ")} ${polished}`;
            setPolishUndoPrompt(rawPrompt);
            updatePrompt(polished, true);
        } catch (error) {
            if (!controller.signal.aborted && !isNodeGenerationStopped(error)) report(error);
        } finally {
            if (polishAbortRef.current === controller) {
                polishAbortRef.current = null;
                setIsPolishing(false);
            }
        }
    };

    const submit = () => {
        const text = prompt;
        if (!canSubmit || isBusy || isPolishing) return;
        setPolishUndoPrompt(null);
        void onGenerate(text).catch((error) => {
            if (!isNodeGenerationStopped(error)) report(error);
        });
    };

    const showPolishBar = canPolishMode && (hasTypedPrompt || isPolishing);
    const polishBar = showPolishBar ? (
        <div className="flex h-7 items-center justify-end gap-1 px-1">
            {polishUndoPrompt !== null && !isPolishing ? (
                <button
                    type="button"
                    className="inline-flex h-7 items-center gap-1 rounded-full bg-transparent px-2 text-xs font-medium transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                    style={{ color: theme.node.muted }}
                    onClick={() => updatePrompt(polishUndoPrompt)}
                    title="还原润色前的原文"
                >
                    <Undo2 className="size-3.5" />
                    <span>还原</span>
                </button>
            ) : null}
            <button
                type="button"
                disabled={isBusy}
                className="inline-flex h-7 items-center gap-1 rounded-full bg-transparent px-2.5 text-xs font-medium transition-colors hover:bg-black/5 disabled:pointer-events-none disabled:opacity-45 dark:hover:bg-white/10"
                style={{ color: theme.node.text }}
                onClick={() => void handlePolishPrompt()}
                title={isPolishing ? "点击取消润色" : "使用 AI 润色当前输入内容"}
            >
                {isPolishing ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                <span aria-live="polite">{isPolishing ? polishLabel : "AI 润色"}</span>
            </button>
        </div>
    ) : null;

    const openExpandedEditor = () => {
        setExpanded(true);
    };

    const promptPlaceholder = ({ "image": "描述要生成的图片内容", "video": "描述要生成的视频内容", "audio": "描述要生成的音频内容", "text": "请输入你想要生成的文本内容", "editImage": "请输入你想要把这张图修改成什么", "editText": "请输入你想要将本段文本修改成什么" } as Record<string, string>)[mode === "image" && hasImageContent ? "editImage" : mode === "text" && hasTextContent ? "editText" : mode];

    return (
        <div
            data-canvas-no-zoom
            className="rounded-2xl border p-3 shadow-2xl backdrop-blur"
            style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
        >
            <CanvasNodeReferenceBar nodeId={node.id} scope={ctx.scope} nodes={nodes} connectedNodes={connectedNodes} onDisconnect={onDisconnectReference} onStartSelection={onStartReferenceSelection} />
            {notice}
            <CanvasPromptChipInput
                value={prompt}
                references={mentionReferences}
                onChange={(value) => updatePrompt(value)}
                onSubmit={submit}
                className={`thin-scrollbar w-full cursor-text resize-none rounded-xl px-3 py-2 text-sm leading-5 outline-none ${showPolishBar ? "h-[132px]" : "h-40"}`}
                style={{ background: "transparent", color: theme.node.text }}
                placeholder={cloneMode ? "输入要用参考声音朗读的文案" : promptPlaceholder}
            />
            {polishBar}

            <div className="mt-2 flex min-w-0 items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                    <Tooltip><TooltipTrigger asChild>
                        <Button type="button" variant="ghost" size="icon-sm" className="shrink-0 rounded-full" style={{ color: theme.node.text }} onClick={openExpandedEditor} aria-label="放大编辑"><Maximize2 className="size-3.5" /></Button>
                    </TooltipTrigger><TooltipContent>放大编辑</TooltipContent></Tooltip>
                    <CanvasPromptLibrary onSelect={(value) => updatePrompt(value)} />
                    {mode === "image" ? (
                        <>
                            <ModelPicker config={config} value={config.model} imageCount={getGenerationCount(config.count)} onChange={(model) => onConfigChange(node.id, { model })} capability="image" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasImageSettingsPopover
                                config={config}
                                fixedRatio={fixedRatio}
                                placement="topLeft"
                                buttonClassName="!h-10 !max-w-[170px] !justify-start !rounded-full !px-3"
                                onConfigChange={(key, value) => onConfigChange(node.id, key === "count" ? { count: Number(value) || 1 } : { [key]: value })}
                                onMissingConfig={() => openConfigDialog(true)}
                                onOpenChange={onImageSettingsOpenChange}
                            />
                        </>
                    ) : mode === "video" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="video" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasVideoSettingsPopover config={config} buttonClassName="!h-10 !max-w-[220px] !justify-start !rounded-full !px-3" onConfigChange={(key, value) => onConfigChange(node.id, videoConfigPatch(key, value))} />
                        </>
                    ) : mode === "audio" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model, ...(model !== config.model && (officialVoices(model) || officialVoices(config.model)) ? { audioVoice: "" } : {}) })} capability="audio" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasAudioSettingsPopover
                                config={cloneMode ? { ...config, audioInstructions: node.metadata?.audioCloneInstructions ?? defaultAudioCloneInstructions } : config}
                                cloneMode={cloneMode}
                                buttonClassName="!h-10 !max-w-[170px] !justify-start !rounded-full !px-3"
                                onConfigChange={(key, value) => onConfigChange(node.id, audioConfigPatch(key, value, Boolean(cloneMode)))}
                            />
                        </>
                    ) : (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="text" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasTextSettingsPopover config={config} count={node.metadata?.textCount || 1} onConfigChange={(_, value) => onConfigChange(node.id, { reasoningEffort: value })} onCountChange={(textCount) => onConfigChange(node.id, { textCount })} />
                        </>
                    )}
                </div>
                <Button
                    type="button" variant={canStop ? "destructive" : isBusy ? "secondary" : "default"}
                    className="h-10 min-w-16 shrink-0 rounded-full px-3"
                    disabled={isBusy ? !canStop : !canSubmit || isPolishing}
                    title={isBusy && !canStop ? "其他设备正在生成中" : undefined}
                    onClick={() => (canStop ? void ctx.commands.execute(nodeStop, { nodeId: node.id, confirm: true }, { scope: ctx.scope }).catch(report) : submit())}
                    aria-label={canStop ? "停止生成" : isBusy ? "其他设备正在生成中" : "生成"}
                >
                    <span className="flex items-center gap-1.5">
                        {canStop ? (
                            <>
                                <LoaderCircle className="size-4 animate-spin" />
                                <Square className="size-3.5 fill-current" />
                                <span className="text-xs font-medium">停止</span>
                            </>
                        ) : isBusy ? (
                            <>
                                <LoaderCircle className="size-4 animate-spin" />
                                <span className="text-xs font-medium">生成中</span>
                            </>
                        ) : (
                            <ArrowUp className="size-4" />
                        )}
                    </span>
                </Button>
            </div>
            <CanvasDialog title="编辑提示词" open={expanded} width={760} onClose={() => setExpanded(false)}>
                <div data-canvas-no-zoom className="pt-2" onWheelCapture={(event) => event.stopPropagation()}>
                    <CanvasNodeReferenceBar nodeId={node.id} scope={ctx.scope} nodes={nodes} connectedNodes={connectedNodes} onDisconnect={onDisconnectReference} onStartSelection={(nodeId) => { setExpanded(false); onStartReferenceSelection?.(nodeId); }} />
                    {notice}
                    <CanvasPromptChipInput
                        value={prompt}
                        references={mentionReferences}
                        onChange={(value) => updatePrompt(value)}
                        className="thin-scrollbar h-[52dvh] min-h-80 w-full cursor-text overflow-y-auto rounded-xl border p-4 text-[15px] leading-6 outline-none"
                        style={{ background: "transparent", borderColor: theme.toolbar.border, color: theme.node.text }}
                        placeholder={cloneMode ? "输入要用参考声音朗读的文案" : promptPlaceholder}
                    />
                    {polishBar ? <div className="mt-2">{polishBar}</div> : null}
                </div>
            </CanvasDialog>
        </div>
    );
}

function buildNodeConfig(globalConfig: AiConfig, node: ReadonlyCanvasNode, mode: CanvasNodeGenerationMode): AiConfig {
    return {
        ...globalConfig,
        model: resolveModelForCapability(globalConfig, node.metadata?.model, mode),
        reasoningEffort: node.metadata?.reasoningEffort || globalConfig.reasoningEffort || defaultConfig.reasoningEffort,
        quality: node.metadata?.quality || globalConfig.quality || defaultConfig.quality,
        size: node.metadata?.size || (mode === "video" ? globalConfig.videoSize : globalConfig.size) || defaultConfig.size,
        videoSize: node.metadata?.size || globalConfig.videoSize || defaultConfig.videoSize,
        background: node.metadata?.background ?? globalConfig.background ?? defaultConfig.background,
        videoSeconds: node.metadata?.seconds || globalConfig.videoSeconds || defaultConfig.videoSeconds,
        vquality: node.metadata?.vquality || globalConfig.vquality || defaultConfig.vquality,
        videoGenerateAudio: node.metadata?.generateAudio || globalConfig.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node.metadata?.watermark || globalConfig.videoWatermark || defaultConfig.videoWatermark,
        videoMode: node.metadata?.videoMode || globalConfig.videoMode || defaultConfig.videoMode,
        audioVoice: node.metadata?.audioVoice ?? "",
        audioFormat: node.metadata?.audioFormat || globalConfig.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node.metadata?.audioSpeed || globalConfig.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node.metadata?.audioInstructions || globalConfig.audioInstructions || defaultConfig.audioInstructions,
        count: String(node.metadata?.count || (mode === "image" ? globalConfig.canvasImageCount || globalConfig.count : globalConfig.count) || defaultConfig.count),
    };
}

function videoConfigPatch(key: keyof AiConfig, value: string) {
    if (key === "videoSize") return { size: value };
    if (key === "videoSeconds") return { seconds: value };
    if (key === "videoGenerateAudio") return { generateAudio: value };
    if (key === "videoWatermark") return { watermark: value };
    if (key === "videoMode") return { videoMode: value };
    return { [key]: value };
}

function audioConfigPatch(key: CanvasAudioSettingKey, value: string, cloning: boolean) {
    if (key === "audioVoice") return { audioVoice: value };
    if (key === "audioFormat") return { audioFormat: value };
    if (key === "audioSpeed") return { audioSpeed: value };
    return cloning ? { audioCloneInstructions: value } : { audioInstructions: value };
}

function buildPolishSystemPrompt(mode: "image" | "video" | "audio", options: { hasImageContent: boolean; cloneMode?: string }) {
    const common = "要求：1. 只输出润色后的最终文本，不要解释、不加引号或标题前缀；2. 保持原意与输入语种；3. 如原文包含 [[REF_1]] 等占位符，必须原样保留在合理位置。";
    if (mode === "image") {
        if (options.hasImageContent) {
            return `你是专业的 AI 图像编辑提示词润色助手。请将用户的简短改图描述润色为清晰、具体、可直接执行的改图提示词，明确需要修改的细节、光影、质感、色彩与风格，并保持主体与未提及区域自然一致。${common}`;
        }
        return `你是专业的 AI 绘画提示词润色助手。请将用户的简短画面描述润色为富有表现力、可直接用于生图模型的完整提示词，自然补充主体细节、构图、光线、色彩、材质质感、镜头视角与画面氛围，避免堆砌无意义词藻。${common}`;
    }
    if (mode === "video") {
        return `你是专业的 AI 视频生成提示词润色助手。请将用户的简短描述润色为画面感强、可直接用于视频生成模型的分镜级提示词，自然补充主体动作变化、运镜方式（如推拉摇移或跟拍）、光影氛围、场景层次与节奏感。${common}`;
    }
    if (options.cloneMode) {
        return `你是专业的配音与口播文案润色助手。请将用户输入的朗读文案润色得更加自然顺口、节奏流畅、富有情感起伏与恰当标点停顿，适合直接进行语音合成朗读，不添加旁白注释或舞台指示。${common}`;
    }
    return `你是专业的音频与配音文本润色助手。如果用户输入的是待朗读文案，请优化口语流畅度、情绪节奏与标点停顿使其更适合直接朗读；如果用户输入的是音效或音乐描述，请补充音色质感、节奏、氛围与空间感。不添加额外说明。${common}`;
}
