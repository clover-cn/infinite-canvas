import { TransferPath } from "../transfer-path";
import { subscribeSyncPeer, syncPeerRoute } from "@workbench/services/peer-mesh";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import QRCode from "qrcode";
import {
    Check,
    Cloud,
    Copy,
    FolderPlus,
    KeyRound,
    Link2,
    LogIn,
    Plus,
    RefreshCw,
    ScanLine,
    Trash2,
    UserMinus,
    Users,
    X,
} from "lucide-react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { parseCloudInviteCode, type CloudAvailability, type CloudLimits } from "@infinite-canvas/shared/cloud-sync";
import { readCloudAvailability } from "@workbench/services/cloud-collaboration";
import { storage } from "@workbench/services/storage/runtime";
import { canUseCanvas, isNativeWorkbench } from "@workbench/services/workbench-device";
import { useCopyText } from "@workbench/hooks/use-copy-text";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import {
    cancelCloudInvite,
    clearCloudWorkspace,
    connectCloudWorkspace,
    copyProjectToCloudWorkspace,
    createCloudInvite,
    createCloudWorkspace,
    deleteCloudWorkspace,
    disconnectLanSync,
    dismissLegacyCloudPairing,
    getLanSyncStatus,
    isWorkspaceSyncInProgress,
    leaveCloudWorkspace,
    readLocalCloudAvailability,
    redeemCloudInvite,
    refreshCloudWorkspaces,
    revokeCloudMember,
    subscribeLanSyncStatus,
} from "@workbench/services/storage/lan-sync";
import { CloudConnectButton } from "./cloud-connect-button";
import { cloudSyncStageLabel } from "./cloud-sync-stage-label";

type Scanner = { scan?: () => void; postMessage?: (command: string) => void; onmessage?: (event: MessageEvent<string>) => void };
type SyncTab = "personal" | "shared";
type SharedComposer = "none" | "join" | "create";

const phaseLabels = {
    idle: "未连接",
    connecting: "连接中…",
    syncing: "同步中…",
    online: "已连接",
    offline: "暂时离线",
    unauthorized: "会话已过期",
    revoked: "权限已撤销",
};

function formatQuotaBytes(bytes: number) {
    const gib = 1024 * 1024 * 1024;
    const mib = 1024 * 1024;
    if (bytes >= gib && bytes % gib === 0) return `${bytes / gib} GB`;
    if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GB`;
    if (bytes >= mib) return `${(bytes / mib).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
    return `${bytes} B`;
}

type CloudSyncDialogProps = {
    className: string;
    style?: React.CSSProperties;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onOpenAccount: () => void;
};

/** 顶栏云朵按钮弹窗：采用分段视图分离个人空间与协作工作区，支持移动端扫码与 PC/网页协同码连接。 */
export function CloudSyncDialog({ className, style, open, onOpenChange, onOpenAccount }: CloudSyncDialogProps) {
    const status = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const peerRoute = useSyncExternalStore(subscribeSyncPeer, syncPeerRoute);
    const projects = useCanvasStore((state) => state.projects);
    const copyText = useCopyText();
    const native = isNativeWorkbench();
    const showCollaboration = canUseCanvas();
    const scanner = native && showCollaboration ? (window as Window & { CanvasLanScan?: Scanner }).CanvasLanScan : undefined;
    const personalSyncContent = `${showCollaboration ? "画布、" : ""}素材库、创作记录、模型渠道、API Key 与自定义脚本`;
    const serverMode = storage.kind === "server";
    const hostSharing = serverMode && Boolean(status.hostSharing);
    const [availability, setAvailability] = useState<CloudAvailability>();
    const [tab, setTab] = useState<SyncTab>("personal");
    const [composer, setComposer] = useState<SharedComposer>("none");
    const [newSharedName, setNewSharedName] = useState("");
    const [inviteInput, setInviteInput] = useState("");
    const [generatedInvite, setGeneratedInvite] = useState<{ code: string; expiresAt: string; qr: string } | null>(null);
    const [selectedCopyProjectId, setSelectedCopyProjectId] = useState("");
    const [confirmAction, setConfirmAction] = useState<
        | { type: "clear"; workspaceId: string; name: string }
        | { type: "delete"; workspaceId: string; name: string }
        | { type: "revoke"; workspaceId: string; accountId: string; username: string }
        | null
    >(null);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState("");
    const [notice, setNotice] = useState("");
    const check = useRef<AbortController | null>(null);

    const account = status.cloudAccount ?? null;
    const loggedIn = Boolean(account && status.phase !== "unauthorized");
    const workspaces = status.cloudWorkspaces ?? [];
    const personalWorkspace = workspaces.find((item) => item.kind === "personal");
    const sharedWorkspaces = workspaces.filter((item) => item.kind === "shared");
    const activeWorkspace = status.cloudWorkspace;
    const workspaceId = status.cloudActiveWorkspaceId;
    const connected = status.kind === "cloud" && Boolean(workspaceId) && status.phase !== "unauthorized" && status.phase !== "revoked";
    const cloudOffline = status.kind === "cloud" && status.phase === "offline";
    const syncing = status.kind === "cloud" && isWorkspaceSyncInProgress(status);
    const phaseLabel = syncing ? cloudSyncStageLabel(status.cloudSyncStage) : phaseLabels[status.phase];
    const activeWorkspaceInTab = tab === "personal" ? personalWorkspace?.id === workspaceId : sharedWorkspaces.some((ws) => ws.id === workspaceId);
    const showPauseFallback = syncing && !(availability?.enabled && connected && activeWorkspaceInTab);
    const limits: CloudLimits | undefined = availability?.limits;

    const allSharedIds = useMemo(() => {
        const set = new Set<string>();
        for (const list of Object.values(status.cloudSharedProjects ?? {})) {
            for (const id of list) set.add(id);
        }
        return set;
    }, [status.cloudSharedProjects]);

    const personalProjects = useMemo(
        () => projects.filter((project) => !allSharedIds.has(project.id)),
        [allSharedIds, projects],
    );

    useEffect(() => {
        check.current?.abort();
        if (!open) return;
        setAvailability(undefined);
        setMessage("");
        setNotice("");
        setConfirmAction(null);
        setGeneratedInvite(null);
        setComposer("none");
        setTab(showCollaboration && activeWorkspace?.kind === "shared" ? "shared" : "personal");
        const controller = new AbortController();
        check.current = controller;
        const loader = serverMode ? readLocalCloudAvailability(controller.signal) : readCloudAvailability(controller.signal);
        void loader.then((info) => {
            if (controller.signal.aborted) return;
            setAvailability(info);
            if (info.enabled && loggedIn) void refreshCloudWorkspaces().catch(() => {});
        }, () => {
            if (controller.signal.aborted) return;
            setAvailability({ enabled: false, registrationEnabled: false });
            setMessage("无法连接云服务，请检查网络后重新打开。");
        });
        return () => controller.abort();
    }, [open, serverMode]);

    // Android 与鸿蒙原生扫码回调：读取协同码二维码并自动展开加入表单。
    useEffect(() => {
        if (!open || !scanner) return;
        const read = (raw: string) => {
            const text = raw.trim();
            if (!text) return;
            if (!parseCloudInviteCode(text)) {
                setMessage("未识别到有效的云端协同码二维码，也可手动粘贴协同码。");
                return;
            }
            setTab("shared");
            setComposer("join");
            setInviteInput(text);
            setMessage("");
            setNotice("已识别协同码，点击「连接」即可加入协作工作区。");
        };
        const receive = (event: Event) => read((event as CustomEvent<string>).detail);
        if (scanner.postMessage) scanner.onmessage = (event) => read(event.data);
        window.addEventListener("canvas-lan-scan", receive);
        return () => {
            window.removeEventListener("canvas-lan-scan", receive);
            if (scanner.postMessage) scanner.onmessage = undefined;
        };
    }, [open, scanner]);

    async function run(action: () => Promise<unknown>, successText = "") {
        try {
            setBusy(true);
            setMessage("");
            setNotice("");
            await action();
            if (successText) setNotice(successText);
        } catch (error) {
            setMessage(error instanceof Error ? error.message : "操作失败，请重试。");
        } finally {
            setBusy(false);
        }
    }

    function pauseSync() {
        void run(disconnectLanSync, "已暂停云端同步。");
    }

    function triggerScan() {
        if (!scanner) return;
        setMessage("");
        if (scanner.scan) scanner.scan();
        else scanner.postMessage?.("scan");
    }

    const showTriggerStatus = cloudOffline || syncing;
    const triggerTitle = showTriggerStatus
        ? `云端同步（${phaseLabels[status.phase]}）`
        : hostSharing
            ? "云端同步（本机正在共享）"
            : connected && status.phase === "online"
                ? `云端同步（已连接 · ${activeWorkspace?.name || "工作区"}）`
                : "云端同步";

    const statusDotClass = status.phase === "online"
        ? "bg-emerald-500"
        : status.phase === "connecting" || status.phase === "syncing"
            ? "bg-sky-500 motion-safe:animate-pulse"
            : status.phase === "offline" || status.phase === "unauthorized" || status.phase === "revoked"
                ? "bg-amber-500"
                : "bg-muted-foreground/40";

    const personalQuotaBytes = personalWorkspace?.quotaBytes ?? limits?.workspaceBytes;
    const personalUsageRatio = personalWorkspace && personalQuotaBytes
        ? Math.min(100, Math.round((personalWorkspace.bytes / personalQuotaBytes) * 100))
        : 0;

    return <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Trigger asChild>
            <button type="button" className={`${className} relative`} style={style} title={triggerTitle} aria-label={triggerTitle}>
                <Cloud className="size-4" />
                {showTriggerStatus ? <span className={`pointer-events-none absolute right-1 top-1 size-1.5 rounded-full ${statusDotClass}`} aria-hidden /> : null}
            </button>
        </Dialog.Trigger>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1200] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1200] max-h-[90dvh] w-[min(460px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-2xl border bg-popover p-5 text-popover-foreground shadow-xl">
                {/* 顶栏标题与关闭 */}
                <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                        <div className="flex items-start gap-2">
                            <Dialog.Title className="shrink-0 text-base font-semibold tracking-tight">云端同步</Dialog.Title>
                            {loggedIn && (
                                <span className="mt-0.5 inline-flex min-w-0 items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground" role="status">
                                    <span className={`size-1.5 shrink-0 rounded-full ${statusDotClass}`} aria-hidden />
                                    <span className="wrap-anywhere">
                                        {connected && activeWorkspace
                                            ? `${phaseLabel} · ${activeWorkspace.kind === "personal" ? "个人" : activeWorkspace.name}`
                                            : phaseLabel}
                                    </span>
                                </span>
                            )}
                        </div>
                        <Dialog.Description className="text-xs text-muted-foreground">
                            {loggedIn
                                ? `账号 @${account!.username}${personalQuotaBytes ? ` · 单区上限 ${formatQuotaBytes(personalQuotaBytes)}` : ""}`
                                : showCollaboration ? "登录账号后自动同步个人空间，或通过协同码加入协作工作区。" : "登录账号后自动同步个人空间。"}
                        </Dialog.Description>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                        {loggedIn && availability?.enabled && !hostSharing && (
                            <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                disabled={busy}
                                title="刷新状态"
                                aria-label="刷新状态"
                                onClick={() => void run(() => refreshCloudWorkspaces())}
                            >
                                <RefreshCw className={`size-3.5 ${busy ? "animate-spin" : ""}`} />
                            </Button>
                        )}
                        <Dialog.Close asChild>
                            <Button type="button" size="icon-xs" variant="ghost" aria-label="关闭">
                                <X className="size-4" />
                            </Button>
                        </Dialog.Close>
                    </div>
                </div>

                {/* 主内容区 */}
                <div className="mt-4 space-y-3">
                    {loggedIn && connected && (status.phase === "online" || status.phase === "syncing") && (
                        <div className="space-y-2.5 rounded-xl border border-border/60 bg-muted/30 p-3.5">
                            <div role="status" className="space-y-2">
                                <TransferPath label="可用通道" route={status.availableRoute ?? peerRoute} className="flex items-center justify-between gap-2" />
                                {status.assetDownload && (
                                    <TransferPath
                                        label={status.assetDownload.active ? "正在下载" : "上次下载"}
                                        route={status.assetDownload.route}
                                        className="flex items-center justify-between gap-2"
                                    />
                                )}
                            </div>
                            <p className="border-t border-border/50 pt-2 text-[11px] leading-relaxed text-muted-foreground">素材下载优先直连，记录同步和素材备份始终走云端。</p>
                        </div>
                    )}
                    {loggedIn && !hostSharing && (cloudOffline || showPauseFallback) && (
                        <div className="flex flex-wrap items-center justify-end gap-2">
                            {cloudOffline && (
                                <>
                                    <p role="status" className="min-w-0 flex-1 rounded-lg bg-muted/50 px-3 py-2 text-xs wrap-anywhere text-muted-foreground">
                                        {status.error || "云端同步暂时离线"}
                                    </p>
                                    {workspaceId && (
                                        <CloudConnectButton key={workspaceId} type="button" size="sm" variant="outline" disabled={busy}
                                            resetGeneration={workspaces.find((ws) => ws.id === workspaceId)?.resetGeneration}
                                            onConnect={(generation) => void run(() => connectCloudWorkspace(workspaceId, undefined, generation))}>
                                            重试同步
                                        </CloudConnectButton>
                                    )}
                                </>
                            )}
                            {showPauseFallback && (
                                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={pauseSync}>暂停同步</Button>
                            )}
                        </div>
                    )}
                    {hostSharing ? (
                        <div className="space-y-4">
                            <div role="status" className="rounded-xl bg-muted/50 p-3.5 text-sm">
                                <p className="font-medium">本机已开启局域网共享{status.hostAddress ? `（${status.hostAddress}）` : ""}</p>
                                <p className="mt-1 text-xs text-muted-foreground">不能同时开启云端同步，请先前往「局域网工作区」关闭本机共享。</p>
                            </div>
                            <div className="flex justify-end">
                                <Button asChild variant="outline" size="sm">
                                    <Link to="/lan" onClick={() => onOpenChange(false)}>前往局域网工作区</Link>
                                </Button>
                            </div>
                        </div>
                    ) : availability === undefined ? (
                        <p className="py-6 text-center text-sm text-muted-foreground" role="status">正在连接云服务…</p>
                    ) : !availability.enabled ? (
                        <p className="py-6 text-center text-sm text-muted-foreground" role="status">云服务当前未开放协同，修改已保存在本机。</p>
                    ) : !loggedIn ? (
                        <div className="space-y-3">
                            {status.cloudHasLegacyPairing && (
                                <div role="status" className="rounded-xl bg-amber-500/10 p-3 text-xs leading-relaxed text-muted-foreground">
                                    <p className="font-medium text-foreground">检测到旧版配对云同步配置</p>
                                    <p className="mt-0.5">本机画布与素材已完整保留，登录后可从本机建立新的个人账号工作区。</p>
                                </div>
                            )}
                            <div className="flex flex-col items-center gap-3 rounded-xl bg-muted/40 px-4 py-6 text-center">
                                <div className="flex size-10 items-center justify-center rounded-full bg-background shadow-xs">
                                    <Cloud className="size-5 text-muted-foreground" />
                                </div>
                                <div className="space-y-1">
                                    <p className="text-sm font-medium">
                                        {status.phase === "unauthorized" ? "当前账号会话已过期" : "请先登录云端账号"}
                                    </p>
                                    <p className="text-xs text-muted-foreground">
                                        登录后同账号自动同步个人工作区{showCollaboration ? `，也可${native ? "扫码或输入协同码" : "输入协同码"}加入他人协作区` : ""}。
                                    </p>
                                </div>
                                <Button
                                    type="button"
                                    size="sm"
                                    onClick={() => {
                                        onOpenChange(false);
                                        onOpenAccount();
                                    }}
                                >
                                    <LogIn className="size-4" />前往登录 / 注册
                                </Button>
                            </div>
                        </div>
                    ) : (
                        <>
                            {/* 局域网切换或错误状态条 */}
                            {(status.kind === "lan" || (!cloudOffline && status.error)) && (
                                <p role="status" className="rounded-lg bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                                    {status.kind === "lan" ? "当前正在使用局域网同步，连接云端工作区后会切换同步方式。" : status.error}
                                </p>
                            )}

                            {/* 旧配对迁移提示 */}
                            {status.cloudHasLegacyPairing && (
                                <div role="status" className="space-y-2 rounded-xl bg-amber-500/10 p-3 text-xs leading-relaxed">
                                    <p className="font-medium text-foreground">旧配对工作区升级迁移</p>
                                    <p className="text-muted-foreground">请确认本机数据完整，开启个人工作区后会生成新密钥并上传本机副本，原数据全部保留。</p>
                                    <div className="flex flex-wrap gap-2">
                                        {!personalWorkspace && (
                                            <Button type="button" size="sm" disabled={busy} onClick={() => void run(() => createCloudWorkspace("personal", "个人工作区"), "已从本机建立个人工作区并开始同步。")}>
                                                建立个人工作区
                                            </Button>
                                        )}
                                        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => dismissLegacyCloudPairing())}>
                                            我知道了
                                        </Button>
                                    </div>
                                </div>
                            )}

                            {/* 顶层分段切换：个人空间 / 协作工作区 */}
                            {showCollaboration && <div className="grid grid-cols-2 gap-1 rounded-xl bg-muted/70 p-1">
                                <button
                                    type="button"
                                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${tab === "personal" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
                                    onClick={() => { setTab("personal"); setConfirmAction(null); }}
                                >
                                    个人空间
                                </button>
                                <button
                                    type="button"
                                    className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${tab === "shared" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
                                    onClick={() => { setTab("shared"); setConfirmAction(null); }}
                                >
                                    <span>协作工作区</span>
                                    {sharedWorkspaces.length > 0 && (
                                        <span className="rounded-full bg-muted-foreground/15 px-1.5 text-[10px] leading-4">
                                            {sharedWorkspaces.length}
                                        </span>
                                    )}
                                </button>
                            </div>}

                            {!showCollaboration || tab === "personal" ? (
                                <div className="space-y-3">
                                    {personalWorkspace ? (
                                        <>
                                            {/* 配额与进度条 */}
                                            <div className="space-y-2 rounded-xl border border-border/60 bg-muted/30 p-3.5">
                                                <div className="flex items-baseline justify-between text-xs">
                                                    <span className="font-medium text-foreground">云端空间占用</span>
                                                    <span className="tabular-nums text-muted-foreground">
                                                        {formatQuotaBytes(personalWorkspace.bytes)}
                                                        {personalQuotaBytes ? ` / ${formatQuotaBytes(personalQuotaBytes)}` : ""}
                                                    </span>
                                                </div>
                                                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                                                    <div className="h-full rounded-full bg-foreground/75 transition-all" style={{ width: `${Math.max(personalWorkspace.bytes > 0 ? 2 : 0, personalUsageRatio)}%` }} />
                                                </div>
                                                <p className="text-[11px] leading-relaxed text-muted-foreground">
                                                    同步{personalSyncContent}。账号工作区长期保留{limits ? `，单素材上限 ${formatQuotaBytes(limits.assetBytes)}` : ""}。
                                                </p>
                                            </div>

                                            <div className="flex items-center justify-between gap-2">
                                                {connected && workspaceId === personalWorkspace.id ? (
                                                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={pauseSync}>
                                                        暂停同步
                                                    </Button>
                                                ) : (
                                                    <CloudConnectButton key={personalWorkspace.id} type="button" size="sm" disabled={busy} resetGeneration={personalWorkspace.resetGeneration}
                                                        onConnect={(generation) => void run(() => connectCloudWorkspace(personalWorkspace.id, undefined, generation), "已切换到个人工作区。")}>
                                                        连接个人工作区
                                                    </CloudConnectButton>
                                                )}
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant="ghost"
                                                    className="text-muted-foreground hover:text-destructive"
                                                    disabled={busy}
                                                    onClick={() => setConfirmAction({ type: "clear", workspaceId: personalWorkspace.id, name: personalWorkspace.name })}
                                                >
                                                    清理云副本
                                                </Button>
                                            </div>
                                        </>
                                    ) : (
                                        <div className="space-y-3 rounded-xl bg-muted/35 p-4 text-center">
                                            <p className="text-sm font-medium">尚未开启个人工作区同步</p>
                                            <p className="text-xs leading-relaxed text-muted-foreground">
                                                首次确认开启后，{personalSyncContent}将加密同步，后续多端登录同一账号即可自动接续。
                                            </p>
                                            <Button type="button" size="sm" disabled={busy} onClick={() => void run(() => createCloudWorkspace("personal", "个人工作区"), "已开启个人工作区同步。")}>
                                                确认开启个人工作区同步
                                            </Button>
                                        </div>
                                    )}
                                </div>
                            ) : (
                                <div className="space-y-3">
                                    {/* 有协作工作区时展示顶部紧凑操作栏；空态直接由空态卡片引导，避免重复按钮 */}
                                    {sharedWorkspaces.length > 0 && (
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <p className="text-xs text-muted-foreground">
                                                仅共享协作区画布与引用素材
                                            </p>
                                            <div className="flex shrink-0 items-center gap-1">
                                                {scanner && (
                                                    <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={triggerScan}>
                                                        <ScanLine className="size-3.5" />扫码
                                                    </Button>
                                                )}
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant={composer === "join" ? "secondary" : "ghost"}
                                                    className="h-7 px-2 text-xs"
                                                    disabled={busy}
                                                    onClick={() => { setComposer((prev) => prev === "join" ? "none" : "join"); setMessage(""); }}
                                                >
                                                    <Link2 className="size-3.5" />加入
                                                </Button>
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant={composer === "create" ? "secondary" : "ghost"}
                                                    className="h-7 px-2 text-xs"
                                                    disabled={busy}
                                                    onClick={() => { setComposer((prev) => prev === "create" ? "none" : "create"); setMessage(""); }}
                                                >
                                                    <Plus className="size-3.5" />新建
                                                </Button>
                                            </div>
                                        </div>
                                    )}

                                    {/* 展开态：加入他人工作区 */}
                                    {composer === "join" && (
                                        <form
                                            className="space-y-2.5 rounded-xl border border-border/70 bg-muted/30 p-3"
                                            onSubmit={(event) => {
                                                event.preventDefault();
                                                if (!inviteInput.trim()) return;
                                                void run(async () => {
                                                    await redeemCloudInvite(inviteInput.trim());
                                                    setInviteInput("");
                                                    setComposer("none");
                                                }, "已加入并连接协作工作区。");
                                            }}
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-xs font-medium text-foreground">输入协同码加入</span>
                                                <div className="flex items-center gap-1">
                                                    {scanner && (
                                                        <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px]" disabled={busy} onClick={triggerScan}>
                                                            <ScanLine className="size-3" />扫码
                                                        </Button>
                                                    )}
                                                    <Button
                                                        type="button"
                                                        size="icon-xs"
                                                        variant="ghost"
                                                        aria-label="收起加入表单"
                                                        onClick={() => setComposer("none")}
                                                    >
                                                        <X className="size-3.5" />
                                                    </Button>
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <Input
                                                    value={inviteInput}
                                                    onChange={(event) => setInviteInput(event.target.value)}
                                                    placeholder="粘贴一次性协同码（ic1.…）"
                                                    className="h-8 bg-background font-mono text-xs"
                                                    autoFocus
                                                />
                                                <Button type="submit" size="sm" className="h-8 shrink-0" disabled={busy || !inviteInput.trim()}>
                                                    加入
                                                </Button>
                                            </div>
                                        </form>
                                    )}

                                    {/* 展开态：新建协作工作区 */}
                                    {composer === "create" && (
                                        <form
                                            className="space-y-2.5 rounded-xl border border-border/70 bg-muted/30 p-3"
                                            onSubmit={(event) => {
                                                event.preventDefault();
                                                if (!newSharedName.trim()) return;
                                                void run(async () => {
                                                    await createCloudWorkspace("shared", newSharedName.trim());
                                                    setNewSharedName("");
                                                    setComposer("none");
                                                }, "协作工作区已创建并连接。");
                                            }}
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-xs font-medium text-foreground">新建协作工作区</span>
                                                <Button
                                                    type="button"
                                                    size="icon-xs"
                                                    variant="ghost"
                                                    aria-label="收起新建表单"
                                                    onClick={() => setComposer("none")}
                                                >
                                                    <X className="size-3.5" />
                                                </Button>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <Input
                                                    value={newSharedName}
                                                    onChange={(event) => setNewSharedName(event.target.value)}
                                                    placeholder="输入协作工作区名称"
                                                    className="h-8 bg-background text-xs"
                                                    autoFocus
                                                />
                                                <Button type="submit" size="sm" className="h-8 shrink-0" disabled={busy || !newSharedName.trim()}>
                                                    创建
                                                </Button>
                                            </div>
                                        </form>
                                    )}

                                    {/* 协作工作区列表或统一空态卡片 */}
                                    {sharedWorkspaces.length ? (
                                        <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60 bg-muted/25">
                                            {sharedWorkspaces.map((ws) => {
                                                const isActive = connected && workspaceId === ws.id;
                                                return (
                                                    <li
                                                        key={ws.id}
                                                        className={`flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs ${isActive ? "bg-background/60" : ""}`}
                                                    >
                                                        <div className="min-w-0">
                                                            <div className="flex items-center gap-1.5">
                                                                {isActive && <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />}
                                                                <span className="truncate font-medium text-foreground">{ws.name}</span>
                                                                <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                                                    {ws.role === "owner" ? "所有者" : "编辑"}
                                                                </span>
                                                            </div>
                                                            <p className="mt-0.5 tabular-nums text-[11px] text-muted-foreground">
                                                                {ws.memberCount} 人 · {formatQuotaBytes(ws.bytes)}
                                                                {ws.quotaBytes ? ` / ${formatQuotaBytes(ws.quotaBytes)}` : ""}
                                                            </p>
                                                        </div>
                                                        <div className="shrink-0">
                                                            {isActive ? (
                                                                <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={busy} onClick={pauseSync}>
                                                                    <Check className="size-3.5 text-emerald-500" />暂停
                                                                </Button>
                                                            ) : (
                                                                <CloudConnectButton type="button" size="sm" variant="ghost" className="h-7 px-2.5 text-xs" disabled={busy} resetGeneration={ws.resetGeneration}
                                                                    onConnect={(generation) => void run(() => connectCloudWorkspace(ws.id, undefined, generation), `已切换到「${ws.name}」。`)}>
                                                                    进入同步
                                                                </CloudConnectButton>
                                                            )}
                                                        </div>
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    ) : composer === "none" ? (
                                        <div className="flex flex-col items-center gap-3.5 rounded-xl border border-border/60 bg-muted/25 px-5 py-7 text-center">
                                            <div className="grid size-10 place-items-center rounded-xl border border-border/60 bg-background shadow-xs">
                                                <Users className="size-4 text-muted-foreground" />
                                            </div>
                                            <div className="max-w-[300px] space-y-1">
                                                <p className="text-sm font-medium text-foreground">还没有协作工作区</p>
                                                <p className="text-xs leading-relaxed text-muted-foreground">
                                                    仅共享协作区画布与引用素材，个人原画布、素材库与 API Key 留在个人空间。
                                                </p>
                                            </div>
                                            <div className="flex flex-wrap items-center justify-center gap-2">
                                                {scanner ? (
                                                    <>
                                                        <Button type="button" size="sm" disabled={busy} onClick={triggerScan}>
                                                            <ScanLine className="size-3.5" />扫码加入
                                                        </Button>
                                                        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setComposer("join"); setMessage(""); }}>
                                                            <Link2 className="size-3.5" />输入协同码
                                                        </Button>
                                                    </>
                                                ) : (
                                                    <Button type="button" size="sm" disabled={busy} onClick={() => { setComposer("join"); setMessage(""); }}>
                                                        <Link2 className="size-3.5" />输入协同码加入
                                                    </Button>
                                                )}
                                                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setComposer("create"); setMessage(""); }}>
                                                    <Plus className="size-3.5" />新建协作区
                                                </Button>
                                            </div>
                                        </div>
                                    ) : null}

                                    {/* 当前已连接协作工作区的详情管理 */}
                                    {connected && activeWorkspace?.kind === "shared" && (
                                        <div className="space-y-3 border-t border-border/70 pt-3.5 text-xs">
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="truncate font-medium text-foreground">管理「{activeWorkspace.name}」</span>
                                                <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
                                                    密钥 v{activeWorkspace.epoch}
                                                </span>
                                            </div>

                                            {/* 复制个人画布到协作区 */}
                                            <div className="space-y-2 rounded-xl border border-border/60 bg-muted/25 p-3">
                                                <p className="text-[11px] font-medium text-muted-foreground">添加共享画布（复制个人画布，原画布保留）</p>
                                                {personalProjects.length ? (
                                                    <div className="flex items-center gap-2">
                                                        <Select
                                                            value={selectedCopyProjectId || personalProjects[0]?.id || ""}
                                                            disabled={busy}
                                                            onValueChange={setSelectedCopyProjectId}
                                                        >
                                                            <SelectTrigger aria-label="选择个人画布" className="h-8 min-w-0 flex-1 bg-background text-xs">
                                                                <SelectValue placeholder="选择个人画布" />
                                                            </SelectTrigger>
                                                            <SelectContent className="z-[1220]">
                                                                {personalProjects.map((project) => (
                                                                    <SelectItem key={project.id} value={project.id} className="text-xs">
                                                                        {project.title || "未命名画布"}
                                                                    </SelectItem>
                                                                ))}
                                                            </SelectContent>
                                                        </Select>
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            variant="outline"
                                                            className="h-8 shrink-0"
                                                            disabled={busy}
                                                            onClick={() => {
                                                                const targetId = selectedCopyProjectId || personalProjects[0]?.id;
                                                                if (!targetId) return;
                                                                void run(async () => {
                                                                    await copyProjectToCloudWorkspace(targetId, activeWorkspace.id);
                                                                }, "已创建共享副本并加入当前协作工作区。");
                                                            }}
                                                        >
                                                            <FolderPlus className="size-3.5" />复制进去
                                                        </Button>
                                                    </div>
                                                ) : (
                                                    <p className="text-muted-foreground">暂无可复制的个人画布。</p>
                                                )}
                                            </div>

                                            {/* 协同码与二维码（所有者） */}
                                            {activeWorkspace.role === "owner" && (
                                                <div className="space-y-2.5 rounded-xl border border-border/60 bg-muted/25 p-3">
                                                    <div className="flex items-center justify-between gap-2">
                                                        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                                                            <KeyRound className="size-3.5" />一次性协同码（24 小时有效）
                                                        </span>
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            variant="outline"
                                                            className="h-7 px-2.5 text-xs"
                                                            disabled={busy}
                                                            onClick={() => void run(async () => {
                                                                const created = await createCloudInvite(activeWorkspace.id);
                                                                const qr = await QRCode.toDataURL(created.code, { width: 180, margin: 1 });
                                                                setGeneratedInvite({ code: created.code, expiresAt: created.expiresAt, qr });
                                                            }, "协同码已生成，可扫码或复制给同事。")}
                                                        >
                                                            生成协同码
                                                        </Button>
                                                    </div>
                                                    {generatedInvite && (
                                                        <div className="grid items-center gap-3 rounded-xl border border-border/60 bg-background/80 p-2.5 sm:grid-cols-[104px_1fr]">
                                                            <img src={generatedInvite.qr} alt="协作工作区协同码二维码" width={104} height={104} className="mx-auto rounded-lg border border-border/50 bg-white p-1" />
                                                            <div className="min-w-0 space-y-2">
                                                                <div className="flex items-center gap-1.5">
                                                                    <Input value={generatedInvite.code} readOnly className="h-7 bg-background font-mono text-[11px]" onFocus={(event) => event.currentTarget.select()} />
                                                                    <Button type="button" size="icon-xs" variant="outline" aria-label="复制协同码" onClick={() => void copyText(generatedInvite.code, "协同码已复制")}>
                                                                        <Copy className="size-3.5" />
                                                                    </Button>
                                                                </div>
                                                                <p className="text-[11px] leading-relaxed text-muted-foreground">
                                                                    移动端扫码、PC/网页粘贴连接。有效至 {new Date(generatedInvite.expiresAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}。
                                                                </p>
                                                            </div>
                                                        </div>
                                                    )}
                                                    {activeWorkspace.invites.length > 0 && (
                                                        <ul className="space-y-1">
                                                            {activeWorkspace.invites.map((inv) => (
                                                                <li key={inv.id} className="flex items-center justify-between gap-2 rounded-lg bg-background/70 px-2.5 py-1.5">
                                                                    <span className="text-[11px] text-muted-foreground">
                                                                        有效至 {new Date(inv.expiresAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                                                                        {inv.claimedBy ? ` · ${inv.claimedBy} 兑换中` : ""}
                                                                    </span>
                                                                    <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive" disabled={busy} onClick={() => void run(() => cancelCloudInvite(activeWorkspace.id, inv.id), "协同码已取消。")}>
                                                                        取消
                                                                    </Button>
                                                                </li>
                                                            ))}
                                                        </ul>
                                                    )}
                                                </div>
                                            )}

                                            {/* 成员 */}
                                            <div className="overflow-hidden rounded-xl border border-border/60 bg-muted/25">
                                                <div className="flex items-center justify-between border-b border-border/60 px-3 py-2">
                                                    <span className="text-[11px] font-medium text-muted-foreground">成员</span>
                                                    <span className="tabular-nums text-[11px] text-muted-foreground">
                                                        {activeWorkspace.members.length}{limits ? ` / ${limits.members}` : ""}
                                                    </span>
                                                </div>
                                                <ul className="divide-y divide-border/60">
                                                    {activeWorkspace.members.map((member) => (
                                                        <li key={member.accountId} className="flex items-center justify-between gap-2 px-3 py-2">
                                                            <div className="flex min-w-0 items-center gap-1.5">
                                                                <span className="truncate font-medium text-foreground">{member.username}</span>
                                                                <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                                                    {member.role === "owner" ? "所有者" : "编辑"}
                                                                </span>
                                                                {member.accountId === account!.id && (
                                                                    <span className="shrink-0 text-[10px] text-muted-foreground">我</span>
                                                                )}
                                                            </div>
                                                            {activeWorkspace.role === "owner" && member.role !== "owner" && (
                                                                <Button
                                                                    type="button"
                                                                    size="sm"
                                                                    variant="ghost"
                                                                    className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                                                                    disabled={busy}
                                                                    onClick={() => setConfirmAction({
                                                                        type: "revoke",
                                                                        workspaceId: activeWorkspace.id,
                                                                        accountId: member.accountId,
                                                                        username: member.username,
                                                                    })}
                                                                >
                                                                    <UserMinus className="size-3" />撤销
                                                                </Button>
                                                            )}
                                                        </li>
                                                    ))}
                                                </ul>
                                            </div>

                                            {/* 底部危险操作 */}
                                            <div className="flex items-center justify-end gap-1.5 pt-0.5">
                                                {activeWorkspace.role === "owner" ? (
                                                    <>
                                                        <Button type="button" size="sm" variant="ghost" className="h-7 text-xs text-muted-foreground hover:text-destructive" disabled={busy} onClick={() => setConfirmAction({ type: "clear", workspaceId: activeWorkspace.id, name: activeWorkspace.name })}>
                                                            清理云副本
                                                        </Button>
                                                        <Button type="button" size="sm" variant="ghost" className="h-7 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive" disabled={busy} onClick={() => setConfirmAction({ type: "delete", workspaceId: activeWorkspace.id, name: activeWorkspace.name })}>
                                                            <Trash2 className="size-3.5" />解散协作区
                                                        </Button>
                                                    </>
                                                ) : (
                                                    <Button type="button" size="sm" variant="ghost" className="h-7 text-xs text-muted-foreground hover:text-destructive" disabled={busy} onClick={() => void run(() => leaveCloudWorkspace(activeWorkspace.id), "已退出协作工作区，本机副本已保留。")}>
                                                        退出协作区
                                                    </Button>
                                                )}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* 二次确认提示 */}
                            {confirmAction && (
                                <div role="alertdialog" className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs">
                                    {confirmAction.type === "clear" && (
                                        <p>确认清理「{confirmAction.name}」的云端副本？云端记录与素材将清空，本机数据保留。已连接此工作区的客户端会暂停同步，重新连接时，本机已有数据仍可上传。</p>
                                    )}
                                    {confirmAction.type === "delete" && (
                                        <p>确认解散「{confirmAction.name}」？所有成员将断开同步，各设备已下载的本机副本仍保留。</p>
                                    )}
                                    {confirmAction.type === "revoke" && (
                                        <p>确认撤销成员「{confirmAction.username}」？将立即断开其连接并轮换后续写入密钥，对方本机已下载副本仍保留。</p>
                                    )}
                                    <div className="flex justify-end gap-2">
                                        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmAction(null)}>取消</Button>
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="destructive"
                                            disabled={busy}
                                            onClick={() => {
                                                const currentAction = confirmAction;
                                                setConfirmAction(null);
                                                if (currentAction.type === "clear") {
                                                    void run(() => clearCloudWorkspace(currentAction.workspaceId), "云副本已清理。");
                                                } else if (currentAction.type === "delete") {
                                                    void run(() => deleteCloudWorkspace(currentAction.workspaceId), "协作工作区已解散。");
                                                } else {
                                                    void run(() => revokeCloudMember(currentAction.workspaceId, currentAction.accountId), `已撤销 ${currentAction.username} 并完成密钥轮换。`);
                                                }
                                            }}
                                        >
                                            确认执行
                                        </Button>
                                    </div>
                                </div>
                            )}
                        </>
                    )}

                    {notice && <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">{notice}</p>}
                    {message && <p role="alert" className="text-xs text-destructive">{message}</p>}
                </div>
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>;
}
