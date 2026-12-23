import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Download, FileUp, Film, LayoutTemplate, LoaderCircle, PenTool, Plus, ShoppingBag, Sparkles, UserRound } from "lucide-react";
import { toast } from "sonner";

import { BUILTIN_SCENE_TEMPLATES, type CanvasSceneTemplate, type SceneTemplateCategory } from "@infinite-canvas/shared/canvas/templates";
import { ArchivePublishError, importProjectArchive } from "@workbench/lib/canvas/work-archive";
import { createProjectFromTemplate } from "@workbench/lib/canvas/template-actions";
import { CanvasDeleteProjectsDialog } from "@workbench/components/canvas/canvas-delete-projects-dialog";
import { CanvasProjectCard } from "@workbench/components/canvas/canvas-project-card";
import { getLanSyncStatus, subscribeLanSyncStatus } from "@workbench/services/storage/lan-sync";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@workbench/stores/canvas/use-canvas-ui-store";
import { useProjectExport } from "@workbench/hooks/use-project-export";
import { useCanvasProjectActions } from "@workbench/hooks/use-canvas-project-actions";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import "./canvas-library.css";

export default function CanvasPage() {
    const exportProjects = useProjectExport();

    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const { scope, createProject, creating } = useCanvasProjectActions(`canvas-library:${searchParams.toString()}`);
    const inputRef = useRef<HTMLInputElement>(null);
    const autoOpenRef = useRef<ScopeBinding | null>(null);
    const [failedAutoScope, setFailedAutoScope] = useState<ScopeBinding | null>(null);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const projects = useCanvasStore((state) => state.projects);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const syncStatus = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const [spaceFilter, setSpaceFilter] = useState<"all" | "personal" | "shared">("all");
    const [applyingTemplateId, setApplyingTemplateId] = useState<string | null>(null);
    const [templatesExpanded, setTemplatesExpanded] = useState(true);

    const sharedProjectLabels = useMemo(() => {
        const names = new Map((syncStatus.cloudWorkspaces ?? []).map((ws) => [ws.id, ws.name]));
        const map = new Map<string, string>();
        for (const [scope, ids] of Object.entries(syncStatus.cloudSharedProjects ?? {})) {
            const workspaceId = scope.split(":")[1] ?? "";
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
        if (spaceFilter === "all") return projects;
        return projects.filter((project) => (spaceFilter === "shared") === sharedProjectLabels.has(project.id));
    }, [projects, sharedProjectLabels, spaceFilter]);
    const selected = new Set(selectedIds);
    const selectedProjects = visibleProjects.filter((project) => selected.has(project.id));

    const mode = searchParams.get("mode");
    const agentMode = mode === "new" || mode === "recent" || mode === "choose";
    const agentQuery = agentMode ? `?${searchParams.toString()}` : "";
    const createAndEnter = useCallback(async () => {
        if (!scope || scope.signal.aborted) return;
        const query = agentQuery;
        const id = await createProject(`画布 ${useCanvasStore.getState().projects.length + 1}`);
        if (id && !scope.signal.aborted) navigate(`/canvas/${id}${query}`);
    }, [agentQuery, createProject, navigate, scope]);
    const createFromTemplate = useCallback(async (template: CanvasSceneTemplate) => {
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
            const id = recent ?? await createProject(`画布 ${useCanvasStore.getState().projects.length + 1}`);
            if (scope.signal.aborted) return;
            if (id) navigate(`/canvas/${id}${query}`);
            else setFailedAutoScope(scope);
        });
    }, [agentQuery, createProject, hydrated, mode, navigate, projects, scope]);

    if (hydrated && (mode === "new" || mode === "recent") && (!scope || failedAutoScope !== scope)) return <main className="flex h-full items-center justify-center bg-background text-sm text-stone-500">正在打开画布...</main>;

    return (
        <main className="canvas-library generation-workspace-controls h-full overflow-auto bg-background text-stone-950 dark:text-stone-100">
            <div className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-6 py-10">
                <header className="flex flex-wrap items-end justify-between gap-4 border-b border-stone-200 pb-6 dark:border-stone-800">
                    <div>
                        <p className="text-xs text-stone-500">画布库</p>
                        <h1 className="mt-3 text-3xl font-semibold">星序画布</h1>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        {selectedProjects.length ? (
                            <>
                                <Button variant="outline" disabled={!hydrated} onClick={() => void exportProjects(selectedProjects, `星序画布-${selectedProjects.length}`)}>
                                    <Download className="size-4" />导出选中
                                </Button>
                                <Button variant="outline" disabled={!hydrated} onClick={() => setDeleteIds(selectedProjects.map((project) => project.id))}>
                                    删除选中
                                </Button>
                            </>
                        ) : null}
                        {visibleProjects.length ? (
                            <Button variant="outline" disabled={!hydrated} onClick={() => setDeleteIds(visibleProjects.map((project) => project.id))}>
                                {spaceFilter !== "all" ? "删除当前列表" : "删除全部"}
                            </Button>
                        ) : null}
                        <Button variant="outline" disabled={!hydrated} onClick={() => inputRef.current?.click()}>
                            <FileUp className="size-4" />导入画布
                        </Button>
                        <Button disabled={!hydrated || creating} aria-busy={creating} onClick={createAndEnter}>
                            {creating ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}新建画布
                        </Button>
                    </div>
                </header>

                <section aria-labelledby="canvas-scene-templates" className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <LayoutTemplate className="size-4 text-muted-foreground" />
                            <h2 id="canvas-scene-templates" className="text-sm font-semibold">场景模板</h2>
                            <span className="text-xs text-muted-foreground">一键铺开完整节点与连线，替换素材即可运行</span>
                        </div>
                        {projects.length > 0 ? (
                            <button
                                type="button"
                                className="rounded-md px-2 py-1 text-xs text-muted-foreground transition hover:bg-accent hover:text-accent-foreground"
                                onClick={() => setTemplatesExpanded((open) => !open)}
                            >
                                {templatesExpanded ? "收起" : "展开"}
                            </button>
                        ) : null}
                    </div>
                    {(templatesExpanded || !projects.length) ? (
                        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
                            {BUILTIN_SCENE_TEMPLATES.map((template) => {
                                const busy = applyingTemplateId === template.id;
                                return (
                                    <button
                                        key={template.id}
                                        type="button"
                                        disabled={!hydrated || Boolean(applyingTemplateId)}
                                        aria-busy={busy}
                                        onClick={() => void createFromTemplate(template)}
                                        className="group flex flex-col rounded-xl border border-border/80 bg-card p-3.5 text-left transition hover:border-foreground/25 hover:bg-accent/40 disabled:opacity-60"
                                    >
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                                                <TemplateCategoryIcon category={template.category} />
                                                {template.category}
                                            </span>
                                            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">{template.badge}</span>
                                        </div>
                                        <div className="mt-2 flex items-center gap-1.5 text-sm font-semibold text-foreground">
                                            {busy ? <LoaderCircle className="size-3.5 shrink-0 animate-spin" /> : null}
                                            <span className="truncate">{template.title}</span>
                                        </div>
                                        <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">{template.summary}</p>
                                        <div className="mt-auto flex flex-wrap items-center gap-1 pt-3 text-[11px] text-muted-foreground/90">
                                            {template.flowSteps.map((step, index) => (
                                                <span key={step} className="inline-flex items-center gap-1">
                                                    {index > 0 ? <span className="opacity-45">→</span> : null}
                                                    <span className="rounded bg-muted/80 px-1.5 py-0.5">{step}</span>
                                                </span>
                                            ))}
                                        </div>
                                    </button>
                                );
                            })}
                        </div>
                    ) : null}
                </section>

                {!hydrated ? (
                    <section className="flex min-h-[360px] items-center justify-center border-y border-stone-200 text-sm text-stone-500 dark:border-stone-800">正在加载画布...</section>
                ) : projects.length ? (
                    <div className="space-y-4">
                        {(hasSharedProjects || spaceFilter !== "all") && (
                            <div className="flex flex-wrap items-center gap-2 text-sm">
                                {([
                                    ["all", "全部画布"],
                                    ["personal", "个人空间"],
                                    ["shared", "协作工作区"],
                                ] as const).map(([key, label]) => (
                                    <button
                                        key={key}
                                        type="button"
                                        onClick={() => {
                                            if (spaceFilter === key) return;
                                            useCanvasUiStore.setState({ selectedProjectIds: [] });
                                            setSpaceFilter(key);
                                        }}
                                        className={`rounded-md px-3 py-1 transition ${spaceFilter === key ? "bg-black/10 font-medium dark:bg-white/15" : "text-stone-500 hover:bg-black/5 dark:text-stone-400 dark:hover:bg-white/10"}`}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </div>
                        )}
                        {!visibleProjects.length && <p className="text-sm text-muted-foreground">当前空间暂无画布</p>}
                        <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
                            {visibleProjects.map((project) => (
                                <CanvasProjectCard
                                    key={project.id}
                                    project={project}
                                    sharedWorkspaceName={sharedProjectLabels.get(project.id)}
                                />
                            ))}
                        </div>
                    </div>
                ) : (
                    <section className="flex min-h-[360px] flex-col items-center justify-center border-y border-stone-200 text-center dark:border-stone-800">
                        <h2 className="text-xl font-medium">还没有画布</h2>
                        <p className="mt-3 text-sm text-stone-500">新建一个画布后，就可以独立保存节点、连线和画布外观。</p>
                        <Button disabled={creating} aria-busy={creating} className="mt-6" onClick={createAndEnter}>
                            {creating ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}新建画布
                        </Button>
                    </section>
                )}
            </div>

            <input ref={inputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importCanvas(event.target.files?.[0])} />
            <CanvasDeleteProjectsDialog sharedProjectLabels={sharedProjectLabels} />
        </main>
    );
}

function TemplateCategoryIcon({ category }: { category: SceneTemplateCategory }) {
    if (category === "电商视觉") return <ShoppingBag className="size-3.5" />;
    if (category === "短片分镜") return <Film className="size-3.5" />;
    if (category === "角色设计") return <UserRound className="size-3.5" />;
    if (category === "创意涂鸦") return <PenTool className="size-3.5" />;
    return <Sparkles className="size-3.5" />;
}
