import { Suspense, createElement, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Film, FolderClock, Scissors, Trash2 } from "lucide-react";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { menus } from "@infinite-canvas/plugin-sdk/builtin";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import {
    VIDEO_EDIT_LIMITS,
    clampTransitionsForClips,
    computeVideoDraftDurationMs,
    createInitialVideoEditDraft,
    estimateVideoExportBytes,
    findDraftAiGeneratedProof,
    resolveVideoDraftOutputSize,
    type VideoEditDraft,
    type VideoEditingCapabilities,
    type VideoExportRequest,
} from "@infinite-canvas/shared/video-editor";
import { CanvasDialog } from "@workbench/components/canvas/canvas-dialog";
import { createEditorId, formatTimecode } from "@workbench/components/canvas/video-editor/format";
import { rasterizeSubtitlesToOverlays } from "@workbench/components/canvas/video-editor/subtitle-rasterizer";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { videoMetadata } from "@workbench/lib/canvas/canvas-node-factory";
import { fitNodeSize } from "@workbench/lib/canvas/canvas-node-size";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import { builtinPlugin } from "@workbench/lib/plugins/registry";
import { canvasAiContentId } from "@workbench/services/ai-media-provenance";
import { uploadMediaFile } from "@workbench/services/file-storage";
import { hasVideoEditor, videoEditor } from "@workbench/services/video-editor/runtime";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useThemeStore } from "@workbench/stores/use-theme-store";

// 全屏剪辑工作台按需懒加载，未打开时不增加画布首屏开销。
const VideoEditorModal = lazy(() =>
    import("@workbench/components/canvas/video-editor/video-editor-modal").then((m) => ({ default: m.VideoEditorModal })),
);

type ActiveExport = {
    jobId: string;
    projectId: string;
    progress: number;
    message: string;
};

/**
 * 画布视频节点独立剪辑接入：
 * - 在有可用视频的节点悬浮工具栏注入「剪辑」入口；
 * - 在扩展菜单提供项目级「视频剪辑草稿」管理与孤儿草稿清理入口；
 * - 负责远程素材准备、草稿自动保存、原片导出写回新视频节点与 AI 来源继承。
 */
export function useVideoEditor(session: CanvasSession) {
    const theme = canvasThemes[useThemeStore((s) => s.theme)];
    const project = useCanvasStore((s) => s.projects.find((item) => item.id === session.projectId));
    const [activeDraft, setActiveDraft] = useState<VideoEditDraft | null>(null);
    const [draftManagerOpen, setDraftManagerOpen] = useState(false);
    const [exporting, setExporting] = useState<ActiveExport | null>(null);
    const activeJobRef = useRef<{ jobId: string; projectId: string; cancelled: boolean } | null>(null);
    const openingRef = useRef(false);

    // 项目切换或卸载时中止进行中的导出并关闭剪辑器，清理未完成临时文件。
    useEffect(() => {
        const abort = () => {
            const running = activeJobRef.current;
            if (running && hasVideoEditor()) {
                running.cancelled = true;
                activeJobRef.current = null;
                void videoEditor.cancelJob(running.jobId).catch(() => {});
            }
            setExporting(null);
            setActiveDraft(null);
            setDraftManagerOpen(false);
        };
        session.signal.addEventListener("abort", abort, { once: true });
        return () => {
            session.signal.removeEventListener("abort", abort);
            abort();
        };
    }, [session]);

    const saveDraftToProject = useCallback((nextDraft: VideoEditDraft) => {
        const current = useCanvasStore.getState().openProject(session.projectId);
        if (!current) return;
        const list = current.videoEditDrafts ?? [];
        const exists = list.some((item) => item.id === nextDraft.id);
        const updated = exists
            ? list.map((item) => (item.id === nextDraft.id ? nextDraft : item))
            : [nextDraft, ...list];
        useCanvasStore.getState().updateProject(session.projectId, { videoEditDrafts: updated });
    }, [session.projectId]);

    const deleteDraftFromProject = useCallback((draftId: string) => {
        const current = useCanvasStore.getState().openProject(session.projectId);
        if (!current) return;
        const remaining = (current.videoEditDrafts ?? []).filter((item) => item.id !== draftId);
        useCanvasStore.getState().updateProject(session.projectId, { videoEditDrafts: remaining });
        if (activeDraft?.id === draftId) setActiveDraft(null);
        toast.success("已删除剪辑草稿，未被引用的素材可在本地存储中清理。", workbenchMessageOptions.success);
    }, [activeDraft?.id, session.projectId]);

    const openEditorForNode = useCallback(async (nodeId: string) => {
        if (openingRef.current || session.signal.aborted) return;
        const currentProject = useCanvasStore.getState().openProject(session.projectId);
        const node = session.getSnapshot().nodes.find((item) => item.id === nodeId);
        if (!currentProject || !node || node.type !== CanvasNodeType.Video) return;

        // 优先恢复原节点或成片节点已关联的草稿。
        const boundDraftId = node.metadata?.videoEditDraftId;
        const existingDraft = (currentProject.videoEditDrafts ?? []).find(
            (item) => (boundDraftId && item.id === boundDraftId) || item.sourceNodeId === node.id,
        );
        if (existingDraft) {
            setActiveDraft(structuredClone(existingDraft));
            return;
        }

        const resource = readNodeResource(node, "render");
        if (!resource || resource.kind !== "video" || !(resource.storageKey || resource.url)) {
            toast.info("当前视频节点尚无可用的视频素材。", workbenchMessageOptions.info);
            return;
        }

        openingRef.current = true;
        try {
            let storageKey = resource.storageKey;
            let bytes = node.metadata?.bytes;
            let mimeType = node.metadata?.mimeType || "video/mp4";
            let width = node.metadata?.naturalWidth;
            let height = node.metadata?.naturalHeight;
            let durationMs = node.metadata?.durationMs;

            // 远程素材先按现有下载流程落盘，准备完成后进入离线剪辑。
            if (!storageKey && resource.url) {
                toast.info("正在将远程视频准备到本地，完成后可离线剪辑…", workbenchMessageOptions.info);
                const saved = await uploadMediaFile(resource.url, "video", session.signal);
                storageKey = saved.storageKey;
                bytes = saved.bytes;
                mimeType = saved.mimeType;
                width = saved.width ?? width;
                height = saved.height ?? height;
                durationMs = saved.durationMs ?? durationMs;
            }
            if (session.signal.aborted || !storageKey) return;

            if (hasVideoEditor() && (!durationMs || !width || !height)) {
                const probe = await videoEditor.probe(storageKey).catch(() => null);
                if (probe) {
                    width = probe.width || width;
                    height = probe.height || height;
                    durationMs = probe.durationMs || durationMs;
                    bytes = probe.bytes || bytes;
                }
            }
            if (session.signal.aborted) return;

            const aiId = canvasAiContentId(node, { kind: "video", storageKey, url: resource.url });
            const draft = createInitialVideoEditDraft({
                id: createEditorId("draft"),
                title: `${node.title || "视频"} 剪辑`,
                sourceNodeId: node.id,
                clipId: createEditorId("clip"),
                asset: {
                    id: createEditorId("asset"),
                    kind: "video",
                    storageKey,
                    name: node.title || "原始视频",
                    mimeType,
                    bytes,
                    durationMs: Math.max(VIDEO_EDIT_LIMITS.minClipDurationMs, Math.round(durationMs || 5000)),
                    width,
                    height,
                    aiGenerated: aiId ? { id: aiId, resource: `video:key:${storageKey}` } : node.metadata?.aiGenerated,
                },
            });
            saveDraftToProject(draft);
            // 将草稿标识绑定到源视频节点，便于下次直接恢复。
            session.transact([{
                type: "update_node",
                id: node.id,
                patch: { metadata: { ...node.metadata, videoEditDraftId: draft.id } },
            }], { source: { kind: "ui" } });
            setActiveDraft(draft);
        } catch (error) {
            if (!session.signal.aborted) {
                toast.error(error instanceof Error ? error.message : "准备视频剪辑素材失败", workbenchMessageOptions.error);
            }
        } finally {
            openingRef.current = false;
        }
    }, [saveDraftToProject, session]);

    const handleCancelExport = useCallback(async () => {
        const running = activeJobRef.current;
        if (!running) return;
        running.cancelled = true;
        activeJobRef.current = null;
        setExporting(null);
        if (hasVideoEditor()) {
            await videoEditor.cancelJob(running.jobId).catch(() => {});
        }
        toast.info("已取消视频生成，草稿与原始素材已保留。", workbenchMessageOptions.info);
    }, []);

    const handleExportDraft = useCallback(async (draftInput: VideoEditDraft, capabilities: VideoEditingCapabilities | null) => {
        if (!hasVideoEditor()) {
            toast.error("当前运行环境未初始化视频处理能力。", workbenchMessageOptions.error);
            return;
        }
        if (activeJobRef.current) {
            toast.info("当前已有视频正在生成，请等待完成或先取消。", workbenchMessageOptions.info);
            return;
        }

        // 对草稿取不可变快照，避免导出期间修改草稿造成竞态。
        const snapshot = structuredClone(draftInput);
        const totalDurationMs = computeVideoDraftDurationMs(snapshot);
        const outputSize = resolveVideoDraftOutputSize(snapshot);

        // 校验输出规格与设备能力。
        const caps = capabilities ?? await videoEditor.capabilities().catch(() => null);
        if (caps && !caps.available) {
            toast.error(caps.reason || "当前设备缺少可用的视频编码器，无法生成成片。", workbenchMessageOptions.error);
            return;
        }
        if (snapshot.output.resolution === "4k" && caps && !caps.supports4k) {
            toast.error(caps.reason || "当前设备不支持 4K 编码，请切换为 1080p 后重试。", workbenchMessageOptions.error);
            return;
        }
        if (caps?.maxDurationMs && totalDurationMs > caps.maxDurationMs) {
            toast.error(`当前端单次合成时长上限为 ${Math.round(caps.maxDurationMs / 60_000)} 分钟，请缩短片段或使用桌面端/平板客户端。`, workbenchMessageOptions.error);
            return;
        }

        const estimatedBytes = estimateVideoExportBytes(totalDurationMs, snapshot.output.resolution);
        const requiredBytes = estimatedBytes * VIDEO_EDIT_LIMITS.exportDiskMultiplier + VIDEO_EDIT_LIMITS.exportDiskReserveBytes;
        if (caps?.availableDiskBytes !== null && caps?.availableDiskBytes !== undefined && caps.availableDiskBytes > 0 && caps.availableDiskBytes < requiredBytes) {
            const needMb = Math.ceil(requiredBytes / (1024 * 1024));
            const freeMb = Math.floor(caps.availableDiskBytes / (1024 * 1024));
            toast.error(`剩余存储空间不足：导出预计至少需要 ${needMb} MB，当前可用 ${freeMb} MB。`, workbenchMessageOptions.error);
            return;
        }

        // 确保所有轨道引用素材均已落盘。
        const assetMap = new Map(snapshot.assets.map((asset) => [asset.id, asset]));
        const videoClips: VideoExportRequest["videoClips"] = [];
        for (const clip of snapshot.videoClips) {
            const asset = assetMap.get(clip.assetId);
            if (!asset?.storageKey) {
                toast.error("存在尚未下载到本地的原始视频素材，请先完成准备。", workbenchMessageOptions.error);
                return;
            }
            videoClips.push({
                storageKey: asset.storageKey,
                trimStartMs: clip.trimStartMs,
                trimEndMs: clip.trimEndMs,
                volume: clip.volume,
                muted: clip.muted,
            });
        }
        const audioClips: VideoExportRequest["audioClips"] = [];
        for (const clip of snapshot.audioClips) {
            const asset = assetMap.get(clip.assetId);
            if (!asset?.storageKey) continue;
            audioClips.push({
                storageKey: asset.storageKey,
                startMs: clip.startMs,
                trimStartMs: clip.trimStartMs,
                trimEndMs: clip.trimEndMs,
                volume: clip.volume,
                fadeInMs: clip.fadeInMs,
                fadeOutMs: clip.fadeOutMs,
            });
        }

        const clampedTransitions = clampTransitionsForClips(snapshot.videoClips, snapshot.transitions);
        const transitions: VideoExportRequest["transitions"] = [];
        for (let i = 0; i < snapshot.videoClips.length - 1; i++) {
            const tr = clampedTransitions.find(
                (t) => t.fromClipId === snapshot.videoClips[i].id && t.toClipId === snapshot.videoClips[i + 1].id,
            );
            transitions.push(tr ? { type: tr.type, durationMs: tr.durationMs } : null);
        }

        const subtitleOverlays = rasterizeSubtitlesToOverlays(snapshot.subtitles, outputSize.width, outputSize.height);
        const jobId = createEditorId("job");
        const request: VideoExportRequest = {
            jobId,
            title: snapshot.title || "剪辑成片",
            width: outputSize.width,
            height: outputSize.height,
            fps: snapshot.output.fps,
            fitMode: snapshot.output.fitMode,
            videoBitrate: snapshot.output.resolution === "4k" ? 24_000_000 : 10_000_000,
            estimatedBytes,
            videoClips,
            audioClips,
            transitions,
            subtitleOverlays,
        };

        const runState = { jobId, projectId: session.projectId, cancelled: false };
        activeJobRef.current = runState;
        setExporting({ jobId, projectId: session.projectId, progress: 0, message: "正在准备原始素材…" });

        try {
            await videoEditor.startExport(request);
            while (!runState.cancelled && !session.signal.aborted) {
                const status = await videoEditor.getJob(jobId);
                if (runState.cancelled || session.signal.aborted) return;
                setExporting({
                    jobId,
                    projectId: session.projectId,
                    progress: status.progress,
                    message: status.message || `正在生成 ${Math.round(status.progress * 100)}%`,
                });
                if (status.status === "completed") {
                    if (!status.outputKey) throw new Error("成片未生成有效的存储键");
                    const newNodeId = nanoid();
                    const graph = session.getSnapshot();
                    const sourceNode = snapshot.sourceNodeId ? graph.nodes.find((n) => n.id === snapshot.sourceNodeId) : undefined;
                    const finalWidth = status.width || outputSize.width;
                    const finalHeight = status.height || outputSize.height;
                    const nodeSize = fitNodeSize(finalWidth, finalHeight, 420, 420);
                    const baseX = sourceNode ? sourceNode.position.x + sourceNode.width + 96 : 160;
                    let baseY = sourceNode ? sourceNode.position.y + sourceNode.height / 2 - nodeSize.height / 2 : 160;
                    while (graph.nodes.some((item) => item.position.x < baseX + nodeSize.width && item.position.x + item.width > baseX && item.position.y < baseY + nodeSize.height && item.position.y + item.height > baseY)) {
                        baseY += nodeSize.height + 24;
                    }

                    // 只要草稿引用任一 AI 来源素材，成片视频节点即继承 AI 来源标识与导出限制。
                    const inheritedAi = findDraftAiGeneratedProof(snapshot);
                    const meta = videoMetadata(
                        {
                            storageKey: status.outputKey,
                            bytes: status.outputBytes,
                            mimeType: "video/mp4",
                            width: finalWidth,
                            height: finalHeight,
                            durationMs: status.durationMs || totalDurationMs,
                        },
                        inheritedAi ? newNodeId : undefined,
                    );

                    const childNode: CanvasNodeData = {
                        id: newNodeId,
                        type: CanvasNodeType.Video,
                        title: `${snapshot.title || "剪辑成片"} (${snapshot.output.resolution.toUpperCase()})`,
                        position: { x: baseX, y: baseY },
                        ...nodeSize,
                        metadata: {
                            ...meta,
                            videoEditDraftId: snapshot.id,
                            ...(sourceNode ? { videoEditSourceNodeId: sourceNode.id } : {}),
                        },
                    };

                    // 通过画布事务写入独立新视频节点，关联原节点并自动选中。
                    session.transact(
                        [
                            { type: "add_node", node: childNode },
                            ...(sourceNode ? [{ type: "connect_nodes" as const, connection: { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: childNode.id } }] : []),
                        ],
                        { selection: { nodeIds: [childNode.id], connectionId: null }, source: { kind: "ui" } },
                    );

                    // 保留历史成片记录到草稿中。
                    const updatedDraft: VideoEditDraft = {
                        ...snapshot,
                        exports: [
                            {
                                id: createEditorId("exp"),
                                nodeId: childNode.id,
                                storageKey: status.outputKey,
                                resolution: snapshot.output.resolution,
                                width: finalWidth,
                                height: finalHeight,
                                durationMs: status.durationMs || totalDurationMs,
                                bytes: status.outputBytes,
                                createdAt: new Date().toISOString(),
                            },
                            ...(snapshot.exports ?? []),
                        ],
                        updatedAt: new Date().toISOString(),
                    };
                    saveDraftToProject(updatedDraft);
                    setActiveDraft(null);
                    toast.success("已生成独立视频节点并选中。", workbenchMessageOptions.success);
                    return;
                }
                if (status.status === "failed") {
                    throw new Error(status.error || "视频合成失败");
                }
                if (status.status === "cancelled") {
                    return;
                }
                await new Promise((resolve) => window.setTimeout(resolve, 300));
            }
        } catch (error) {
            if (!runState.cancelled && !session.signal.aborted) {
                toast.error(error instanceof Error ? error.message : "视频生成失败", workbenchMessageOptions.error);
            }
        } finally {
            if (activeJobRef.current === runState) activeJobRef.current = null;
            setExporting(null);
        }
    }, [saveDraftToProject, session]);

    // 注入视频节点悬浮工具栏「剪辑」按钮，以及画布扩展菜单中的「视频剪辑草稿」管理入口。
    useLayoutEffect(() => {
        const disposeNodeToolbar = builtinPlugin.extensions.contribute(menus, {
            id: "builtin:video-editor-node-toolbar",
            value: {
                id: "builtin:video-editor-node-toolbar",
                locations: ["canvas.nodeToolbar"],
                transform: ({ ctx, canvas, target, items }) => {
                    if (target.location !== "canvas.nodeToolbar" || session.signal.aborted || canvas.projectId !== session.projectId) return items;
                    const node = canvas.getNodes().find((item) => item.id === target.nodeId);
                    if (!node || node.type !== CanvasNodeType.Video) return items;
                    const resource = readNodeResource(node, "render", ctx.scope);
                    if (resource?.kind !== "video" || !(resource.storageKey || resource.url)) return items;
                    const editItem = {
                        id: "builtin:video-edit",
                        type: "action" as const,
                        title: "剪辑",
                        tooltip: "打开独立视频剪辑工作台",
                        icon: createElement(Scissors),
                        run: () => { void openEditorForNode(node.id); },
                    };
                    const deleteIndex = items.findIndex((item) => item.id === "builtin:video-delete");
                    if (deleteIndex < 0) return [...items, editItem];
                    const next = [...items];
                    next.splice(deleteIndex + 1, 0, editItem);
                    return next;
                },
            },
        });

        const disposeExtensions = builtinPlugin.extensions.contribute(menus, {
            id: "builtin:video-editor-drafts-menu",
            value: {
                id: "builtin:video-editor-drafts-menu",
                locations: ["canvas.extensions"],
                transform: ({ canvas, target, items }) => {
                    if (target.location !== "canvas.extensions" || session.signal.aborted || canvas.projectId !== session.projectId) return items;
                    const drafts = useCanvasStore.getState().openProject(session.projectId)?.videoEditDrafts ?? [];
                    if (!drafts.length) return items;
                    return [
                        ...items,
                        {
                            id: "builtin:video-edit-drafts",
                            type: "action" as const,
                            title: `视频剪辑草稿 (${drafts.length})`,
                            icon: createElement(FolderClock),
                            run: () => setDraftManagerOpen(true),
                        },
                    ];
                },
            },
        });

        return () => {
            disposeNodeToolbar();
            disposeExtensions();
        };
    }, [openEditorForNode, session]);

    const drafts = project?.videoEditDrafts ?? [];
    const canvasNodes = session.getSnapshot().nodes;

    return (
        <>
            {activeDraft ? (
                <Suspense fallback={null}>
                    <VideoEditorModal
                        draft={activeDraft}
                        canvasNodes={canvasNodes}
                        exporting={exporting ? { progress: exporting.progress, message: exporting.message } : null}
                        onSaveDraft={saveDraftToProject}
                        onExportDraft={(draft, caps) => { void handleExportDraft(draft, caps); }}
                        onCancelExport={() => { void handleCancelExport(); }}
                        onClose={() => setActiveDraft(null)}
                    />
                </Suspense>
            ) : null}

            <CanvasDialog title="项目剪辑草稿" open={draftManagerOpen} onClose={() => setDraftManagerOpen(false)} width={520}>
                <div className="mt-2 space-y-2">
                    <p className="text-xs leading-relaxed" style={{ color: theme.node.muted }}>
                        删除原视频节点后，草稿仍会保留原始素材以便重新编辑。若不再需要可在此删除草稿以释放大视频引用。
                    </p>
                    <div className="thin-scrollbar max-h-80 space-y-1.5 overflow-y-auto pr-1">
                        {drafts.length === 0 ? (
                            <div className="py-8 text-center text-sm" style={{ color: theme.node.muted }}>当前项目暂无视频剪辑草稿。</div>
                        ) : drafts.map((item) => {
                            const hasLinkedNode = canvasNodes.some(
                                (n) => n.id === item.sourceNodeId || n.metadata?.videoEditDraftId === item.id,
                            );
                            return (
                                <div
                                    key={item.id}
                                    className="flex items-center gap-3 rounded-lg border px-3 py-2.5"
                                    style={{ borderColor: theme.node.stroke }}
                                >
                                    <Film className="size-4 shrink-0 opacity-65" />
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-2">
                                            <span className="truncate text-sm font-medium">{item.title || "未命名草稿"}</span>
                                            {!hasLinkedNode ? (
                                                <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px]" style={{ background: theme.toolbar.activeBg, color: theme.node.muted }}>
                                                    无关联节点
                                                </span>
                                            ) : null}
                                        </div>
                                        <div className="text-xs opacity-60 tabular-nums">
                                            {item.videoClips.length} 段素材 · {formatTimecode(computeVideoDraftDurationMs(item))} · 已生成 {item.exports?.length ?? 0} 个成片
                                        </div>
                                    </div>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="ghost"
                                        onClick={() => {
                                            setDraftManagerOpen(false);
                                            setActiveDraft(structuredClone(item));
                                        }}
                                    >
                                        编辑
                                    </Button>
                                    <button
                                        type="button"
                                        title="删除草稿"
                                        aria-label="删除草稿"
                                        onClick={() => deleteDraftFromProject(item.id)}
                                        className="grid size-8 place-items-center rounded-md text-red-500 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                                    >
                                        <Trash2 className="size-3.5" />
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                </div>
            </CanvasDialog>
        </>
    );
}
