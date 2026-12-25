import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, Download, LayoutGrid, LayoutTemplate, LoaderCircle, Pencil, Sparkles, Trash2, Users, X } from "lucide-react";
import { SaveTemplateDialog } from "./save-template-dialog";
import { useLocation } from "react-router-dom";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";

import { useCanvasStore, type CanvasProject } from "@workbench/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@workbench/stores/canvas/use-canvas-ui-store";
import { useProjectExport } from "@workbench/hooks/use-project-export";
import { useCanvasProjectActions } from "@workbench/hooks/use-canvas-project-actions";
import { WorkStatusIndicator } from "@workbench/components/layout/work-status-indicator";
import { useWorkStatus } from "@workbench/stores/use-work-status-store";
import { useOpenCanvas } from "@workbench/hooks/use-open-canvas";
import { getImagePreviewRevision, loadImagePreview, previewUrlFor, subscribeImagePreviews } from "@workbench/services/image-storage";

const NODE_DOT_COLOR: Record<string, string> = {
    [CanvasNodeType.Image]: "#10b981",
    [CanvasNodeType.Sketch]: "#3b82f6",
    [CanvasNodeType.Video]: "#f97316",
    [CanvasNodeType.Audio]: "#a855f7",
    [CanvasNodeType.Text]: "#78716c",
    [CanvasNodeType.Group]: "#94a3b8",
};

export function CanvasProjectCard({
    project,
    sharedWorkspaceName,
    selectMode = false,
}: {
    project: CanvasProject;
    sharedWorkspaceName?: string;
    selectMode?: boolean;
}) {
    const exportProjects = useProjectExport();
    const [savingTemplate, setSavingTemplate] = useState(false);
    const { search } = useLocation();
    const { openingId, openCanvas } = useOpenCanvas();
    const opening = openingId === project.id;
    const { scope, renameProject } = useCanvasProjectActions(`project-card:${project.id}`);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const editingId = useCanvasUiStore((state) => state.editingProjectId);
    const editingTitle = useCanvasUiStore((state) => state.editingProjectTitle);
    const startEditing = useCanvasUiStore((state) => state.startEditingProject);
    const setEditingTitle = useCanvasUiStore((state) => state.setEditingProjectTitle);
    const stopEditing = useCanvasUiStore((state) => state.stopEditingProject);
    const toggleSelected = useCanvasUiStore((state) => state.toggleSelectedProjectId);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const deletionStatus = useCanvasStore((state) => state.projectDeletions[project.id]);
    const workStatus = useWorkStatus("canvas", project.id);
    const editing = editingId === project.id && !deletionStatus;
    const titleEdit = useRef<{ title: string; pending: boolean } | null>(editing ? { title: editingTitle, pending: false } : null);
    const selected = selectedIds.includes(project.id);
    const hasGuidedTemplate = useMemo(
        () => project.nodes.some((node) => Boolean(node.metadata?.templateStep)),
        [project.nodes],
    );

    const previewKeys = useMemo(() => {
        const keys: string[] = [];
        for (const node of project.nodes) {
            if (node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Sketch) continue;
            const key = node.metadata?.storageKey;
            if (key && !keys.includes(key)) keys.push(key);
            if (keys.length >= 3) break;
        }
        return keys;
    }, [project.nodes]);

    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    useEffect(() => {
        for (const key of previewKeys) void loadImagePreview(key);
    }, [previewKeys]);
    const previewUrls = previewKeys.map((key) => previewUrlFor(key)).filter((url): url is string => Boolean(url));

    const open = () => openCanvas(project.id, search);
    const handleCardClick = () => {
        if (editing) return;
        if (selectMode) {
            toggleSelected(project.id, !selected);
            return;
        }
        open();
    };
    const beginTitleEditing = () => {
        titleEdit.current = { title: project.title, pending: false };
        startEditing(project.id, project.title);
    };
    const changeTitle = (title: string) => {
        titleEdit.current = { title, pending: false };
        setEditingTitle(title);
    };
    const cancelTitleEditing = () => {
        titleEdit.current = null;
        stopEditing();
    };
    const saveTitle = async () => {
        const record = titleEdit.current;
        if (!record || record.pending || useCanvasUiStore.getState().editingProjectId !== project.id) return;
        record.pending = true;
        const saved = await renameProject(project.id, record.title);
        if (titleEdit.current !== record || scope?.signal.aborted) return;
        record.pending = false;
        const current = useCanvasUiStore.getState();
        if (saved && current.editingProjectId === project.id && current.editingProjectTitle === record.title) {
            titleEdit.current = null;
            stopEditing();
        }
    };

    const statusLine = opening
        ? "正在打开画布…"
        : deletionStatus === "pending"
            ? "正在删除画布…"
            : deletionStatus === "error"
                ? "删除未完成，请重试"
                : `${project.nodes.length} 节点 · ${project.connections.length} 连线`;

    const updatedLabel = new Date(project.updatedAt).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
    });

    return (
        <article
            onClick={handleCardClick}
            className={cn(
                "group relative flex cursor-pointer flex-col overflow-hidden rounded-2xl border bg-card text-card-foreground transition-all duration-200",
                selected
                    ? "border-destructive/65 ring-2 ring-destructive/20 shadow-sm"
                    : "border-border/75 shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-[0_10px_28px_rgba(0,0,0,0.06)] dark:hover:shadow-[0_12px_30px_rgba(0,0,0,0.32)]",
            )}
        >
            {/* 顶部可视化缩略图舞台：优先展示图片/草图拼贴，否则渲染实时节点拓扑缩略图 */}
            <div className="relative aspect-[16/9] w-full overflow-hidden border-b border-border/60 bg-muted/35 bg-[radial-gradient(color-mix(in_srgb,currentColor_13%,transparent)_1px,transparent_1px)] [background-size:12px_12px]">
                {previewUrls.length > 0 ? (
                    <ProjectImageCollage urls={previewUrls} title={project.title} />
                ) : project.nodes.length > 0 ? (
                    <ProjectGraphPreview project={project} />
                ) : (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-muted-foreground/55">
                        <div className="grid size-9 place-items-center rounded-xl border border-dashed border-border/80 bg-background/60">
                            <LayoutGrid className="size-4" />
                        </div>
                        <span className="text-[11px]">空白画布</span>
                    </div>
                )}

                {/* 左上角选择按钮：选中态、批量选择态或悬停时显示 */}
                <button
                    type="button"
                    role="checkbox"
                    aria-checked={selected}
                    aria-label={`选择 ${project.title}`}
                    onClick={(event) => {
                        event.stopPropagation();
                        toggleSelected(project.id, !selected);
                    }}
                    className={cn(
                        "absolute left-2.5 top-2.5 z-10 grid size-6 place-items-center rounded-full border backdrop-blur-md transition",
                        selected
                            ? "border-destructive bg-destructive text-white opacity-100 shadow-sm"
                            : selectMode
                                ? "border-border bg-background/85 text-transparent opacity-100 hover:border-destructive/60"
                                : "border-border/80 bg-background/80 text-transparent opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-90 hover:border-destructive/60",
                    )}
                >
                    <Check className="size-3.5" />
                </button>

                {/* 右上角轻量状态标签 */}
                <div className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex max-w-[calc(100%-3.5rem)] flex-wrap justify-end gap-1">
                    {sharedWorkspaceName ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background/85 px-2 py-0.5 text-[11px] font-medium text-foreground shadow-xs backdrop-blur-md">
                            <Users className="size-3 text-muted-foreground" />
                            <span className="max-w-28 truncate">{sharedWorkspaceName}</span>
                        </span>
                    ) : null}
                    {hasGuidedTemplate ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background/85 px-2 py-0.5 text-[11px] font-medium text-foreground shadow-xs backdrop-blur-md">
                            <Sparkles className="size-3 text-primary" />
                            <span>引导中</span>
                        </span>
                    ) : null}
                </div>
            </div>

            {/* 底部信息与快捷操作区 */}
            <div className="flex flex-1 flex-col justify-between gap-2.5 p-3.5">
                {editing ? (
                    <div className="flex items-center gap-1.5" onClick={(event) => event.stopPropagation()}>
                        <Input
                            aria-label="画布名称"
                            value={editingTitle}
                            onChange={(event) => changeTitle(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" && !event.nativeEvent.isComposing) void saveTitle();
                                if (event.key === "Escape") cancelTitleEditing();
                            }}
                            autoFocus
                        />
                        <Button variant="ghost" size="icon-xs" onClick={() => void saveTitle()} aria-label="保存名称"><Check className="size-4" /></Button>
                        <Button variant="ghost" size="icon-xs" onClick={cancelTitleEditing} aria-label="取消重命名"><X className="size-4" /></Button>
                    </div>
                ) : (
                    <div className="flex items-center gap-1.5">
                        {opening ? <LoaderCircle aria-hidden className="size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin" /> : <WorkStatusIndicator status={workStatus} />}
                        <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight text-foreground">{project.title || "未命名画布"}</h2>
                    </div>
                )}

                <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 truncate text-xs text-muted-foreground">
                        <span className="tabular-nums">{statusLine}</span>
                        <span className="mx-1.5 opacity-45">·</span>
                        <span className="tabular-nums">{updatedLabel}</span>
                    </div>

                    {!editing ? (
                        <div
                            className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                            onClick={(event) => event.stopPropagation()}
                        >
                            <Button variant="ghost" size="icon-xs" disabled={Boolean(deletionStatus) || !project.nodes.length}
                                title="存为模板" aria-label="存为模板" onClick={() => setSavingTemplate(true)}>
                                <LayoutTemplate className="size-3.5" />
                            </Button>
                            {savingTemplate && <SaveTemplateDialog project={project} close={() => setSavingTemplate(false)} />}
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                disabled={Boolean(deletionStatus)}
                                onClick={() => void exportProjects([project], project.title || "画布")}
                                aria-label="导出"
                                title="导出画布"
                            >
                                <Download className="size-3.5" />
                            </Button>
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                disabled={Boolean(deletionStatus)}
                                onClick={beginTitleEditing}
                                aria-label="重命名"
                                title="重命名"
                            >
                                <Pencil className="size-3.5" />
                            </Button>
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                className="hover:text-destructive"
                                disabled={deletionStatus === "pending"}
                                aria-busy={deletionStatus === "pending"}
                                onClick={() => setDeleteIds([project.id])}
                                aria-label={deletionStatus === "error" ? "重试删除" : "删除"}
                                title={deletionStatus === "error" ? "重试删除" : "删除画布"}
                            >
                                {deletionStatus === "pending" ? <LoaderCircle className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                            </Button>
                        </div>
                    ) : null}
                </div>
            </div>
        </article>
    );
}

/** 有图片或涂鸦产出的画布展示干净的拼贴封面。 */
function ProjectImageCollage({ urls, title }: { urls: readonly string[]; title: string }) {
    if (urls.length === 1) {
        return <img src={urls[0]} alt={title} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />;
    }
    if (urls.length === 2) {
        return (
            <div className="grid h-full w-full grid-cols-2 gap-0.5 bg-background/60">
                {urls.map((url, index) => (
                    <img key={url} src={url} alt={`${title} ${index + 1}`} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
                ))}
            </div>
        );
    }
    return (
        <div className="grid h-full w-full grid-cols-[1.35fr_1fr] gap-0.5 bg-background/60">
            <img src={urls[0]} alt={`${title} 1`} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
            <div className="grid h-full grid-rows-2 gap-0.5">
                <img src={urls[1]} alt={`${title} 2`} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
                <img src={urls[2]} alt={`${title} 3`} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
            </div>
        </div>
    );
}

/** 暂无图片封面时，按画布真实节点坐标与连线绘制极简迷你拓扑图。 */
export function ProjectGraphPreview({ project }: { project: CanvasProject }) {
    const view = useMemo(() => {
        const width = 280;
        const height = 158;
        const pad = 22;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const node of project.nodes) {
            minX = Math.min(minX, node.position.x);
            minY = Math.min(minY, node.position.y);
            maxX = Math.max(maxX, node.position.x + node.width);
            maxY = Math.max(maxY, node.position.y + node.height);
        }
        const spanX = Math.max(1, maxX - minX);
        const spanY = Math.max(1, maxY - minY);
        const scale = Math.min((width - pad * 2) / spanX, (height - pad * 2) / spanY, 0.22);
        const offsetX = (width - spanX * scale) / 2 - minX * scale;
        const offsetY = (height - spanY * scale) / 2 - minY * scale;
        const rects = new Map<string, { id: string; type: string; x: number; y: number; w: number; h: number }>();
        for (const node of project.nodes) {
            rects.set(node.id, {
                id: node.id,
                type: node.type,
                x: node.position.x * scale + offsetX,
                y: node.position.y * scale + offsetY,
                w: Math.max(18, node.width * scale),
                h: Math.max(12, node.height * scale),
            });
        }
        const paths = project.connections.flatMap((edge) => {
            const from = rects.get(edge.fromNodeId);
            const to = rects.get(edge.toNodeId);
            if (!from || !to) return [];
            const x1 = from.x + from.w;
            const y1 = from.y + from.h / 2;
            const x2 = to.x;
            const y2 = to.y + to.h / 2;
            const dx = Math.max(12, Math.abs(x2 - x1) * 0.45);
            return [{ id: edge.id, d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}` }];
        });
        return { width, height, rects: [...rects.values()], paths };
    }, [project.connections, project.nodes]);

    return (
        <svg viewBox={`0 0 ${view.width} ${view.height}`} className="h-full w-full text-foreground" aria-hidden="true">
            {view.paths.map((edge) => (
                <path key={edge.id} d={edge.d} fill="none" stroke="currentColor" strokeOpacity={0.22} strokeWidth={1.35} />
            ))}
            {view.rects.map((rect) => {
                const isGroup = rect.type === CanvasNodeType.Group;
                const dot = NODE_DOT_COLOR[rect.type] ?? "#78716c";
                return (
                    <g key={rect.id}>
                        <rect
                            x={rect.x}
                            y={rect.y}
                            width={rect.w}
                            height={rect.h}
                            rx={Math.min(5, rect.h / 3)}
                            fill={isGroup ? "transparent" : "var(--card)"}
                            stroke="currentColor"
                            strokeOpacity={isGroup ? 0.2 : 0.16}
                            strokeDasharray={isGroup ? "3 2" : undefined}
                            strokeWidth={1}
                        />
                        {!isGroup ? (
                            <circle cx={rect.x + 6} cy={rect.y + 6} r={2.2} fill={dot} opacity={0.85} />
                        ) : null}
                    </g>
                );
            })}
        </svg>
    );
}
