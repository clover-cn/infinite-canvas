import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { Cloud, Copy, FolderPlus, KeyRound, LogOut, Plus, RefreshCw, Trash2, UserMinus, Users } from "lucide-react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import type { CloudAvailability, CloudLimits } from "@infinite-canvas/shared/cloud-sync";
import { readCloudAvailability } from "@workbench/services/cloud-collaboration";
import { storage } from "@workbench/services/storage/runtime";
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
    leaveCloudWorkspace,
    loginCloudAccount,
    logoutCloudAccount,
    readLocalCloudAvailability,
    recoverCloudPassword,
    redeemCloudInvite,
    refreshCloudWorkspaces,
    registerCloudAccount,
    revokeCloudMember,
    subscribeLanSyncStatus,
} from "@workbench/services/storage/lan-sync";

const descriptions = {
    idle: "云端同步未连接。",
    connecting: "正在连接云端工作区…",
    syncing: "正在同步工作区数据和资源…",
    online: "云端工作区已连接。",
    offline: "暂时无法同步，修改已保存到本机。",
    unauthorized: "登录会话已过期或失效，请重新登录。",
    revoked: "您已失去该协作工作区的访问权限，本机已下载的副本仍保留。",
};

type AuthTab = "login" | "register" | "recover";

function formatQuotaBytes(bytes: number) {
    const gib = 1024 * 1024 * 1024;
    const mib = 1024 * 1024;
    if (bytes >= gib && bytes % gib === 0) return `${bytes / gib} GiB`;
    if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GiB`;
    if (bytes >= mib) return `${(bytes / mib).toFixed(1)} MiB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
    return `${bytes} B`;
}

export function CloudSyncDialog({ className, style }: { className: string; style?: React.CSSProperties }) {
    const status = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const projects = useCanvasStore((state) => state.projects);
    const copyText = useCopyText();
    const serverMode = storage.kind === "server";
    const hostSharing = serverMode && Boolean(status.hostSharing);
    const [open, setOpen] = useState(false);
    const [availability, setAvailability] = useState<CloudAvailability>();
    const [authTab, setAuthTab] = useState<AuthTab>("login");
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [recoveryInput, setRecoveryInput] = useState("");
    const [issuedRecoveryKey, setIssuedRecoveryKey] = useState("");
    const [newSharedName, setNewSharedName] = useState("");
    const [inviteInput, setInviteInput] = useState("");
    const [generatedInvite, setGeneratedInvite] = useState<{ code: string; expiresAt: string } | null>(null);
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
    const workspaces = status.cloudWorkspaces ?? [];
    const personalWorkspace = workspaces.find((item) => item.kind === "personal");
    const sharedWorkspaces = workspaces.filter((item) => item.kind === "shared");
    const activeWorkspace = status.cloudWorkspace;
    const connected = status.kind === "cloud" && Boolean(status.cloudActiveWorkspaceId) && status.phase !== "unauthorized" && status.phase !== "revoked";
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

    function changeOpen(next: boolean) {
        setOpen(next);
        check.current?.abort();
        if (!next) return;
        setAvailability(undefined);
        setMessage("");
        setNotice("");
        setConfirmAction(null);
        setGeneratedInvite(null);
        const controller = new AbortController();
        check.current = controller;
        const loader = serverMode ? readLocalCloudAvailability(controller.signal) : readCloudAvailability(controller.signal);
        void loader.then((info) => {
            if (controller.signal.aborted) return;
            setAvailability(info);
            if (info.enabled && account) void refreshCloudWorkspaces().catch(() => {});
        }, () => {
            if (controller.signal.aborted) return;
            setAvailability({ enabled: false, registrationEnabled: false });
            setMessage("无法连接云服务，请检查网络后重新打开。");
        });
    }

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

    const triggerTitle = hostSharing
        ? "云端同步（本机正在共享）"
        : connected && status.phase === "online"
            ? `云端同步（已连接 · ${activeWorkspace?.name || "工作区"}）`
            : account
                ? `云端同步（已登录 · ${account.username}）`
                : "云端同步";

    return <Dialog.Root open={open} onOpenChange={changeOpen}>
        <Dialog.Trigger asChild>
            <button type="button" className={className} style={style} title={triggerTitle} aria-label={triggerTitle}>
                <Cloud className="size-4" />
            </button>
        </Dialog.Trigger>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1200] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1200] max-h-[90dvh] w-[min(520px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 space-y-4 overflow-auto rounded-xl border bg-popover p-5 text-popover-foreground shadow-lg">
                <div className="space-y-1">
                    <Dialog.Title className="text-base font-semibold">云端协同</Dialog.Title>
                    <Dialog.Description className="text-sm text-muted-foreground">
                        登录账号后，个人工作区在多端自动接续同步；需要与同事协作时可创建协作工作区并生成一次性协同码。
                    </Dialog.Description>
                </div>

                {limits && (
                    <p className="text-xs text-muted-foreground">
                        工作区上限 {formatQuotaBytes(limits.workspaceBytes)} · 单素材 {formatQuotaBytes(limits.assetBytes)} · 协作区最多 {limits.members} 人。账号工作区长期保留，超额时本机修改仍完整保留。
                    </p>
                )}

                {issuedRecoveryKey && (
                    <div role="status" className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
                        <div className="flex items-center gap-2 font-medium">
                            <KeyRound className="size-4 shrink-0" />
                            <span>请立即保存您的紧急恢复密钥</span>
                        </div>
                        <p className="text-xs text-muted-foreground">
                            此恢复密钥仅展示一次，用于在忘记密码时恢复账号与已加密数据，云端不保存其明文。
                        </p>
                        <div className="flex items-center gap-2">
                            <Input value={issuedRecoveryKey} readOnly className="font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
                            <Button type="button" size="sm" variant="outline" onClick={() => void copyText(issuedRecoveryKey, "紧急恢复密钥已复制")}>
                                <Copy className="size-3.5" />复制
                            </Button>
                        </div>
                        <div className="flex justify-end">
                            <Button type="button" size="sm" variant="ghost" onClick={() => setIssuedRecoveryKey("")}>我已妥善保存</Button>
                        </div>
                    </div>
                )}

                {hostSharing ? (
                    <div className="space-y-4">
                        <div role="status" className="rounded-lg border bg-muted/40 p-3 text-sm text-foreground">
                            <p>本机已开启局域网共享{status.hostAddress ? `（${status.hostAddress}）` : ""}，不能同时开启云端同步。</p>
                            <p className="mt-1 text-muted-foreground">如需使用云端同步，请先前往「局域网工作区」关闭本机共享。</p>
                        </div>
                        <div className="flex justify-end gap-2">
                            <Dialog.Close asChild><Button type="button" variant="ghost">关闭</Button></Dialog.Close>
                            <Button asChild variant="outline">
                                <Link to="/lan" onClick={() => setOpen(false)}>前往局域网工作区</Link>
                            </Button>
                        </div>
                    </div>
                ) : availability === undefined ? (
                    <p className="text-sm text-muted-foreground" role="status">正在检查云服务…</p>
                ) : !availability.enabled ? (
                    <p className="text-sm text-muted-foreground" role="status">云服务当前未开放协同，修改已保存在本机。</p>
                ) : !account || status.phase === "unauthorized" ? (
                    <div className="space-y-3">
                        {status.phase === "unauthorized" && account && (
                            <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">
                                <span>{status.error || descriptions.unauthorized}</span>
                                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => logoutCloudAccount())}>退出账号</Button>
                            </div>
                        )}
                        {status.cloudHasLegacyPairing && (
                            <div role="status" className="space-y-1 rounded-lg border bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground">
                                <p className="font-medium text-foreground">检测到本机存在旧版配对云同步配置</p>
                                <p>本机画布、素材和配置已完整保留。请确认本机副本完整后登录账号，并建立新的个人账号工作区与新密钥；原恢复码不再用于协同，如需协作请在登录后创建协作工作区重新生成协同码。</p>
                            </div>
                        )}
                        <div className="flex gap-1 rounded-lg bg-muted/60 p-1">
                            {([
                                ["login", "登录"],
                                ["register", "注册"],
                                ["recover", "找回密码"],
                            ] as const).map(([tab, label]) => (
                                <button
                                    key={tab}
                                    type="button"
                                    className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition ${authTab === tab ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
                                    onClick={() => { setAuthTab(tab); setMessage(""); setNotice(""); }}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>

                        {authTab === "register" && !availability.registrationEnabled ? (
                            <p className="rounded-lg border bg-muted/40 p-3 text-sm text-muted-foreground">
                                当前云服务未开放新账号注册，请联系管理员在后台开启后再注册。
                            </p>
                        ) : (
                            <form
                                className="space-y-3"
                                onSubmit={(event) => {
                                    event.preventDefault();
                                    if (authTab === "login") {
                                        void run(async () => {
                                            await loginCloudAccount(username, password);
                                            setPassword("");
                                        }, "登录成功。");
                                    } else if (authTab === "register") {
                                        void run(async () => {
                                            const res = await registerCloudAccount(username, password);
                                            setIssuedRecoveryKey(res.recoveryKey);
                                            setPassword("");
                                        }, "账号已注册并登录，请先保存上方紧急恢复密钥。");
                                    } else {
                                        void run(async () => {
                                            const res = await recoverCloudPassword(username, recoveryInput, password);
                                            setIssuedRecoveryKey(res.recoveryKey);
                                            setRecoveryInput("");
                                            setPassword("");
                                            setAuthTab("login");
                                        }, "密码已重设并已刷新紧急恢复密钥，原有已加密数据可继续解密。");
                                    }
                                }}
                            >
                                <label className="block space-y-1 text-sm">
                                    <span>用户名</span>
                                    <Input
                                        value={username}
                                        onChange={(event) => setUsername(event.target.value)}
                                        placeholder="3–32 位字母、数字、下划线或连字符"
                                        autoComplete="username"
                                        required
                                    />
                                </label>
                                {authTab === "recover" && (
                                    <label className="block space-y-1 text-sm">
                                        <span>紧急恢复密钥</span>
                                        <Input
                                            value={recoveryInput}
                                            onChange={(event) => setRecoveryInput(event.target.value)}
                                            placeholder="输入注册时保存的 64 位紧急恢复密钥"
                                            autoComplete="off"
                                            required
                                        />
                                    </label>
                                )}
                                <label className="block space-y-1 text-sm">
                                    <span>{authTab === "recover" ? "新密码" : "密码"}</span>
                                    <Input
                                        type="password"
                                        value={password}
                                        onChange={(event) => setPassword(event.target.value)}
                                        placeholder="至少 8 位字符"
                                        autoComplete={authTab === "login" ? "current-password" : "new-password"}
                                        required
                                    />
                                </label>
                                <Button type="submit" className="w-full" disabled={busy}>
                                    {busy ? "处理中…" : authTab === "login" ? "登录并接续同步" : authTab === "register" ? "注册账号" : "恢复账号并重设密码"}
                                </Button>
                            </form>
                        )}
                    </div>
                ) : (
                    <div className="space-y-4">
                        <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-sm">
                            <div className="min-w-0">
                                <p className="truncate font-medium">当前账号：{account.username}</p>
                                <p className="text-xs text-muted-foreground" role="status">
                                    {status.kind === "lan"
                                        ? "当前使用局域网同步，连接云端工作区后会切换同步方式。"
                                        : status.error || descriptions[status.phase]}
                                </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                                <Button type="button" size="icon-xs" variant="ghost" disabled={busy} title="刷新工作区" aria-label="刷新工作区" onClick={() => void run(() => refreshCloudWorkspaces())}>
                                    <RefreshCw className="size-3.5" />
                                </Button>
                                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => logoutCloudAccount())}>
                                    <LogOut className="size-3.5" />退出
                                </Button>
                            </div>
                        </div>

                        {status.cloudHasLegacyPairing && (
                            <div role="status" className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-relaxed">
                                <p className="font-medium text-foreground">旧配对工作区升级迁移</p>
                                <p className="text-muted-foreground">
                                    请确认本机画布与素材完整。确认开启个人工作区后，将从本机建立新的账号工作区并生成新密钥；原数据全部保留，旧恢复码不再使用。
                                </p>
                                <div className="flex flex-wrap gap-2">
                                    {!personalWorkspace && (
                                        <Button type="button" size="sm" disabled={busy} onClick={() => void run(() => createCloudWorkspace("personal", "个人工作区"), "已从本机建立个人工作区并开始同步。")}>
                                            确认本机完整，建立个人工作区
                                        </Button>
                                    )}
                                    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => dismissLegacyCloudPairing())}>
                                        我知道了
                                    </Button>
                                </div>
                            </div>
                        )}

                        {/* 个人工作区 */}
                        <section className="space-y-2 rounded-lg border p-3">
                            <div className="flex items-center justify-between gap-2">
                                <div>
                                    <h3 className="text-sm font-medium">个人工作区</h3>
                                    <p className="text-xs text-muted-foreground">同步个人画布、素材库、创作记录、模型渠道、API Key 与自定义脚本。</p>
                                </div>
                            </div>
                            {personalWorkspace ? (
                                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
                                    <span className="text-muted-foreground">
                                        已用 {formatQuotaBytes(personalWorkspace.bytes)}
                                        {limits ? ` / ${formatQuotaBytes(limits.workspaceBytes)}` : ""}
                                    </span>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        {connected && status.cloudActiveWorkspaceId === personalWorkspace.id ? (
                                            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(() => disconnectLanSync(), "已暂停云端同步。")}>
                                                暂停同步
                                            </Button>
                                        ) : (
                                            <Button type="button" size="sm" disabled={busy} onClick={() => void run(() => connectCloudWorkspace(personalWorkspace.id), "已切换到个人工作区。")}>
                                                连接个人工作区
                                            </Button>
                                        )}
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="ghost"
                                            disabled={busy}
                                            onClick={() => setConfirmAction({ type: "clear", workspaceId: personalWorkspace.id, name: personalWorkspace.name })}
                                        >
                                            清理云副本
                                        </Button>
                                    </div>
                                </div>
                            ) : (
                                <Button type="button" size="sm" disabled={busy} onClick={() => void run(() => createCloudWorkspace("personal", "个人工作区"), "已开启个人工作区同步。")}>
                                    确认开启个人工作区同步
                                </Button>
                            )}
                        </section>

                        {/* 协作工作区 */}
                        <section className="space-y-3 rounded-lg border p-3">
                            <div>
                                <h3 className="flex items-center gap-1.5 text-sm font-medium">
                                    <Users className="size-4" />协作工作区
                                </h3>
                                <p className="mt-0.5 text-xs text-muted-foreground">
                                    仅同步协作区里的共享画布和引用素材；个人原画布、素材库、创作记录、模型渠道与 API Key 留在个人空间。
                                </p>
                            </div>

                            <div className="grid gap-2 sm:grid-cols-2">
                                <form
                                    className="flex gap-1.5"
                                    onSubmit={(event) => {
                                        event.preventDefault();
                                        if (!newSharedName.trim()) return;
                                        void run(async () => {
                                            await createCloudWorkspace("shared", newSharedName.trim());
                                            setNewSharedName("");
                                        }, "协作工作区已创建并连接。");
                                    }}
                                >
                                    <Input value={newSharedName} onChange={(event) => setNewSharedName(event.target.value)} placeholder="新协作区名称" className="h-8 text-xs" />
                                    <Button type="submit" size="sm" variant="outline" disabled={busy || !newSharedName.trim()}>
                                        <Plus className="size-3.5" />新建
                                    </Button>
                                </form>
                                <form
                                    className="flex gap-1.5"
                                    onSubmit={(event) => {
                                        event.preventDefault();
                                        if (!inviteInput.trim()) return;
                                        void run(async () => {
                                            await redeemCloudInvite(inviteInput.trim());
                                            setInviteInput("");
                                        }, "已兑换协同码并加入协作工作区。");
                                    }}
                                >
                                    <Input value={inviteInput} onChange={(event) => setInviteInput(event.target.value)} placeholder="粘贴协同码加入" className="h-8 text-xs" />
                                    <Button type="submit" size="sm" variant="outline" disabled={busy || !inviteInput.trim()}>
                                        兑换
                                    </Button>
                                </form>
                            </div>

                            {sharedWorkspaces.length ? (
                                <ul className="space-y-2">
                                    {sharedWorkspaces.map((ws) => {
                                        const isActive = connected && status.cloudActiveWorkspaceId === ws.id;
                                        return (
                                            <li key={ws.id} className="flex items-center justify-between gap-2 rounded-md border bg-muted/20 px-2.5 py-2 text-xs">
                                                <div className="min-w-0">
                                                    <p className="truncate font-medium text-foreground">
                                                        {ws.name}
                                                        <span className="ml-1.5 font-normal text-muted-foreground">
                                                            {ws.role === "owner" ? "所有者" : "编辑成员"}
                                                        </span>
                                                    </p>
                                                    <p className="text-muted-foreground">
                                                        {ws.memberCount} 人 · {formatQuotaBytes(ws.bytes)}
                                                    </p>
                                                </div>
                                                <div className="flex shrink-0 items-center gap-1">
                                                    {isActive ? (
                                                        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(() => disconnectLanSync(), "已暂停云端同步。")}>
                                                            暂停同步
                                                        </Button>
                                                    ) : (
                                                        <Button type="button" size="sm" disabled={busy} onClick={() => void run(() => connectCloudWorkspace(ws.id), `已切换到协作区「${ws.name}」。`)}>
                                                            进入同步
                                                        </Button>
                                                    )}
                                                </div>
                                            </li>
                                        );
                                    })}
                                </ul>
                            ) : (
                                <p className="text-xs text-muted-foreground">暂无协作工作区。可新建协作区邀请同事，或粘贴同事发来的协同码加入。</p>
                            )}

                            {/* 当前已连接协作工作区的详细管理 */}
                            {connected && activeWorkspace?.kind === "shared" && (
                                <div className="space-y-3 border-t pt-3 text-xs">
                                    <div className="flex items-center justify-between">
                                        <span className="font-medium text-foreground">当前协作区：{activeWorkspace.name}</span>
                                        <span className="text-muted-foreground">密钥代际 v{activeWorkspace.epoch}</span>
                                    </div>

                                    {/* 复制个人画布到协作区 */}
                                    <div className="space-y-1.5">
                                        <p className="font-medium text-foreground">把个人画布复制到此协作区</p>
                                        {personalProjects.length ? (
                                            <div className="flex gap-1.5">
                                                <select
                                                    aria-label="选择个人画布"
                                                    value={selectedCopyProjectId || personalProjects[0]?.id || ""}
                                                    onChange={(event) => setSelectedCopyProjectId(event.target.value)}
                                                    className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2 text-xs"
                                                >
                                                    {personalProjects.map((project) => (
                                                        <option key={project.id} value={project.id}>{project.title || "未命名画布"}</option>
                                                    ))}
                                                </select>
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant="outline"
                                                    disabled={busy}
                                                    onClick={() => {
                                                        const targetId = selectedCopyProjectId || personalProjects[0]?.id;
                                                        if (!targetId) return;
                                                        void run(async () => {
                                                            await copyProjectToCloudWorkspace(targetId, activeWorkspace.id);
                                                        }, "已创建共享副本并加入当前协作工作区，原个人画布保持不变。");
                                                    }}
                                                >
                                                    <FolderPlus className="size-3.5" />复制进去
                                                </Button>
                                            </div>
                                        ) : (
                                            <p className="text-muted-foreground">暂无可复制的个人画布。</p>
                                        )}
                                    </div>

                                    {/* 协同码管理（所有者） */}
                                    {activeWorkspace.role === "owner" && (
                                        <div className="space-y-2">
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="font-medium text-foreground">一次性协同码（24 小时有效）</span>
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant="outline"
                                                    disabled={busy}
                                                    onClick={() => void run(async () => {
                                                        const created = await createCloudInvite(activeWorkspace.id);
                                                        setGeneratedInvite({ code: created.code, expiresAt: created.expiresAt });
                                                    }, "协同码已生成，可复制发给同事兑换。")}
                                                >
                                                    生成协同码
                                                </Button>
                                            </div>
                                            {generatedInvite && (
                                                <div className="space-y-1 rounded-md border bg-muted/30 p-2">
                                                    <div className="flex items-center gap-1.5">
                                                        <Input value={generatedInvite.code} readOnly className="h-7 font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
                                                        <Button type="button" size="sm" variant="outline" onClick={() => void copyText(generatedInvite.code, "协同码已复制")}>
                                                            <Copy className="size-3.5" />复制
                                                        </Button>
                                                    </div>
                                                    <p className="text-muted-foreground">
                                                        有效至 {new Date(generatedInvite.expiresAt).toLocaleString("zh-CN")}，仅可兑换一次。
                                                    </p>
                                                </div>
                                            )}
                                            {activeWorkspace.invites.length > 0 && (
                                                <ul className="space-y-1">
                                                    {activeWorkspace.invites.map((inv) => (
                                                        <li key={inv.id} className="flex items-center justify-between gap-2 rounded bg-muted/30 px-2 py-1">
                                                            <span className="text-muted-foreground">
                                                                有效至 {new Date(inv.expiresAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                                                                {inv.claimedBy ? `（${inv.claimedBy} 正在兑换）` : ""}
                                                            </span>
                                                            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => cancelCloudInvite(activeWorkspace.id, inv.id), "协同码已取消。")}>
                                                                取消
                                                            </Button>
                                                        </li>
                                                    ))}
                                                </ul>
                                            )}
                                        </div>
                                    )}

                                    {/* 成员列表 */}
                                    <div className="space-y-1.5">
                                        <p className="font-medium text-foreground">成员（{activeWorkspace.members.length}）</p>
                                        <ul className="space-y-1">
                                            {activeWorkspace.members.map((member) => (
                                                <li key={member.accountId} className="flex items-center justify-between gap-2 rounded bg-muted/20 px-2 py-1">
                                                    <span>
                                                        {member.username}
                                                        <span className="ml-1.5 text-muted-foreground">
                                                            {member.role === "owner" ? "所有者" : "编辑"}
                                                            {member.accountId === account.id ? " · 我" : ""}
                                                        </span>
                                                    </span>
                                                    {activeWorkspace.role === "owner" && member.role !== "owner" && (
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            variant="ghost"
                                                            disabled={busy}
                                                            onClick={() => setConfirmAction({
                                                                type: "revoke",
                                                                workspaceId: activeWorkspace.id,
                                                                accountId: member.accountId,
                                                                username: member.username,
                                                            })}
                                                        >
                                                            <UserMinus className="size-3.5" />撤销
                                                        </Button>
                                                    )}
                                                </li>
                                            ))}
                                        </ul>
                                    </div>

                                    {/* 清理/解散/退出 */}
                                    <div className="flex flex-wrap justify-end gap-2 pt-1">
                                        {activeWorkspace.role === "owner" ? (
                                            <>
                                                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmAction({ type: "clear", workspaceId: activeWorkspace.id, name: activeWorkspace.name })}>
                                                    清理云副本
                                                </Button>
                                                <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => setConfirmAction({ type: "delete", workspaceId: activeWorkspace.id, name: activeWorkspace.name })}>
                                                    <Trash2 className="size-3.5" />解散协作区
                                                </Button>
                                            </>
                                        ) : (
                                            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => leaveCloudWorkspace(activeWorkspace.id), "已退出该协作工作区，本机副本已保留。")}>
                                                退出协作区
                                            </Button>
                                        )}
                                    </div>
                                </div>
                            )}
                        </section>

                        {/* 二次确认区 */}
                        {confirmAction && (
                            <div role="alertdialog" className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs">
                                {confirmAction.type === "clear" && (
                                    <p>确认清理「{confirmAction.name}」的云端副本？云端加密记录与素材将被清空并释放配额，本机数据不受影响。</p>
                                )}
                                {confirmAction.type === "delete" && (
                                    <p>确认解散协作工作区「{confirmAction.name}」？所有成员将断开同步，已下载到各设备的本机画布副本仍会保留。</p>
                                )}
                                {confirmAction.type === "revoke" && (
                                    <p>确认撤销成员「{confirmAction.username}」？将立即断开其同步连接、拒绝新读写并为后续写入轮换密钥；对方本机已下载副本仍保留。</p>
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
                    </div>
                )}

                {notice && <p role="status" className="text-sm text-emerald-600 dark:text-emerald-400">{notice}</p>}
                {message && <p role="alert" className="text-sm text-destructive">{message}</p>}

                <div className="flex justify-end gap-2">
                    <Dialog.Close asChild><Button type="button" variant="ghost">关闭</Button></Dialog.Close>
                </div>
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>;
}
