import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useOpenCanvas } from "@workbench/hooks/use-open-canvas";
import { motion } from "motion/react";
import { Ellipsis, LayoutGrid, LoaderCircle, MessageSquare, PanelLeftClose, PanelLeftOpen, Plus, Puzzle } from "lucide-react";
import type { PluginLayoutProps } from "@infinite-canvas/plugin-sdk";
import { Dialog, DropdownMenu } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { deleteProjects, renameProject } from "@workbench/lib/canvas/project-actions";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { useCanvasProjects, useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useCreateSessionStore } from "@workbench/stores/use-create-session-store";
import { clearWorkOutcome, removeWork, useWorkStatusStore } from "@workbench/stores/use-work-status-store";
import { WorkStatusIndicator } from "./work-status-indicator";
import { canUseCanvas } from "@workbench/services/workbench-device";
import { useCreateAgentEnabled } from "@workbench/hooks/use-mobile-web";
import { getLanSyncStatus, isWorkspaceSyncInProgress, subscribeLanSyncStatus } from "@workbench/services/storage/lan-sync";
import { GuideBubblePopover, GuidePulseDot } from "@workbench/components/plugins/plugin-guide";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { usePluginGuideStore } from "@workbench/stores/use-plugin-guide-store";

const RECENT_LIMIT = 5;
const SIDEBAR_MOTION_MS = 260;
const SIDEBAR_MOTION_SECONDS = SIDEBAR_MOTION_MS / 1000;
const SIDEBAR_EASE = [0.22, 1, 0.36, 1] as const;

type HistoryList = "conversations" | "canvases";
type SidebarActionTarget = { kind: "session"; id: string; title: string } | { kind: "canvas"; id: string; title: string };

export function AppSidebar({ items, brand, collapsed = false, onToggle }: Pick<PluginLayoutProps, "items" | "brand"> & { collapsed?: boolean; onToggle: () => void }) {
    const canUseAgent = useCreateAgentEnabled();
    const showCanvases = canUseCanvas();
    const syncStatus = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const syncing = isWorkspaceSyncInProgress(syncStatus);
    const workspaceId = syncStatus.cloudActiveWorkspaceId;
    const workspaceKind = syncStatus.cloudWorkspace?.kind ?? syncStatus.cloudWorkspaces?.find(({ id }) => id === workspaceId)?.kind;
    const syncTarget = syncStatus.kind === "lan" ? syncStatus.address : workspaceId;
    const syncOnline = Boolean(syncStatus.kind && syncStatus.phase === "online");
    const syncsConversations = syncStatus.kind === "lan" || (syncStatus.kind === "cloud" && workspaceKind === "personal");
    const { pathname, search } = useLocation();
    const { openingId, openCanvas } = useOpenCanvas();
    const allSessions = useCreateSessionStore((state) => state.sessions);
    const sessions = canUseAgent ? allSessions : allSessions.filter((session) => !session.agent);
    const hydrated = useCreateSessionStore((state) => state.hydrated);
    const sessionsError = useCreateSessionStore((state) => state.loadError);
    const projects = useCanvasProjects();
    const projectsHydrated = useCanvasStore((state) => state.hydrated);
    const projectsError = useCanvasStore((state) => state.loadError);
    const workStatuses = useWorkStatusStore((state) => state.statuses);
    const discoverStep = usePluginGuideStore((state) => state.discoverStep);
    const launchTarget = usePluginGuideStore((state) => state.launchTarget);
    const openPluginsEntry = usePluginGuideStore((state) => state.openPluginsEntry);
    const dismissDiscover = usePluginGuideStore((state) => state.dismissDiscover);
    const clearLaunchTarget = usePluginGuideStore((state) => state.clearLaunchTarget);
    const isConfigOpen = useConfigStore((state) => state.isConfigOpen);
    const activeSession = new URLSearchParams(search).get("session");
    const navigate = useNavigate();
    const renameSession = useCreateSessionStore((state) => state.renameSession);
    const removeSession = useCreateSessionStore((state) => state.removeSession);
    const [renameTarget, setRenameTarget] = useState<SidebarActionTarget | null>(null);
    const [renameTitle, setRenameTitle] = useState("");
    const [deleteTarget, setDeleteTarget] = useState<SidebarActionTarget | null>(null);
    const [busy, setBusy] = useState(false);
    const initialSyncTarget = useRef<string | undefined>(undefined);
    const [readingHistory, setReadingHistory] = useState<HistoryList[]>([]);
    // 收起时先让宽度动画走完再切换成图标布局，避免文字和图标提前跳位。
    const [folded, setFolded] = useState(collapsed);

    useEffect(() => { void useCreateSessionStore.getState().load(); }, []);
    useLayoutEffect(() => {
        const completed = syncOnline && syncTarget !== undefined && initialSyncTarget.current === syncTarget;
        initialSyncTarget.current = syncing ? syncTarget : undefined;
        if (!completed) {
            setReadingHistory((current) => current.length ? [] : current);
            return;
        }

        // 首轮完成时，存储通知触发的列表读取可能仍在排队。空列表等本机读取结束后再显示空态。
        const pending: HistoryList[] = [];
        const conversations = useCreateSessionStore.getState();
        const canvases = useCanvasStore.getState();
        if (syncsConversations && !conversations.sessions.some((session) => canUseAgent || !session.agent)) pending.push("conversations");
        if (showCanvases && !canvases.projects.some(project => !project.sceneTemplate)) pending.push("canvases");
        setReadingHistory(pending);

        let active = true;
        for (const list of pending) {
            const read = list === "conversations" ? conversations.refresh() : canvases.load();
            void read.finally(() => {
                if (active) setReadingHistory((current) => current.filter((item) => item !== list));
            });
        }
        return () => { active = false; };
    }, [canUseAgent, showCanvases, syncOnline, syncing, syncTarget, syncsConversations]);
    useEffect(() => {
        if (!collapsed) {
            setFolded(false);
            return;
        }
        const timer = window.setTimeout(() => setFolded(true), SIDEBAR_MOTION_MS);
        return () => window.clearTimeout(timer);
    }, [collapsed]);

    const syncingConversations = syncing && syncsConversations;
    const syncingCanvases = syncing;
    const readingConversations = readingHistory.includes("conversations");
    const readingCanvases = readingHistory.includes("canvases");

    const saveRename = async () => {
        const nextTitle = renameTitle.trim();
        if (!renameTarget || busy || !nextTitle) return;
        setBusy(true);
        try {
            if (renameTarget.kind === "session") {
                await renameSession(renameTarget.id, nextTitle);
                toast.success("对话已重命名", workbenchMessageOptions.success);
            } else {
                await renameProject(renameTarget.id, nextTitle);
                toast.success("画布已重命名", workbenchMessageOptions.success);
            }
            setRenameTarget(null);
        } catch (error) {
            console.error(`[sidebar] rename ${renameTarget.kind}`, error);
            toast.error(renameTarget.kind === "session" ? "对话未能重命名，请重试。" : "画布未能重命名，请重试。", workbenchMessageOptions.error);
        } finally {
            setBusy(false);
        }
    };
    const confirmRemove = async () => {
        if (!deleteTarget || busy) return;
        setBusy(true);
        try {
            if (deleteTarget.kind === "session") {
                await removeSession(deleteTarget.id);
                removeWork("session", deleteTarget.id);
                toast.success("对话已删除", workbenchMessageOptions.success);
                if (activeSession === deleteTarget.id) navigate("/");
            } else {
                await deleteProjects([deleteTarget.id]);
                removeWork("canvas", deleteTarget.id);
                toast.success("画布已删除", workbenchMessageOptions.success);
                if (pathname === `/canvas/${deleteTarget.id}` || pathname === `/canvas/${encodeURIComponent(deleteTarget.id)}`) navigate("/canvas");
            }
            setDeleteTarget(null);
        } catch (error) {
            console.error(`[sidebar] remove ${deleteTarget.kind}`, error);
            toast.error(deleteTarget.kind === "session" ? "对话未能删除，请重试。" : "画布未能删除，请重试。", workbenchMessageOptions.error);
        } finally {
            setBusy(false);
        }
    };

    const renderNavItem = (item: PluginLayoutProps["items"][number]) => {
        const isLaunchTarget = !isConfigOpen && launchTarget?.kind === "page" && launchTarget.pageId === item.id;
        const link = <Link key={item.id} to={item.to} aria-current={item.active ? "page" : undefined} aria-label={folded ? item.title : undefined} title={folded ? item.title : undefined}
            onClick={isLaunchTarget ? clearLaunchTarget : undefined}
            className={cn("relative flex h-10 min-w-0 items-center overflow-hidden rounded-lg text-sm text-muted-foreground transition-colors duration-200 hover:bg-foreground/[0.045] hover:text-foreground [&>span]:min-w-0 [&>span]:truncate [&>span]:transition-opacity [&>span]:duration-150 [&_svg]:size-4",
                folded ? "justify-center px-0" : "gap-2.5 px-3",
                collapsed ? "[&>span]:w-0 [&>span]:opacity-0" : "[&>span]:opacity-100 [&>span]:delay-100",
                item.active && "bg-foreground/[0.07] font-medium text-foreground",
                isLaunchTarget && "bg-primary/10 font-medium text-foreground ring-1 ring-primary/35")}>
            {item.label}
            {isLaunchTarget && !collapsed ? <GuidePulseDot className="ml-auto" /> : null}
        </Link>;
        if (!isLaunchTarget) return link;
        return <GuideBubblePopover
            key={item.id}
            open
            side="right"
            badge="新插件已就绪"
            title={`点这里打开「${launchTarget.pageTitle}」`}
            description="新安装的页面插件会自动出现在这里，下次也可以直接点开。"
            actionLabel="立即打开"
            dismissLabel="知道了"
            onAction={() => {
                clearLaunchTarget();
                navigate(item.to);
            }}
            onDismiss={clearLaunchTarget}
        >{link}</GuideBubblePopover>;
    };
    // 「插件」入口紧挨内置导航项之后，已启用的页面插件统一排在「插件」后面。
    const firstPluginIndex = items.findIndex((item) => item.to.startsWith("/extensions/"));
    const builtinNavItems = firstPluginIndex === -1 ? items : items.slice(0, firstPluginIndex);
    const pluginNavItems = firstPluginIndex === -1 ? [] : items.slice(firstPluginIndex);

    return <>
    <motion.aside
        initial={false}
        animate={{ width: collapsed ? 64 : 220 }}
        transition={{ duration: SIDEBAR_MOTION_SECONDS, ease: SIDEBAR_EASE }}
        className="flex shrink-0 flex-col overflow-hidden border-r border-border bg-foreground/[0.025]"
    >
        <div className={cn("flex h-14 shrink-0 items-center gap-2 pt-1", folded ? "justify-center" : "justify-between px-4")}>
            <div
                className={cn("min-w-0", collapsed && "[&_a]:gap-0 [&_a]:text-[0px]", folded && "grid size-8 cursor-pointer place-items-center rounded-md transition hover:bg-foreground/[0.06] [&_a]:justify-center")}
                onClickCapture={folded ? (event) => { event.preventDefault(); event.stopPropagation(); onToggle(); } : undefined}
                title={folded ? "展开侧栏" : undefined}
            >{brand}</div>
            {folded ? null : <button type="button" onClick={onToggle} aria-label="收起侧栏" title="收起侧栏" className={cn("grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground cursor-pointer transition hover:text-foreground", collapsed && "pointer-events-none opacity-0")}><PanelLeftClose className="size-4" /></button>}
        </div>
        <nav aria-label="主导航" className="shrink-0 space-y-1 px-2">
            {builtinNavItems.map(renderNavItem)}
            <GuideBubblePopover
                open={!isConfigOpen && !launchTarget && discoverStep === "discover"}
                side="right"
                badge="发现插件"
                title="按需开启插件，解锁更多玩法"
                description="绘本、表情包工厂、全景图等扩展都在插件页中，点击即可浏览并开启。"
                actionLabel="去看看插件"
                onAction={openPluginsEntry}
                onDismiss={dismissDiscover}
            >
                <button
                    type="button"
                    aria-label={folded ? "插件" : undefined}
                    title={folded ? "插件" : undefined}
                    onClick={openPluginsEntry}
                    className={cn("relative flex h-10 w-full min-w-0 cursor-pointer items-center overflow-hidden rounded-lg text-sm text-muted-foreground transition-colors duration-200 hover:bg-foreground/[0.045] hover:text-foreground [&>span]:min-w-0 [&>span]:truncate [&>span]:transition-opacity [&>span]:duration-150 [&_svg]:size-4",
                        folded ? "justify-center px-0" : "gap-2.5 px-3",
                        collapsed ? "[&>span]:w-0 [&>span]:opacity-0" : "[&>span]:opacity-100 [&>span]:delay-100",
                        discoverStep === "discover" && !isConfigOpen && !launchTarget && "bg-primary/10 text-foreground ring-1 ring-primary/35")}
                >
                    <Puzzle className="size-4 shrink-0" />
                    <span>插件</span>
                    {discoverStep === "discover" && !isConfigOpen && !launchTarget && !collapsed ? <GuidePulseDot className="ml-auto" /> : null}
                </button>
            </GuideBubblePopover>
            {pluginNavItems.map(renderNavItem)}
        </nav>
        <div className={cn("thin-scrollbar mt-1 min-h-0 w-[220px] flex-1 overflow-y-auto px-2 pb-3 transition-opacity", collapsed ? "invisible pointer-events-none opacity-0" : "visible opacity-100 duration-150 delay-100")}
            inert={collapsed} aria-hidden={collapsed || undefined}>
            <Section title="创作对话" allTo="/create/history" createTo="/create" createLabel="进入创作">
                {syncingConversations || (readingConversations && !sessions.length) ? <SyncHistoryPlaceholder empty={!sessions.length} reading={!syncingConversations} /> : null}
                {sessions.length ? sessions.slice(0, RECENT_LIMIT).map((session) => <div key={session.id} className="group relative">
                    <Link to={`/create?session=${encodeURIComponent(session.id)}`}
                        onClick={() => clearWorkOutcome("session", session.id)}
                        className={cn("flex h-8 items-center gap-2 rounded-md px-2 pr-7 text-sm text-muted-foreground transition hover:bg-foreground/[0.045] hover:text-foreground",
                            session.id === activeSession && "bg-foreground/[0.07] font-medium text-foreground")}>
                        <WorkStatusIndicator status={workStatuses[`session:${session.id}`]} fallback={<MessageSquare className="size-3.5 shrink-0 opacity-55" />} />
                        <span className="min-w-0 flex-1 truncate">{session.title || "新对话"}</span>
                        <span className="shrink-0 text-[11px] tabular-nums opacity-45">{session.count}</span>
                    </Link>
                    <DropdownMenu.Root>
                        <DropdownMenu.Trigger asChild>
                            <button type="button" aria-label={`更多操作：${session.title || "新对话"}`}
                                className="absolute right-1 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded text-muted-foreground opacity-55 transition hover:bg-foreground/[0.08] hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100">
                                <Ellipsis className="size-4" />
                            </button>
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Portal>
                            <DropdownMenu.Content align="end" sideOffset={4} className="workbench-dialog z-[1000] min-w-32 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg">
                                <DropdownMenu.Item className="cursor-pointer rounded px-2.5 py-1.5 text-sm outline-none data-highlighted:bg-accent" onSelect={() => { const title = session.title || "新对话"; setRenameTarget({ kind: "session", id: session.id, title }); setRenameTitle(title); }}>重命名</DropdownMenu.Item>
                                <DropdownMenu.Item className="cursor-pointer rounded px-2.5 py-1.5 text-sm text-destructive outline-none data-highlighted:bg-accent" onSelect={() => setDeleteTarget({ kind: "session", id: session.id, title: session.title || "新对话" })}>删除</DropdownMenu.Item>
                            </DropdownMenu.Content>
                        </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                </div>) : syncingConversations || readingConversations ? null : <Empty>{sessionsError || (hydrated ? "暂无对话" : "加载中…")}</Empty>}
            </Section>
            {showCanvases && <Section title="画布历史" allTo="/canvas" createTo="/canvas?mode=new" createLabel="新建画布">
                {syncingCanvases || (readingCanvases && !projects.length) ? <SyncHistoryPlaceholder empty={!projects.length} reading={!syncingCanvases} /> : null}
                {projects.length ? projects.slice(0, RECENT_LIMIT).map((project) => {
                    const to = `/canvas/${encodeURIComponent(project.id)}`;
                    const opening = openingId === project.id;
                    const title = project.title || "未命名画布";
                    const active = pathname === `/canvas/${project.id}` || pathname === to;
                    return <div key={project.id} className="group relative">
                        <Link to={to} aria-busy={opening}
                            onClick={(event) => {
                                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                                event.preventDefault();
                                openCanvas(project.id);
                            }}
                            className={cn("flex h-8 items-center gap-2 rounded-md px-2 pr-7 text-sm text-muted-foreground transition hover:bg-foreground/[0.045] hover:text-foreground",
                                (opening || active) && "bg-foreground/[0.07] text-foreground",
                                active && "font-medium",
                                opening && "cursor-progress")}>
                            {opening ? <LoaderCircle aria-hidden className="size-3.5 shrink-0 motion-safe:animate-spin" />
                                : <WorkStatusIndicator status={workStatuses[`canvas:${project.id}`]} fallback={<LayoutGrid className="size-3.5 shrink-0 opacity-55" />} />}
                            <span className="min-w-0 flex-1 truncate">{title}</span>
                            {opening && <span className="shrink-0 text-xs text-muted-foreground">打开中…</span>}
                        </Link>
                        <DropdownMenu.Root>
                            <DropdownMenu.Trigger asChild>
                                <button type="button" aria-label={`更多操作：${title}`}
                                    className="absolute right-1 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded text-muted-foreground opacity-55 transition hover:bg-foreground/[0.08] hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100">
                                    <Ellipsis className="size-4" />
                                </button>
                            </DropdownMenu.Trigger>
                            <DropdownMenu.Portal>
                                <DropdownMenu.Content align="end" sideOffset={4} className="workbench-dialog z-[1000] min-w-32 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg">
                                    <DropdownMenu.Item className="cursor-pointer rounded px-2.5 py-1.5 text-sm outline-none data-highlighted:bg-accent" onSelect={() => { setRenameTarget({ kind: "canvas", id: project.id, title }); setRenameTitle(title); }}>重命名</DropdownMenu.Item>
                                    <DropdownMenu.Item className="cursor-pointer rounded px-2.5 py-1.5 text-sm text-destructive outline-none data-highlighted:bg-accent" onSelect={() => setDeleteTarget({ kind: "canvas", id: project.id, title })}>删除</DropdownMenu.Item>
                                </DropdownMenu.Content>
                            </DropdownMenu.Portal>
                        </DropdownMenu.Root>
                    </div>;
                }) : syncingCanvases || readingCanvases ? null : <Empty>{projectsError || (projectsHydrated ? "暂无画布" : "加载中…")}</Empty>}
            </Section>}
        </div>
        {folded ? <div className="flex shrink-0 justify-center pb-3"><button type="button" onClick={onToggle} aria-label="展开侧栏" title="展开侧栏" className="grid size-8 place-items-center rounded-md text-muted-foreground cursor-pointer transition hover:text-foreground"><PanelLeftOpen className="size-4" /></button></div> : null}
    </motion.aside>
    <Dialog.Root open={Boolean(renameTarget)} onOpenChange={(open) => { if (!open && !busy) setRenameTarget(null); }}>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1100] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1100] w-[min(420px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 rounded-xl border bg-popover p-5 text-popover-foreground shadow-xl outline-none">
                <Dialog.Title className="text-base font-semibold">{renameTarget?.kind === "canvas" ? "重命名画布" : "重命名对话"}</Dialog.Title>
                <Dialog.Description className="mt-1 text-sm text-muted-foreground">{renameTarget?.kind === "canvas" ? "修改后的名称会显示在侧栏和画布库中。" : "修改后的名称会显示在侧栏和对话历史中。"}</Dialog.Description>
                <Input className="mt-4" aria-label={renameTarget?.kind === "canvas" ? "画布名称" : "对话名称"} value={renameTitle} autoFocus onChange={(event) => setRenameTitle(event.target.value)}
                    onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) void saveRename(); if (event.key === "Escape" && !busy) setRenameTarget(null); }} />
                <footer className="mt-5 flex justify-end gap-2">
                    <Button type="button" variant="outline" disabled={busy} onClick={() => setRenameTarget(null)}>取消</Button>
                    <Button type="button" disabled={busy || !renameTitle.trim()} onClick={() => void saveRename()}>{busy ? "保存中…" : "保存"}</Button>
                </footer>
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>
    <Dialog.Root open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open && !busy) setDeleteTarget(null); }}>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1100] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1100] w-[min(420px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 rounded-xl border bg-popover p-5 text-popover-foreground shadow-xl outline-none">
                <Dialog.Title className="text-base font-semibold">{deleteTarget?.kind === "canvas" ? "删除画布？" : "删除对话？"}</Dialog.Title>
                <Dialog.Description className="mt-2 text-sm text-muted-foreground">{deleteTarget?.kind === "canvas" ? `“${deleteTarget.title}”及其中的节点和连线将被永久删除，此操作无法撤销。` : `“${deleteTarget?.title || "新对话"}”及其中的全部记录将被永久删除，此操作无法撤销。`}</Dialog.Description>
                <footer className="mt-5 flex justify-end gap-2">
                    <Button type="button" variant="outline" disabled={busy} onClick={() => setDeleteTarget(null)}>取消</Button>
                    <Button type="button" variant="destructive" disabled={busy} onClick={() => void confirmRemove()}>{busy ? "删除中…" : "确认删除"}</Button>
                </footer>
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>
    </>;
}

function Section({ title, allTo, createTo, createLabel, children }: { title: string; allTo: string; createTo?: string; createLabel?: string; children: ReactNode }) {
    return <section className="mt-4">
        <div className="flex h-8 items-center justify-between px-2">
            <h2 className="text-[11px] font-medium tracking-wide text-muted-foreground">{title}</h2>
            <div className="flex items-center gap-1">
                <Link to={allTo} aria-label={`查看全部${title}`} className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition hover:bg-foreground/[0.06] hover:text-foreground">全部</Link>
                {createTo ? <Link to={createTo} aria-label={createLabel} title={createLabel} className="grid size-6 place-items-center rounded text-muted-foreground transition hover:bg-foreground/[0.06] hover:text-foreground"><Plus className="size-3.5" /></Link> : null}
            </div>
        </div>
        <div className="space-y-0.5">{children}</div>
    </section>;
}

function Empty({ children }: { children: ReactNode }) {
    return <p className="px-2 py-1.5 text-xs text-muted-foreground/60">{children}</p>;
}

function SyncHistoryPlaceholder({ empty, reading }: { empty: boolean; reading: boolean }) {
    return <div role="status">
        <p className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-muted-foreground">
            <span className="size-1.5 shrink-0 rounded-full bg-sky-500 motion-safe:animate-pulse dark:bg-sky-400" aria-hidden />
            {reading ? "正在读取…" : "正在同步…"}
        </p>
        {empty ? <div className="motion-safe:animate-pulse" aria-hidden>
            {["w-3/5", "w-2/5"].map((width) => <div key={width} className="flex h-8 items-center gap-2 px-2">
                <div className="size-3.5 shrink-0 rounded-sm bg-foreground/10" />
                <div className={`h-2 rounded-full bg-foreground/10 ${width}`} />
            </div>)}
        </div> : null}
    </div>;
}
