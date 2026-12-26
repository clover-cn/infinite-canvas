import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { refreshTrial, useTrialStore } from "@workbench/stores/use-trial-store";
import type { TrialEntry } from "@infinite-canvas/shared/trial";
import { ChevronDown, Cloud, Gift, LogOut, Mail, Monitor, RefreshCw, ShieldCheck, Smartphone, User, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { CLOUD_EMAIL_CODE_COOLDOWN_SECONDS, CLOUD_EMAIL_CODE_LENGTH, type CloudAvailability } from "@infinite-canvas/shared/cloud-sync";
import { CloudSyncError, readCloudAvailability } from "@workbench/services/cloud-collaboration";
import { storage } from "@workbench/services/storage/runtime";
import { isHarmonyWorkbench, isNativeWorkbench, requestHarmonyHuaweiLogin, type HarmonyHuaweiLoginOptions } from "@workbench/services/workbench-device";
import {
    connectCloudWorkspace,
    disconnectLanSync,
    getLanSyncStatus,
    isWorkspaceSyncInProgress,
    loginCloudAccount,
    loginCloudWithHuawei,
    logoutCloudAccount,
    readLocalCloudAvailability,
    refreshCloudWorkspaces,
    registerCloudAccount,
    resetCloudPassword,
    sendCloudBindEmailCode,
    sendCloudEmailCode,
    subscribeLanSyncStatus,
    trialInfo,
    verifyCloudBindEmailCode,
} from "@workbench/services/storage/lan-sync";
import { CloudConnectButton } from "./cloud-connect-button";
import { LegalReader } from "./legal-reader";
import { cloudSyncStageLabel } from "./cloud-sync-stage-label";
import "./cloud-account-dialog.css";
import styles from "./cloud-account-dialog.module.css";

type AuthMode = "login" | "register" | "reset";

type CloudAccountDialogProps = {
    className: string;
    style?: React.CSSProperties;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onOpenCloudSync?: () => void;
    onOpenReferral?: () => void;
};

function useCountdown() {
    const [seconds, setSeconds] = useState(0);
    useEffect(() => {
        if (seconds <= 0) return;
        const timer = window.setTimeout(() => setSeconds((value) => Math.max(0, value - 1)), 1000);
        return () => window.clearTimeout(timer);
    }, [seconds]);
    return [seconds, setSeconds] as const;
}

function TrialCredits({ account }: { account: string }) {
    const { balance, error, channels, account: current } = useTrialStore();
    const [expanded, setExpanded] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [entries, setEntries] = useState<TrialEntry[] | null>();
    useEffect(() => { void refreshTrial(account); }, [account]);
    useEffect(() => {
        if (!expanded) return;
        let active = true;
        setEntries(undefined);
        trialInfo<TrialEntry[]>(account, "transactions").then(rows => {
            if (active) setEntries(rows);
        }).catch(() => { if (active) setEntries(null); });
        return () => { active = false; };
    }, [account, expanded, balance]);
    if (current !== account) return null;

    const handleRefresh = async () => {
        if (refreshing) return;
        setRefreshing(true);
        try {
            await refreshTrial(account);
        } finally {
            setRefreshing(false);
        }
    };

    const hasImagePool = channels.some(channel => channel.groups[0]?.models[0]?.capability === "image");

    return <section className="space-y-3 rounded-xl border border-border/60 bg-muted/30 p-3.5 text-xs text-muted-foreground">
        <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">官方体验额度</span>
            <div className="flex shrink-0 items-center gap-1">
                <Button type="button" size="icon-xs" variant="ghost" aria-label="刷新额度" title="刷新额度" disabled={refreshing} onClick={() => void handleRefresh()}>
                    <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
                </Button>
                <Button type="button" size="xs" variant="ghost" className="gap-1 px-2 text-muted-foreground hover:text-foreground" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                    <span>{expanded ? "收起" : "流水"}</span>
                    <ChevronDown className={`size-3.5 transition-transform ${expanded ? "rotate-180" : ""}`} />
                </Button>
            </div>
        </div>
        <div className="grid grid-cols-2 gap-2">
            <div className="min-w-0 space-y-1 rounded-lg border border-border/50 bg-background/60 px-2.5 py-2">
                <div className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
                    <span>生图体验点</span>
                    {hasImagePool && <span className="shrink-0">1 点/张</span>}
                </div>
                <div className="flex flex-wrap items-baseline gap-x-1">
                    <strong className="text-base font-semibold leading-tight tracking-tight text-foreground tabular-nums">{balance?.available?.toLocaleString() ?? "—"}</strong>
                    <span className="text-[11px] text-muted-foreground">点可用</span>
                </div>
                {balance && <p className="truncate text-[11px] tabular-nums text-muted-foreground">
                    已用 {balance.spent.toLocaleString()} 点
                    {balance.frozen > 0 && <span className="ml-1.5 text-amber-600 dark:text-amber-400">冻结 {balance.frozen}</span>}
                </p>}
            </div>
            <div className="min-w-0 space-y-1 rounded-lg border border-border/50 bg-background/60 px-2.5 py-2">
                <div className="text-[11px] text-muted-foreground">文本与音频</div>
                <div className="flex flex-wrap items-baseline gap-x-1">
                    <strong className="text-base font-semibold leading-tight tracking-tight text-foreground tabular-nums">{balance?.tokenBalance?.toLocaleString() ?? "—"}</strong>
                    <span className="text-[11px] text-muted-foreground">token</span>
                </div>
                {balance && <p className="truncate text-[11px] tabular-nums text-muted-foreground">
                    已用 {balance.tokenSpent?.toLocaleString() ?? "—"} token
                </p>}
            </div>
        </div>
        {error
            ? <p role="alert" className="text-[11px] text-destructive">{error}</p>
            : !channels.length && <p className="text-[11px] text-muted-foreground">暂无可用官方模型</p>}
        {expanded && <div className="thin-scrollbar max-h-48 divide-y divide-border/50 overflow-y-auto border-t border-border/60 pt-1.5 pr-1" role="status">
            {entries === undefined ? <p className="py-3 text-center">正在读取…</p>
                : !entries ? <p className="py-3 text-center text-destructive">流水读取失败</p>
                : !entries.length ? <p className="py-3 text-center">暂无流水</p>
                : entries.map((row, i) => {
                    const pending = row.state === "pending";
                    const released = row.state === "released";
                    const token = row.unit === "token";
                    const amount = pending ? (token ? "生成中" : `冻结 ${row.reserved} 点`)
                        : `${row.delta > 0 ? "+" : ""}${row.delta.toLocaleString()} ${token ? "token" : "点"}`;
                    const amountTone = pending
                        ? "text-amber-600 dark:text-amber-400"
                        : row.delta > 0
                            ? "text-emerald-600 dark:text-emerald-400"
                            : released
                                ? "text-muted-foreground"
                                : "text-foreground";
                    return <div key={i} className="flex items-start justify-between gap-3 py-2">
                        <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="break-all font-medium text-foreground">{[row.pool, row.model, row.reason, released && (token ? "未扣费" : "已释放")].filter(Boolean).join(" · ") || "额度变动"}</div>
                            {row.textUsage && <p className="text-[11px] text-muted-foreground tabular-nums">输入 {row.textUsage.input}{row.textUsage.inputEstimated && "（估算）"} · 输出 {row.textUsage.output} token{row.textUsage.estimated && "（估算）"}</p>}
                            {row.kind === "audio" && <p className="text-[11px] text-muted-foreground tabular-nums">朗读 {row.tokens} token</p>}
                            <time className="block text-[11px] text-muted-foreground/80 tabular-nums">{new Date(row.time).toLocaleString()}</time>
                        </div>
                        <span className={`shrink-0 font-medium tabular-nums ${amountTone}`}>{amount}</span>
                    </div>;
                })}
        </div>}
    </section>;
}

/** 顶栏最右侧独立的云端账号弹窗，支持邮箱密码登录、邮箱验证码注册与忘记密码重置、鸿蒙原生华为账号登录面板联动、绑定邮箱与退出登录。 */
export function CloudAccountDialog({ className, style, open, onOpenChange, onOpenCloudSync, onOpenReferral }: CloudAccountDialogProps) {
    const status = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const serverMode = storage.kind === "server";
    const harmony = isHarmonyWorkbench();
    const [availability, setAvailability] = useState<CloudAvailability>();
    const [availabilityFailed, setAvailabilityFailed] = useState(false);
    const [authMode, setAuthMode] = useState<AuthMode>("login");
    const [accepted, setAccepted] = useState(false);
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [code, setCode] = useState("");
    const [inviteCode, setInviteCode] = useState("");
    const [useEmailForm, setUseEmailForm] = useState(false);
    const [huaweiSheetOpen, setHuaweiSheetOpen] = useState(false);
    const [sendCooldown, setSendCooldown] = useCountdown();
    const [bindOpen, setBindOpen] = useState(false);
    const [bindEmail, setBindEmail] = useState("");
    const [bindCode, setBindCode] = useState("");
    const [bindPassword, setBindPassword] = useState("");
    const [bindCooldown, setBindCooldown] = useCountdown();
    const [bindBusy, setBindBusy] = useState(false);
    const [bindMessage, setBindMessage] = useState("");
    const [bindNotice, setBindNotice] = useState("");
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState("");
    const [notice, setNotice] = useState("");
    const check = useRef<AbortController | null>(null);
    const huaweiFlowToken = useRef(0);

    const account = status.cloudAccount ?? null;
    const sessionExpired = Boolean(account && status.phase === "unauthorized");
    const loggedIn = Boolean(account && !sessionExpired);
    const syncingToDevice = isWorkspaceSyncInProgress(status);
    const cloudOffline = status.kind === "cloud" && status.phase === "offline";
    const workspaceId = status.cloudActiveWorkspaceId;
    const DeviceIcon = isNativeWorkbench() ? Smartphone : Monitor;
    const emailLoginEnabled = availability?.emailLoginEnabled !== false;
    const huaweiLoginEnabled = availability?.huaweiLoginEnabled !== false;

    useEffect(() => {
        check.current?.abort();
        if (!open) {
            huaweiFlowToken.current += 1;
            setAccepted(false);
            setHuaweiSheetOpen(false);
            setUseEmailForm(false);
            setBindOpen(false);
            return;
        }
        setAvailability(undefined);
        setAvailabilityFailed(false);
        setMessage("");
        setNotice("");
        const controller = new AbortController();
        check.current = controller;
        const loader = serverMode ? readLocalCloudAvailability(controller.signal) : readCloudAvailability(controller.signal);
        void loader.then((info) => {
            if (controller.signal.aborted) return;
            setAvailability(info);
            setAvailabilityFailed(false);
            if (info.enabled && account && !sessionExpired) void refreshCloudWorkspaces().catch(() => {});
        }, () => {
            if (controller.signal.aborted) return;
            setAvailability({ enabled: false, registrationEnabled: false });
            setAvailabilityFailed(true);
            setMessage("无法连接云服务，请检查网络后重新打开。");
        });
        return () => controller.abort();
    }, [open, serverMode]);

    async function launchHarmonyHuaweiFlow(initialOptions?: HarmonyHuaweiLoginOptions) {
        const token = ++huaweiFlowToken.current;
        let nextOptions: HarmonyHuaweiLoginOptions | undefined = initialOptions;
        while (token === huaweiFlowToken.current) {
            setHuaweiSheetOpen(true);
            let outcome;
            try {
                outcome = await requestHarmonyHuaweiLogin(nextOptions);
            } catch (error) {
                if (token !== huaweiFlowToken.current) return;
                setHuaweiSheetOpen(false);
                setUseEmailForm(true);
                setMessage(error instanceof Error ? error.message : "华为账号登录失败，请使用邮箱登录。");
                return;
            }
            if (token !== huaweiFlowToken.current) return;
            if (outcome.action === "cancelled") {
                setHuaweiSheetOpen(false);
                onOpenChange(false);
                return;
            }
            if (outcome.action === "email") {
                setHuaweiSheetOpen(false);
                setUseEmailForm(true);
                setMessage("");
                setNotice("");
                return;
            }
            setHuaweiSheetOpen(false);
            setBusy(true);
            setMessage("");
            setNotice("");
            try {
                await loginCloudWithHuawei(outcome.authorizationCode, outcome.inviteCode);
                if (token !== huaweiFlowToken.current) return;
                setInviteCode("");
                return;
            } catch (error) {
                if (token !== huaweiFlowToken.current) return;
                const needInvite = error instanceof CloudSyncError && error.code === "INVITE_REQUIRED";
                nextOptions = {
                    inviteRequired: needInvite || Boolean(nextOptions?.inviteRequired),
                    inviteCode: outcome.inviteCode ?? "",
                    hint: error instanceof Error ? error.message : "华为账号登录失败，请稍后重试。",
                };
            } finally {
                if (token === huaweiFlowToken.current) setBusy(false);
            }
        }
    }

    // 鸿蒙端未登录且启用了华为账号登录时，按华为开放登录规范优先展示原生华为账号登录面板（不受云端协同开关限制）。
    useEffect(() => {
        if (!open || loggedIn || !harmony || useEmailForm || huaweiSheetOpen || busy) return;
        if (!availability || availabilityFailed || !huaweiLoginEnabled) return;
        const hint = sessionExpired ? (status.error || "登录会话已过期，请重新登录。") : undefined;
        void launchHarmonyHuaweiFlow(hint ? { hint } : undefined);
    }, [open, loggedIn, harmony, useEmailForm, huaweiSheetOpen, busy, availability, availabilityFailed, huaweiLoginEnabled, sessionExpired]);

    async function run(action: () => Promise<unknown>, successText = "", onError?: (error: unknown) => void) {
        try {
            setBusy(true);
            setMessage("");
            setNotice("");
            await action();
            if (successText) setNotice(successText);
        } catch (error) {
            onError?.(error);
            setMessage(error instanceof Error ? error.message : "操作失败，请重试。");
        } finally {
            setBusy(false);
        }
    }

    const switchMode = (next: AuthMode) => {
        setAuthMode(next);
        setCode("");
        setPassword("");
        setMessage("");
        setNotice("");
    };

    const handleSendCode = (purpose: "register" | "reset") => {
        if (!accepted) return setMessage("请先阅读并同意用户服务协议和隐私政策。");
        if (!email.trim()) {
            setMessage("请输入邮箱地址。");
            return;
        }
        if (purpose === "register" && availability && !availability.registrationEnabled && !inviteCode.trim()) {
            setMessage("当前未开放公开注册，请先填写管理员发放的一次性注册码。");
            return;
        }
        void run(async () => {
            const result = await sendCloudEmailCode(email, purpose, purpose === "register" ? inviteCode || undefined : undefined);
            setSendCooldown(result.cooldownSeconds || CLOUD_EMAIL_CODE_COOLDOWN_SECONDS);
        }, "验证码已发送至邮箱，请在 5 分钟内查收并输入。", (error) => {
            if (error instanceof CloudSyncError && error.status === 429 && error.retryAfterMs) {
                setSendCooldown(Math.max(1, Math.ceil(error.retryAfterMs / 1000)));
            }
        });
    };

    async function runBind(action: () => Promise<unknown>, successText = "", onError?: (error: unknown) => void) {
        try {
            setBindBusy(true);
            setBindMessage("");
            setBindNotice("");
            await action();
            if (successText) setBindNotice(successText);
        } catch (error) {
            onError?.(error);
            setBindMessage(error instanceof Error ? error.message : "操作失败，请重试。");
        } finally {
            setBindBusy(false);
        }
    }

    const handleSendBindCode = () => {
        if (!bindEmail.trim()) {
            setBindMessage("请输入要绑定的邮箱地址。");
            return;
        }
        void runBind(async () => {
            const result = await sendCloudBindEmailCode(bindEmail);
            setBindCooldown(result.cooldownSeconds || CLOUD_EMAIL_CODE_COOLDOWN_SECONDS);
        }, "绑定验证码已发送至邮箱，请在 5 分钟内查收并输入。", (error) => {
            if (error instanceof CloudSyncError && error.status === 429 && error.retryAfterMs) {
                setBindCooldown(Math.max(1, Math.ceil(error.retryAfterMs / 1000)));
            }
        });
    };

    const triggerTitle = loggedIn
        ? `账号：${account!.email || account!.username}`
        : sessionExpired
            ? "账号登录已过期，点击重新登录"
            : "登录 / 注册账号";

    const dialogVisible = open && !huaweiSheetOpen && !bindOpen;

    return <>
    <Dialog.Root open={dialogVisible} onOpenChange={(next) => { if (!huaweiSheetOpen && !bindOpen) onOpenChange(next); }}>
        <Dialog.Trigger asChild>
            <button type="button" className={`${className} relative`} style={style} title={triggerTitle} aria-label={triggerTitle}>
                <User className="size-4" />
                {sessionExpired && <span className="absolute right-1 top-1 size-1.5 rounded-full bg-amber-500" aria-hidden />}
            </button>
        </Dialog.Trigger>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1200] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1200] max-h-[90dvh] w-[min(420px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 space-y-4 overflow-auto rounded-2xl border bg-popover p-5 text-popover-foreground shadow-xl">
                <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                        <Dialog.Title className="text-base font-semibold tracking-tight">
                            {loggedIn ? "账户管理" : authMode === "reset" ? "忘记密码" : "账号登录"}
                        </Dialog.Title>
                        <Dialog.Description className="text-xs text-muted-foreground">
                            {loggedIn
                                ? "已登录账号可在多端直接接续个人工作区同步。"
                                : authMode === "reset"
                                    ? "通过邮箱验证码重设登录密码，原有云端加密数据可继续正常访问。"
                                    : "登录同一账号即可在 Web、Android、鸿蒙、CLI 和桌面端自动接续同步。"}
                        </Dialog.Description>
                    </div>
                    <Dialog.Close asChild>
                        <Button type="button" size="icon-xs" variant="ghost" aria-label="关闭">
                            <X className="size-4" />
                        </Button>
                    </Dialog.Close>
                </div>

                {availability === undefined ? (
                    <p className="text-sm text-muted-foreground" role="status">正在检查云服务…</p>
                ) : availabilityFailed && !loggedIn ? (
                    <p className="text-sm text-muted-foreground" role="status">无法连接云服务，本机功能可继续正常使用。</p>
                ) : loggedIn ? (
                    <div className="space-y-3">
                        <div className="space-y-1.5 rounded-xl border border-border/60 bg-muted/30 p-3.5 text-sm">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <p className="break-all font-medium text-foreground">{account!.username}</p>
                                {account!.huaweiLinked && (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground">
                                        <ShieldCheck className="size-3" />华为账号
                                    </span>
                                )}
                            </div>
                            {(!account!.email || account!.email !== account!.username) && (
                                <p className="break-all text-xs text-muted-foreground">
                                    {account!.email ? `绑定邮箱：${account!.email}` : "尚未绑定邮箱"}
                                </p>
                            )}
                            <p className="text-xs text-muted-foreground">
                                {!availability.enabled
                                    ? "云端协同暂未开启，官方体验额度与本机功能可正常使用"
                                    : status.kind === "cloud" && status.cloudWorkspace
                                        ? `当前已连接：${status.cloudWorkspace.name}（${status.cloudWorkspace.kind === "personal" ? "个人工作区" : "协作工作区"}）`
                                        : `已关联 ${(status.cloudWorkspaces ?? []).length} 个云端工作区`}
                            </p>
                        </div>

                        {!account!.email && (
                            <section className="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/20 px-3.5 py-2.5">
                                <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                                    <Mail className="size-3.5 shrink-0" />绑定邮箱以支持多端登录
                                </span>
                                <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => {
                                        setBindMessage("");
                                        setBindNotice("");
                                        setBindOpen(true);
                                    }}
                                >
                                    去绑定
                                </Button>
                            </section>
                        )}

                        <TrialCredits key={account!.id} account={account!.id} />
                        {onOpenReferral && (
                            <section className="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/20 px-3.5 py-2.5">
                                <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                                    <Gift className="size-3.5 shrink-0" />邀请好友共享体验点与 token
                                </span>
                                <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => {
                                        onOpenChange(false);
                                        onOpenReferral();
                                    }}
                                >
                                    去邀请
                                </Button>
                            </section>
                        )}
                        {syncingToDevice && (
                            <div className="space-y-2 rounded-lg bg-muted/30 p-3 text-center text-xs text-muted-foreground">
                                <div aria-hidden="true" className="mx-auto flex max-w-48 items-center gap-3">
                                    <Cloud className="size-5 shrink-0" />
                                    <div className="relative h-0.5 flex-1 overflow-hidden rounded-full bg-border">
                                        <div className={`${styles.transfer} cloud-account-sync-flow absolute inset-y-0 w-1/3 rounded-full bg-linear-to-r from-transparent to-sky-500 dark:to-sky-400`} />
                                    </div>
                                    <DeviceIcon className="size-5 shrink-0" />
                                </div>
                                <p role="status">{cloudSyncStageLabel(status.cloudSyncStage)}</p>
                                {status.kind === "cloud" && (
                                    <Button type="button" size="sm" variant="ghost" disabled={busy}
                                        onClick={() => void run(disconnectLanSync, "已暂停云端同步。")}>暂停同步</Button>
                                )}
                            </div>
                        )}
                        {cloudOffline && (
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/30 p-3">
                                <div role="status" className="min-w-0 space-y-1 text-xs text-muted-foreground">
                                    <p className="font-medium text-foreground">云端同步暂时离线</p>
                                    {status.error && <p className="wrap-anywhere">{status.error}</p>}
                                </div>
                                {workspaceId && (
                                    <CloudConnectButton key={workspaceId} type="button" size="sm" variant="outline" disabled={busy}
                                        resetGeneration={status.cloudWorkspaces?.find((ws) => ws.id === workspaceId)?.resetGeneration}
                                        onConnect={(generation) => void run(() => connectCloudWorkspace(workspaceId, undefined, generation))}>
                                        重试同步
                                    </CloudConnectButton>
                                )}
                            </div>
                        )}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            {onOpenCloudSync && availability.enabled && (
                                <Button
                                    type="button"
                                    variant="outline"
                                    disabled={busy}
                                    onClick={() => {
                                        onOpenChange(false);
                                        onOpenCloudSync();
                                    }}
                                >
                                    <Cloud className="size-4" />管理云端同步
                                </Button>
                            )}
                            <Button type="button" variant="outline" className="ml-auto" disabled={busy} onClick={() => void run(() => logoutCloudAccount(), "已退出登录并停止云同步连接。")}>
                                <LogOut className="size-4" />退出登录
                            </Button>
                        </div>
                    </div>
                ) : harmony && huaweiLoginEnabled && !useEmailForm ? (
                    <p className="text-sm text-muted-foreground" role="status">正在完成华为账号登录…</p>
                ) : (
                    <div className="space-y-3">
                        {sessionExpired && (
                            <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">
                                <span>{status.error || "登录会话已过期，请重新登录。"}</span>
                                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => logoutCloudAccount())}>清除会话</Button>
                            </div>
                        )}
                        {status.cloudHasLegacyPairing && (
                            <div role="status" className="space-y-1 rounded-lg border bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground">
                                <p className="font-medium text-foreground">检测到本机存在旧版配对云同步配置</p>
                                <p>本机画布、素材和配置已完整保留。请确认本机副本完整后登录账号，再在「云端同步」中建立新的个人账号工作区与新密钥。</p>
                            </div>
                        )}

                        {authMode !== "reset" && (
                            <div className="flex gap-1 rounded-lg bg-muted/60 p-1">
                                {([
                                    ["login", "登录"],
                                    ["register", "注册"],
                                ] as const).map(([tab, label]) => (
                                    <button
                                        key={tab}
                                        type="button"
                                        className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition ${authMode === tab ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
                                        onClick={() => switchMode(tab)}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </div>
                        )}

                        <form
                            className="space-y-3"
                            onSubmit={(event) => {
                                event.preventDefault();
                                if (!accepted) return setMessage("请先阅读并同意用户服务协议和隐私政策。");
                                if (authMode === "login") {
                                    void run(async () => {
                                        await loginCloudAccount(email, password);
                                        setPassword("");
                                    });
                                } else if (authMode === "register") {
                                    void run(async () => {
                                        await registerCloudAccount(email, code, password, availability.registrationEnabled ? undefined : inviteCode);
                                        setCode("");
                                        setPassword("");
                                        setInviteCode("");
                                    });
                                } else {
                                    void run(async () => {
                                        await resetCloudPassword(email, code, password);
                                        setCode("");
                                        setPassword("");
                                        setAuthMode("login");
                                    }, "密码已重置并重新登录。");
                                }
                            }}
                        >
                            {authMode === "register" && !availability.registrationEnabled && (
                                <p className="rounded-lg bg-muted/40 p-2.5 text-xs leading-relaxed text-muted-foreground">
                                    当前未开放公开注册，请先填写管理员发放的一次性注册码，再获取邮箱验证码完成注册。
                                </p>
                            )}

                            <label className="block space-y-1 text-sm">
                                <span>邮箱</span>
                                <Input
                                    type="email"
                                    value={email}
                                    onChange={(event) => setEmail(event.target.value)}
                                    placeholder="输入邮箱地址"
                                    autoComplete="email"
                                    required
                                />
                            </label>

                            {authMode === "register" && !availability.registrationEnabled && (
                                <label className="block space-y-1 text-sm">
                                    <span>一次性注册码</span>
                                    <Input
                                        value={inviteCode}
                                        onChange={(event) => setInviteCode(event.target.value)}
                                        placeholder="输入管理员发放的注册码（reg1.…）"
                                        autoComplete="off"
                                        required
                                    />
                                </label>
                            )}

                            {authMode !== "login" && (
                                <label className="block space-y-1 text-sm">
                                    <span>邮箱验证码</span>
                                    <div className="flex items-center gap-2">
                                        <Input
                                            value={code}
                                            onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, CLOUD_EMAIL_CODE_LENGTH))}
                                            placeholder={`输入 ${CLOUD_EMAIL_CODE_LENGTH} 位数字验证码`}
                                            inputMode="numeric"
                                            autoComplete="one-time-code"
                                            maxLength={CLOUD_EMAIL_CODE_LENGTH}
                                            required
                                        />
                                        <Button
                                            type="button"
                                            variant="outline"
                                            className="shrink-0"
                                            disabled={busy || sendCooldown > 0 || !emailLoginEnabled}
                                            onClick={() => handleSendCode(authMode === "reset" ? "reset" : "register")}
                                        >
                                            {sendCooldown > 0 ? `${sendCooldown}s 后重发` : "获取验证码"}
                                        </Button>
                                    </div>
                                </label>
                            )}

                            <label className="block space-y-1 text-sm">
                                <span className="flex items-center justify-between gap-2">
                                    <span>{authMode === "reset" ? "新密码" : "密码"}</span>
                                    {authMode === "login" && (
                                        <button
                                            type="button"
                                            className="text-xs font-normal text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                                            onClick={() => switchMode("reset")}
                                        >
                                            忘记密码？
                                        </button>
                                    )}
                                </span>
                                <Input
                                    type="password"
                                    value={password}
                                    onChange={(event) => setPassword(event.target.value)}
                                    placeholder="至少 8 位字符"
                                    autoComplete={authMode === "login" ? "current-password" : "new-password"}
                                    required
                                />
                            </label>

                            {authMode !== "login" && !emailLoginEnabled && (
                                <p className="rounded-lg bg-muted/40 p-2.5 text-xs text-muted-foreground">
                                    云服务暂未配置邮箱发信服务，请联系管理员配置 SMTP 后再发送验证码。
                                </p>
                            )}

                            <div className="flex items-start gap-2 text-xs leading-6 text-muted-foreground">
                                <input type="checkbox" aria-label="同意用户服务协议和隐私政策" className="mt-1 size-4 shrink-0 accent-primary"
                                    checked={accepted} disabled={busy} onChange={event => { setAccepted(event.target.checked); setMessage(""); }} />
                                <span>我已阅读并同意<LegalReader id="terms" />和<LegalReader id="privacy" /></span>
                            </div>
                            <Button type="submit" className="w-full" disabled={busy || (authMode !== "login" && !emailLoginEnabled)}>
                                {busy
                                    ? "处理中…"
                                    : authMode === "login"
                                        ? "登录"
                                        : authMode === "register"
                                            ? "注册账号"
                                            : "重置密码并登录"}
                            </Button>

                            {authMode === "reset" && (
                                <div className="pt-0.5 text-center">
                                    <button
                                        type="button"
                                        className="text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                                        disabled={busy}
                                        onClick={() => switchMode("login")}
                                    >
                                        返回登录
                                    </button>
                                </div>
                            )}

                            {harmony && huaweiLoginEnabled && (
                                <div className="pt-1 text-center">
                                    <button
                                        type="button"
                                        className="text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                                        disabled={busy}
                                        onClick={() => {
                                            setMessage("");
                                            setNotice("");
                                            setUseEmailForm(false);
                                        }}
                                    >
                                        返回华为账号登录
                                    </button>
                                </div>
                            )}
                        </form>
                    </div>
                )}

                {notice && <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">{notice}</p>}
                {message && <p role="alert" className="text-xs text-destructive">{message}</p>}
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={open && loggedIn && bindOpen} onOpenChange={(next) => { if (!next) setBindOpen(false); }}>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1200] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1200] max-h-[90dvh] w-[min(420px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 space-y-4 overflow-auto rounded-2xl border bg-popover p-5 text-popover-foreground shadow-xl">
                <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                        <Dialog.Title className="text-base font-semibold tracking-tight">绑定邮箱</Dialog.Title>
                        <Dialog.Description className="text-xs text-muted-foreground">
                            绑定邮箱并设置登录密码后，可在 Web、桌面端和 Android 使用该邮箱登录同一账号。
                        </Dialog.Description>
                    </div>
                    <Dialog.Close asChild>
                        <Button type="button" size="icon-xs" variant="ghost" aria-label="关闭">
                            <X className="size-4" />
                        </Button>
                    </Dialog.Close>
                </div>

                <form
                    className="space-y-3"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void runBind(async () => {
                            await verifyCloudBindEmailCode(bindEmail, bindCode, bindPassword);
                            setBindEmail("");
                            setBindCode("");
                            setBindPassword("");
                            setBindOpen(false);
                            setMessage("");
                            setNotice("邮箱绑定成功，现在可在其他端使用此邮箱与密码登录同一账号。");
                        });
                    }}
                >
                    <label className="block space-y-1 text-sm">
                        <span>邮箱</span>
                        <Input
                            type="email"
                            value={bindEmail}
                            onChange={(event) => setBindEmail(event.target.value)}
                            placeholder="输入邮箱地址"
                            autoComplete="email"
                            required
                        />
                    </label>
                    <label className="block space-y-1 text-sm">
                        <span>邮箱验证码</span>
                        <div className="flex items-center gap-2">
                            <Input
                                value={bindCode}
                                onChange={(event) => setBindCode(event.target.value.replace(/\D/g, "").slice(0, CLOUD_EMAIL_CODE_LENGTH))}
                                placeholder={`输入 ${CLOUD_EMAIL_CODE_LENGTH} 位数字验证码`}
                                inputMode="numeric"
                                autoComplete="one-time-code"
                                maxLength={CLOUD_EMAIL_CODE_LENGTH}
                                required
                            />
                            <Button
                                type="button"
                                variant="outline"
                                className="shrink-0"
                                disabled={bindBusy || bindCooldown > 0 || !emailLoginEnabled}
                                onClick={handleSendBindCode}
                            >
                                {bindCooldown > 0 ? `${bindCooldown}s 后重发` : "获取验证码"}
                            </Button>
                        </div>
                    </label>
                    <label className="block space-y-1 text-sm">
                        <span>登录密码</span>
                        <Input
                            type="password"
                            value={bindPassword}
                            onChange={(event) => setBindPassword(event.target.value)}
                            placeholder="至少 8 位字符"
                            autoComplete="new-password"
                            required
                        />
                    </label>
                    {!emailLoginEnabled && (
                        <p className="rounded-lg bg-muted/40 p-2.5 text-xs text-muted-foreground">
                            云服务暂未配置邮箱发信服务，暂时无法发送验证码。
                        </p>
                    )}
                    <Button type="submit" className="w-full" disabled={bindBusy || !emailLoginEnabled}>
                        {bindBusy ? "处理中…" : "确认绑定邮箱"}
                    </Button>
                </form>

                {bindNotice && <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">{bindNotice}</p>}
                {bindMessage && <p role="alert" className="text-xs text-destructive">{bindMessage}</p>}
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>
    </>;
}
