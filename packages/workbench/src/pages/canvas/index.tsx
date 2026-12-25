import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import {
    ArrowUpRight,
    Bookmark,
    Check,
    ChevronDown,
    ChevronUp,
    Download,
    FileUp,
    Film,
    LayoutTemplate,
    ListChecks,
    LoaderCircle,
    PenTool,
    Plus,
    Search,
    ShoppingBag,
    Sparkles,
    Trash2,
    UserRound,
    X,
} from "lucide-react";
import { toast } from "sonner";

import { BUILTIN_SCENE_TEMPLATES, type CanvasSceneTemplate, type SceneTemplateCategory } from "@infinite-canvas/shared/canvas/templates";
import { ArchivePublishError, importProjectArchive } from "@workbench/lib/canvas/work-archive";
import { createProjectFromTemplate } from "@workbench/lib/canvas/template-actions";
import { CanvasDeleteProjectsDialog } from "@workbench/components/canvas/canvas-delete-projects-dialog";
import { CanvasProjectCard, ProjectGraphPreview } from "@workbench/components/canvas/canvas-project-card";
import { getNodeSpec } from "@workbench/constant/canvas";
import { ListEmpty } from "@workbench/components/ui/list-empty";
import { getLanSyncStatus, subscribeLanSyncStatus } from "@workbench/services/storage/lan-sync";
import { useCanvasProjects, useCanvasStore, type CanvasProject } from "@workbench/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@workbench/stores/canvas/use-canvas-ui-store";
import { useProjectExport } from "@workbench/hooks/use-project-export";
import { useCanvasProjectActions } from "@workbench/hooks/use-canvas-project-actions";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import "./canvas-library.css";

type CanvasSort = "updated" | "name" | "nodes";

const templateCard = "group flex min-h-40 min-w-0 w-full flex-col rounded-2xl border border-border/75 bg-card/90 p-3.5 text-left shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-all duration-200 hover:-translate-y-0.5 hover:border-foreground/20 hover:bg-card hover:shadow-[0_8px_24px_rgba(0,0,0,0.06)] focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 dark:hover:shadow-[0_10px_24px_rgba(0,0,0,0.28)]";

const TEMPLATE_ACCENT: Record<SceneTemplateCategory, { iconBg: string; iconColor: string }> = {
    "电商视觉": { iconBg: "bg-amber-500/12", iconColor: "text-amber-600 dark:text-amber-400" },
    "短片分镜": { iconBg: "bg-sky-500/12", iconColor: "text-sky-600 dark:text-sky-400" },
    "角色设计": { iconBg: "bg-violet-500/12", iconColor: "text-violet-600 dark:text-violet-400" },
    "社媒图文": { iconBg: "bg-rose-500/12", iconColor: "text-rose-600 dark:text-rose-400" },
    "创意涂鸦": { iconBg: "bg-emerald-500/12", iconColor: "text-emerald-600 dark:text-emerald-400" },
};

export default function CanvasPage() {
    const exportProjects = useProjectExport();

    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const { scope, createProject, creating } = useCanvasProjectActions(`canvas-library:${searchParams.toString()}`);
    const inputRef = useRef<HTMLInputElement>(null);
    const autoOpenRef = useRef<ScopeBinding | null>(null);
    const [failedAutoScope, setFailedAutoScope] = useState<ScopeBinding | null>(null);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const projects = useCanvasProjects();
    const templates = useCanvasProjects(true);
    const deleting = useCanvasStore(state => state.projectDeletions);
    const saves = useCanvasStore(state => state.saveStatus);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const toggleSelected = useCanvasUiStore(state => state.toggleSelectedProjectId);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const syncStatus = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);

    const [spaceFilter, setSpaceFilter] = useState<"all" | "personal" | "shared">("all");
    const [keyword, setKeyword] = useState("");
    const [sort, setSort] = useState<CanvasSort>("updated");
    const [selectMode, setSelectMode] = useState(false);
    const [applyingTemplateId, setApplyingTemplateId] = useState<string | null>(null);

    const sharedProjectLabels = useMemo(() => {
        const names = new Map((syncStatus.cloudWorkspaces ?? []).map((ws) => [ws.id, ws.name]));
        const map = new Map<string, string>();
        for (const [scopeKey, ids] of Object.entries(syncStatus.cloudSharedProjects ?? {})) {
            const workspaceId = scopeKey.split(":")[1] ?? "";
            const label = names.get(workspaceId) || "协作工作区";
            for (const id of ids) map.set(id, label);
        }
        return map;
    }, [syncStatus.cloudSharedProjects, syncStatus.cloudWorkspaces]);

    const hasSharedProjects = useMemo(
        () => projects.some((project) => sharedProjectLabels.has(project.id)),
        [projects, sharedProjectLabels],
    );

    const visibleProjects = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        const filtered = projects.filter((project) => {
            if (spaceFilter !== "all" && (spaceFilter === "shared") !== sharedProjectLabels.has(project.id)) return false;
            if (!query) return true;
            return (project.title || "未命名画布").toLowerCase().includes(query);
        });
        return [...filtered].sort((a, b) => {
            if (sort === "name") return (a.title || "").localeCompare(b.title || "", "zh-CN");
            if (sort === "nodes") return b.nodes.length - a.nodes.length || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
            return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
        });
    }, [keyword, projects, sharedProjectLabels, sort, spaceFilter]);

    const selected = new Set(selectedIds);
    const selectableTemplates = templates.filter(template => deleting[template.id] !== "pending");
    const selectedTemplates = selectableTemplates.filter(template => selected.has(template.id));
    const allTemplatesSelected = selectableTemplates.length > 0 && selectedTemplates.length === selectableTemplates.length;
    const selectedProjects = visibleProjects.filter((project) => selected.has(project.id));
    const allVisibleSelected = visibleProjects.length > 0 && visibleProjects.every((project) => selected.has(project.id));
    const showBatchBar = selectMode || selectedProjects.length > 0 || templates.some(template => selected.has(template.id));

    const exitSelectMode = () => {
        setSelectMode(false);
        useCanvasUiStore.setState({ selectedProjectIds: [] });
    };

    const toggleSelectAll = (items: CanvasProject[], allSelected: boolean) => {
        const next = new Set(selectedIds);
        for (const item of items) {
            if (allSelected) next.delete(item.id);
            else next.add(item.id);
        }
        useCanvasUiStore.setState({ selectedProjectIds: [...next] });
    };

    const mode = searchParams.get("mode");
    const agentMode = mode === "new" || mode === "recent" || mode === "choose";
    const agentQuery = agentMode ? `?${searchParams.toString()}` : "";
    const createAndEnter = useCallback(async () => {
        if (!scope || scope.signal.aborted) return;
        const query = agentQuery;
        const id = await createProject(`画布 ${projects.length + 1}`);
        if (id && !scope.signal.aborted) navigate(`/canvas/${id}${query}`);
    }, [agentQuery, createProject, navigate, scope, projects.length]);

    const createFromTemplate = useCallback(async (template: CanvasSceneTemplate | CanvasProject) => {
        if (!scope || scope.signal.aborted || applyingTemplateId) return;
        setApplyingTemplateId(template.id);
        try {
            const id = await createProjectFromTemplate(template);
            if (!scope.signal.aborted) navigate(`/canvas/${id}${agentQuery}`);
        } catch (error) {
            console.error("[canvas] apply template", error);
            if (!scope.signal.aborted) toast.error("暂时无法套用场景模板，请重试。", workbenchMessageOptions.error);
        } finally {
            if (!scope.signal.aborted) setApplyingTemplateId(null);
        }
    }, [agentQuery, applyingTemplateId, navigate, scope]);

    const importCanvas = async (file?: File) => {
        if (!file || !scope || scope.signal.aborted) return;
        try {
            const ids = await importProjectArchive(file, scope.signal);
            if (!scope.signal.aborted) toast.success(`已导入 ${ids.length} 个画布`, workbenchMessageOptions.success);
        } catch (error) {
            if (!scope.signal.aborted) toast.error(error instanceof ArchivePublishError ? error.message : "导入失败，请选择包含完整文件的画布作品包。", workbenchMessageOptions.error);
        } finally {
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    useEffect(() => {
        if (!hydrated || !scope || autoOpenRef.current === scope || (mode !== "new" && mode !== "recent")) return;
        autoOpenRef.current = scope;
        const recent = mode === "recent" ? projects[0]?.id : undefined;
        const query = agentQuery;
        void Promise.resolve().then(async () => {
            if (scope.signal.aborted) return;
            const id = recent ?? await createProject(`画布 ${projects.length + 1}`);
            if (scope.signal.aborted) return;
            if (id) navigate(`/canvas/${id}${query}`);
            else setFailedAutoScope(scope);
        });
    }, [agentQuery, createProject, hydrated, mode, navigate, projects, scope]);

    if (hydrated && (mode === "new" || mode === "recent") && (!scope || failedAutoScope !== scope)) {
        return <main className="flex h-full items-center justify-center bg-background text-sm text-muted-foreground">正在打开画布...</main>;
    }

    return (
        <main className="canvas-library generation-workspace-controls thin-scrollbar h-full overflow-y-auto bg-background bg-[radial-gradient(#e5e7eb_1px,transparent_1px)] [background-size:16px_16px] text-foreground dark:bg-[radial-gradient(rgba(245,245,244,.14)_1px,transparent_1px)]">
            <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-7 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
                {/* 两段式页头：与资产页、提示词中心保持一致视觉语言 */}
                <header className="space-y-4 border-b border-border/70 pb-5">
                    <div className="flex flex-wrap items-end justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-baseline gap-2.5">
                                <h1 className="m-0 text-2xl font-semibold tracking-tight text-foreground">画布库</h1>
                                {hydrated ? <span className="text-xs tabular-nums text-muted-foreground">{`共 ${projects.length} 个画布`}</span> : null}
                            </div>
                            <p className="m-0 text-xs text-muted-foreground">编排多模态 AI 节点工作流，或从引导式场景模板一步步快速出片</p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                            {projects.length > 0 || templates.length > 0 || selectMode ? (
                                <Button
                                    type="button"
                                    variant={showBatchBar ? "secondary" : "outline"}
                                    size="sm"
                                    className="h-9 rounded-[10px] px-3 text-xs"
                                    disabled={!hydrated}
                                    onClick={() => (showBatchBar ? exitSelectMode() : setSelectMode(true))}
                                >
                                    <ListChecks className="size-3.5" />
                                    {showBatchBar ? "退出选择" : "批量管理"}
                                </Button>
                            ) : null}
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="h-9 rounded-[10px] px-3 text-xs"
                                disabled={!hydrated}
                                onClick={() => inputRef.current?.click()}
                            >
                                <FileUp className="size-3.5" />导入画布
                            </Button>
                            <Button
                                type="button"
                                size="sm"
                                className="h-9 rounded-[10px] px-3.5 text-xs"
                                disabled={!hydrated || creating}
                                aria-busy={creating}
                                onClick={createAndEnter}
                            >
                                {creating ? <LoaderCircle className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}新建画布
                            </Button>
                        </div>
                    </div>

                    {/* 次行检索、空间筛选与排序栏 */}
                    {hydrated && projects.length > 0 ? (
                        <div className="flex flex-wrap items-center justify-between gap-2.5">
                            <div className="relative w-full sm:w-72 md:w-80">
                                <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                                <input
                                    type="search"
                                    value={keyword}
                                    onChange={(event) => setKeyword(event.target.value)}
                                    placeholder="搜索画布名称"
                                    aria-label="搜索画布名称"
                                    className="h-9 w-full rounded-[10px] border border-border/80 bg-card/85 pl-8 pr-8 text-xs text-foreground outline-none transition placeholder:text-muted-foreground/75 focus:border-foreground/35 focus:bg-card"
                                />
                                {keyword ? (
                                    <button
                                        type="button"
                                        aria-label="清空搜索"
                                        onClick={() => setKeyword("")}
                                        className="absolute right-2 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                                    >
                                        <X className="size-3.5" />
                                    </button>
                                ) : null}
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                                {(hasSharedProjects || spaceFilter !== "all") ? (
                                    <div className="inline-flex items-center rounded-[10px] border border-border/75 bg-card/70 p-0.5 text-xs">
                                        {([
                                            ["all", "全部"],
                                            ["personal", "个人空间"],
                                            ["shared", "协作工作区"],
                                        ] as const).map(([key, label]) => (
                                            <button
                                                key={key}
                                                type="button"
                                                onClick={() => {
                                                    if (spaceFilter === key) return;
                                                    useCanvasUiStore.setState({ selectedProjectIds: selectedTemplates.map(template => template.id) });
                                                    setSpaceFilter(key);
                                                }}
                                                className={cn(
                                                    "rounded-lg px-2.5 py-1 transition",
                                                    spaceFilter === key
                                                        ? "bg-foreground font-medium text-background shadow-xs"
                                                        : "text-muted-foreground hover:text-foreground",
                                                )}
                                            >
                                                {label}
                                            </button>
                                        ))}
                                    </div>
                                ) : null}

                                <Select value={sort} onValueChange={(value) => setSort(value as CanvasSort)}>
                                    <SelectTrigger size="sm" aria-label="排序方式" className="h-9 w-32 rounded-[10px] border-border/80 bg-card/85 text-xs">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="updated">最近更新</SelectItem>
                                        <SelectItem value="nodes">节点最多</SelectItem>
                                        <SelectItem value="name">名称排序</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                    ) : null}
                </header>

                {templates.length > 0 && (
                    <TemplateSection id="personal-templates" title="我的模板" hint={showBatchBar ? "点击卡片选择模板" : "选择模板新建画布"} icon={Bookmark}>
                        {showBatchBar && (
                            <div className="col-span-full flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-destructive/25 bg-destructive/[0.06] px-4 py-2.5 text-xs shadow-xs dark:bg-destructive/12">
                                <div className="flex flex-wrap items-center gap-2.5">
                                    <Button type="button" size="xs" variant="outline" className="bg-background/90" disabled={!selectableTemplates.length}
                                        onClick={() => toggleSelectAll(selectableTemplates, allTemplatesSelected)}>
                                        {allTemplatesSelected ? "取消全选模板" : "全选模板"}
                                    </Button>
                                    <span aria-live="polite" className={cn("inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium tabular-nums",
                                        selectedTemplates.length ? "bg-destructive/12 text-destructive" : "bg-background/70 text-muted-foreground")}>
                                        已选 {selectedTemplates.length} / {selectableTemplates.length} 个模板
                                    </span>
                                </div>
                                <Button type="button" size="xs" variant="destructive"
                                    disabled={!selectedTemplates.length} onClick={() => setDeleteIds(selectedTemplates.map(template => template.id), "template")}>
                                    <Trash2 className="size-3.5" />删除选中模板
                                </Button>
                            </div>
                        )}
                        {templates.map(template => {
                            const busy = applyingTemplateId === template.id;
                            const checked = selected.has(template.id);
                            const status = deleting[template.id] === "pending" ? "正在删除…" : deleting[template.id] === "error" ? "删除失败，请重试" : saves[template.id] === "error" ? "模板未保存" : "";
                            return <div key={template.id} className="group/personal relative min-w-0">
                                <button type="button" className={cn(templateCard, "h-full", checked && "border-destructive/65 ring-2 ring-destructive/20")}
                                    disabled={!hydrated || !!applyingTemplateId || deleting[template.id] === "pending" || (!showBatchBar && !!deleting[template.id])}
                                    aria-busy={busy} aria-pressed={showBatchBar ? checked : undefined}
                                    onClick={() => showBatchBar ? toggleSelected(template.id, !checked) : void createFromTemplate(template)}>
                                    <span className="flex w-full items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
                                        <span className="inline-flex items-center gap-1.5">
                                            {showBatchBar ? <span className={cn("grid size-6 place-items-center rounded-full border transition", checked ? "border-destructive bg-destructive text-white shadow-sm" : "border-border bg-background")}>
                                                {checked && <Check className="size-3.5" />}
                                            </span> : <span className="grid size-6 place-items-center rounded-lg bg-indigo-500/12 text-indigo-600 dark:text-indigo-400">
                                                <Bookmark className="size-3.5" />
                                            </span>}
                                            个人模板
                                        </span>
                                        <span className="inline-flex items-center gap-1 text-[11px]">
                                            <span className="rounded-full bg-muted/90 px-2 py-0.5">{template.nodes.length} 个节点</span>
                                            {!showBatchBar && <ArrowUpRight className="size-3.5 opacity-0 transition group-hover:opacity-80 group-focus-visible:opacity-80" />}
                                        </span>
                                    </span>
                                    <span className="mt-2.5 flex w-full items-center gap-1.5 text-sm font-semibold">
                                        {busy && <LoaderCircle className="size-3.5 shrink-0 animate-spin" />}
                                        <span className="truncate" title={template.title}>{template.title}</span>
                                    </span>
                                    <span className="mt-1 flex w-full items-center gap-2">
                                        <span className="line-clamp-2 min-w-0 flex-1 text-xs leading-5 text-muted-foreground">{nodeSummary(template)}</span>
                                        <span className="h-10 w-20 shrink-0"><ProjectGraphPreview project={template} /></span>
                                    </span>
                                    <span className={cn("mt-auto w-full truncate pr-8 pt-3 text-[11px] text-muted-foreground/80", status && "text-destructive")} role="status">
                                        {status || `${template.connections.length} 条连线 · ${new Date(template.updatedAt).toLocaleDateString("zh-CN")} 保存`}
                                    </span>
                                </button>
                                {!showBatchBar && <Button variant="ghost" size="icon-sm" className="absolute right-2 bottom-1.5 text-muted-foreground opacity-0 transition-opacity group-hover/personal:opacity-100 group-focus-within/personal:opacity-100 hover:text-destructive [@media(any-pointer:coarse)]:opacity-100"
                                    title="删除模板" aria-label={`删除模板 ${template.title}`} onClick={() => setDeleteIds([template.id], "template")} disabled={deleting[template.id] === "pending" || busy}>
                                    <Trash2 className="size-3.5" />
                                </Button>}
                            </div>;
                        })}
                    </TemplateSection>
                )}

                {/* 引导式场景模板精选区 */}
                <TemplateSection id="canvas-scene-templates" title="引导式场景模板" hint="点开即按步骤引导解锁，新手也能直接出大片" icon={LayoutTemplate} collapsible={projects.length > 0}>
                    {BUILTIN_SCENE_TEMPLATES.map((template) => {
                        const busy = applyingTemplateId === template.id;
                        const accent = TEMPLATE_ACCENT[template.category];
                        return (
                            <button
                                key={template.id}
                                type="button"
                                disabled={!hydrated || Boolean(applyingTemplateId)}
                                aria-busy={busy}
                                onClick={() => void createFromTemplate(template)}
                                className={templateCard}
                            >
                                <div className="flex items-center justify-between gap-2">
                                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                                        <span className={cn("grid size-6 place-items-center rounded-lg", accent.iconBg, accent.iconColor)}>
                                            <TemplateCategoryIcon category={template.category} />
                                        </span>
                                        <span>{template.category}</span>
                                    </span>
                                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                                        <span className="rounded-full bg-muted/90 px-2 py-0.5">{`${template.nodes.length} 步引导`}</span>
                                        <ArrowUpRight className="size-3.5 opacity-0 transition group-hover:opacity-80 group-focus-visible:opacity-80" />
                                    </span>
                                </div>
                                <div className="mt-2.5 flex items-center gap-1.5 text-sm font-semibold text-foreground">
                                    {busy ? <LoaderCircle className="size-3.5 shrink-0 animate-spin" /> : null}
                                    <span className="truncate">{template.title}</span>
                                </div>
                                <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">{template.summary}</p>
                                <div className="mt-auto truncate pt-3 text-[11px] text-muted-foreground/80">
                                    {template.flowSteps.join("  →  ")}
                                </div>
                            </button>
                        );
                    })}
                </TemplateSection>

                {/* 批量操作条：仅在选择模式或已勾选画布时展示 */}
                {showBatchBar && visibleProjects.length > 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-destructive/25 bg-destructive/[0.06] px-4 py-2.5 text-xs shadow-xs dark:bg-destructive/12">
                        <div className="flex flex-wrap items-center gap-2.5">
                            <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                className="bg-background/90"
                                onClick={() => toggleSelectAll(visibleProjects, allVisibleSelected)}
                            >
                                {allVisibleSelected ? "取消全选" : "全选当前列表"}
                            </Button>
                            <span
                                aria-live="polite"
                                className={cn(
                                    "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium tabular-nums",
                                    selectedProjects.length ? "bg-destructive/12 text-destructive" : "bg-background/70 text-muted-foreground",
                                )}
                            >
                                {`已选 ${selectedProjects.length} / ${visibleProjects.length} 个画布`}
                            </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                className="bg-background/90"
                                disabled={!selectedProjects.length}
                                onClick={() => void exportProjects(selectedProjects, `星序画布-${selectedProjects.length}`)}
                            >
                                <Download className="size-3.5" />导出选中
                            </Button>
                            <Button
                                type="button"
                                size="xs"
                                variant="destructive"
                                disabled={!selectedProjects.length}
                                onClick={() => setDeleteIds(selectedProjects.map((project) => project.id))}
                            >
                                <Trash2 className="size-3.5" />删除选中
                            </Button>
                            <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={exitSelectMode}
                            >
                                完成
                            </Button>
                        </div>
                    </div>
                ) : null}

                {/* 我的画布网格 */}
                <section aria-label="我的画布" className="min-w-0">
                    {!hydrated ? (
                        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                            {Array.from({ length: 8 }, (_, index) => (
                                <div key={index} className="overflow-hidden rounded-2xl border border-border/60 bg-card/70">
                                    <div className="aspect-[16/9] animate-pulse bg-muted/60" />
                                    <div className="space-y-2 p-3.5">
                                        <div className="h-4 w-2/3 animate-pulse rounded bg-muted/70" />
                                        <div className="h-3 w-1/2 animate-pulse rounded bg-muted/50" />
                                    </div>
                                </div>
                            ))}
                        </div>
                    ) : projects.length ? (
                        visibleProjects.length ? (
                            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                                {visibleProjects.map((project) => (
                                    <CanvasProjectCard
                                        key={project.id}
                                        project={project}
                                        sharedWorkspaceName={sharedProjectLabels.get(project.id)}
                                        selectMode={showBatchBar}
                                    />
                                ))}
                            </div>
                        ) : (
                            <ListEmpty className="py-20" text={keyword.trim() ? "没有找到匹配的画布" : "当前空间暂无画布"} />
                        )
                    ) : (
                        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border/80 bg-card/60 px-6 py-16 text-center">
                            <h2 className="text-base font-semibold text-foreground">还没有自己的画布</h2>
                            <p className="mt-1.5 max-w-md text-xs leading-5 text-muted-foreground">可直接从上方选择一套引导式场景模板体验，或新建空白画布自由编排节点与连线。</p>
                            <Button size="sm" disabled={creating} aria-busy={creating} className="mt-5 rounded-[10px]" onClick={createAndEnter}>
                                {creating ? <LoaderCircle className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}新建空白画布
                            </Button>
                        </div>
                    )}
                </section>
            </div>

            <input ref={inputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importCanvas(event.target.files?.[0])} />
            <CanvasDeleteProjectsDialog sharedProjectLabels={sharedProjectLabels} />
        </main>
    );
}

function nodeSummary(template: CanvasProject) {
    const counts = new Map<string, number>();
    for (const node of template.nodes) counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
    return [...counts].map(([type, count]) => `${getNodeSpec(type).title} × ${count}`).join(" · ");
}

function TemplateSection({ id, title, hint, icon: Icon, collapsible = true, children }: {
    id: string; title: string; hint: string; icon: typeof LayoutTemplate; collapsible?: boolean; children: ReactNode;
}) {
    const [expanded, setExpanded] = useState(true);
    return <section aria-labelledby={id} className="min-w-0 space-y-3">
        <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
                <Icon className="size-4 shrink-0 text-muted-foreground" />
                <h2 id={id} className="shrink-0 text-sm font-semibold text-foreground">{title}</h2>
                <span className="hidden truncate text-xs text-muted-foreground sm:inline">{hint}</span>
            </div>
            {collapsible && <button type="button" aria-expanded={expanded} aria-label={`${expanded ? "收起" : "展开"}${title}`}
                className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition hover:bg-accent hover:text-accent-foreground"
                onClick={() => setExpanded(open => !open)}>
                {expanded ? "收起" : "展开"}
                {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            </button>}
        </div>
        {(expanded || !collapsible) && <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">{children}</div>}
    </section>;
}

function TemplateCategoryIcon({ category }: { category: SceneTemplateCategory }) {
    if (category === "电商视觉") return <ShoppingBag className="size-3.5" />;
    if (category === "短片分镜") return <Film className="size-3.5" />;
    if (category === "角色设计") return <UserRound className="size-3.5" />;
    if (category === "创意涂鸦") return <PenTool className="size-3.5" />;
    return <Sparkles className="size-3.5" />;
}
