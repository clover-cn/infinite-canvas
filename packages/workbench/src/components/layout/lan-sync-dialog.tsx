import { useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, ExternalLink, History, Network, ScanLine, ShieldAlert, Unlink, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { canSwitchSync, disconnectLanSync, getLanSyncStatus, pairLanSync, subscribeLanSyncStatus, switchSync } from "@workbench/services/storage/lan-sync";
import { storage } from "@workbench/services/storage/runtime";
import { canUseCanvas, isNativeWorkbench } from "@workbench/services/workbench-device";

type Scanner = { scan?: () => void; postMessage?: (command: string) => void; onmessage?: (event: MessageEvent<string>) => void };
type Pairing = { address: string; code: string; fingerprint: string };
const phaseBadge = {
    idle: "未连接",
    connecting: "正在同步",
    syncing: "正在同步",
    online: "已连接",
    offline: "暂时离线",
    unauthorized: "配对已失效",
    revoked: "权限已撤销",
};
const phaseDetail = {
    idle: "未连接到局域网主机。",
    connecting: "正在与局域网主机同步数据…",
    syncing: "正在与局域网主机同步数据…",
    online: "已与局域网主机建立实时同步。",
    offline: "暂时离线。修改会保存在此设备，重连后继续同步。",
    unauthorized: "配对已失效，请在主机重新生成配对码。",
    revoked: "工作区访问权限已撤销。",
};

function parseLanHttpsOrigin(value: string) {
    try {
        const url = new URL(value.trim());
        if (url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash
            && /^(\d{1,3}\.){3}\d{1,3}$/.test(url.hostname)
            && /^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(url.hostname)) {
            return url.origin;
        }
    } catch { /* 忽略未输完的地址 */ }
    return "";
}

type LanSyncDialogProps = {
    className: string;
    style?: React.CSSProperties;
    /** 外部受控开关状态，用于移动端收进「更多」菜单后在外层持久挂载弹窗。 */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** 隐藏触发按钮，仅保留弹窗本体。 */
    hideTrigger?: boolean;
};

export function LanSyncDialog({ className, style, open: controlledOpen, onOpenChange, hideTrigger = false }: LanSyncDialogProps) {
    const status = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const native = isNativeWorkbench();
    const serverMode = storage.kind === "server";
    const needsFingerprint = native || serverMode;
    const hostSharing = serverMode && Boolean(status.hostSharing);
    const scanner = native ? (window as Window & { CanvasLanScan?: Scanner }).CanvasLanScan : undefined;
    const [innerOpen, setInnerOpen] = useState(false);
    const open = controlledOpen ?? innerOpen;
    const [address, setAddress] = useState("");
    const [code, setCode] = useState("");
    const [fingerprint, setFingerprint] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [saved, setSaved] = useState(false);
    const trustOrigin = !needsFingerprint ? parseLanHttpsOrigin(address) : "";
    const unsupportedWebOrigin = !needsFingerprint && typeof window !== "undefined"
        && window.location.protocol === "http:"
        && window.location.hostname !== "localhost"
        && window.location.hostname !== "127.0.0.1";

    function changeOpen(next: boolean) {
        if (controlledOpen === undefined) setInnerOpen(next);
        onOpenChange?.(next);
    }

    useEffect(() => {
        if (!open) return;
        setError("");
        void canSwitchSync("lan").then(setSaved, () => setSaved(false));
    }, [open]);

    useEffect(() => {
        if (!open || !scanner) return;
        const read = (value: string) => {
            try {
                const result = JSON.parse(value) as Pairing & { type?: string };
                if (result.type === "capture") { setError("请在灵感采集中扫描此二维码。"); return; }
                if (typeof result.address !== "string" || typeof result.code !== "string" || typeof result.fingerprint !== "string") throw new Error();
                setAddress(result.address);
                setCode(result.code);
                setFingerprint(result.fingerprint);
                setError("");
            } catch { setError("无法读取工作区二维码，也可以手动输入。"); }
        };
        const receive = (event: Event) => read((event as CustomEvent<string>).detail);
        if (scanner.postMessage) scanner.onmessage = (event) => read(event.data);
        window.addEventListener("canvas-lan-scan", receive);
        return () => { window.removeEventListener("canvas-lan-scan", receive); if (scanner.postMessage) scanner.onmessage = undefined; };
    }, [open, scanner]);

    async function submit(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        setBusy(true);
        setError("");
        try {
            await pairLanSync(address, code, fingerprint);
            setCode("");
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "连接失败，请重试。");
        } finally { setBusy(false); }
    }

    async function disconnect() {
        setBusy(true);
        setError("");
        try {
            await disconnectLanSync();
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "断开同步失败，请重试。");
        } finally { setBusy(false); }
    }

    const isLan = status.kind === "lan";
    const isConnectedView = isLan && Boolean(status.address) && status.phase !== "unauthorized";
    const lanSyncing = isLan && (status.phase === "connecting" || status.phase === "syncing");
    const lanAttention = isLan && (status.phase === "offline" || status.phase === "unauthorized");
    const showTriggerDot = lanSyncing || lanAttention;

    const badgeLabel = hostSharing
        ? "本机共享中"
        : isLan
            ? phaseBadge[status.phase]
            : "未连接";

    const statusDotClass = hostSharing || (isLan && status.phase === "online")
        ? "bg-emerald-500"
        : lanSyncing
            ? "bg-sky-500 motion-safe:animate-pulse"
            : lanAttention
                ? "bg-amber-500"
                : "bg-muted-foreground/45";

    const triggerTitle = hostSharing
        ? "局域网同步（本机正在共享）"
        : isLan && status.phase === "online"
            ? "局域网同步（已连接）"
            : lanAttention
                ? `局域网同步（${phaseBadge[status.phase]}）`
                : "局域网同步";

    const showReconnectSaved = saved && !isLan;
    const showQuickActions = showReconnectSaved || Boolean(scanner);

    return (
        <Dialog.Root open={open} onOpenChange={changeOpen}>
            {!hideTrigger && (
                <Dialog.Trigger asChild>
                    <button type="button" className={`${className} relative`} style={style} title={triggerTitle} aria-label={triggerTitle}>
                        <Network className="size-4" />
                        {showTriggerDot ? <span className={`pointer-events-none absolute right-1 top-1 size-1.5 rounded-full ${statusDotClass}`} aria-hidden /> : null}
                    </button>
                </Dialog.Trigger>
            )}
            <Dialog.Portal>
                <Dialog.Overlay className="fixed inset-0 z-[1200] bg-black/45" />
                <Dialog.Content className="fixed left-1/2 top-1/2 z-[1200] max-h-[90dvh] w-[min(450px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border bg-popover p-5 text-popover-foreground shadow-xl outline-none">
                    {/* 顶栏标题、状态胶囊与关闭 */}
                    <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                                <Dialog.Title className="shrink-0 text-base font-semibold tracking-tight">局域网同步</Dialog.Title>
                                <span
                                    role="status"
                                    className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                                >
                                    <span className={`size-1.5 shrink-0 rounded-full ${statusDotClass}`} aria-hidden />
                                    <span>{badgeLabel}</span>
                                </span>
                            </div>
                            <Dialog.Description className="text-xs leading-relaxed text-muted-foreground">
                                连接后，{canUseCanvas() ? "画布、" : ""}创作记录、资产、模型渠道（含 API Key）和自定义调用脚本会与共享工作区合并。
                            </Dialog.Description>
                        </div>
                        <Dialog.Close asChild>
                            <Button type="button" size="icon-xs" variant="ghost" className="shrink-0" aria-label="关闭">
                                <X className="size-4" />
                            </Button>
                        </Dialog.Close>
                    </div>

                    <div className="mt-4 space-y-3.5">
                        {hostSharing ? (
                            <>
                                <div role="status" className="rounded-xl border border-border/60 bg-muted/35 p-3.5 text-sm">
                                    <p className="font-medium text-foreground">
                                        本机已开启局域网共享{status.hostAddress ? `（${status.hostAddress}）` : ""}
                                    </p>
                                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                                        不能同时连接其他局域网主机。如需连接其他主机，请先前往「局域网工作区」关闭本机共享。
                                    </p>
                                </div>
                                <div className="flex justify-end">
                                    <Button asChild size="sm" variant="outline">
                                        <Link to="/lan" onClick={() => changeOpen(false)}>前往局域网工作区</Link>
                                    </Button>
                                </div>
                            </>
                        ) : (
                            <>
                                {status.kind === "cloud" && (
                                    <div role="status" className="rounded-xl border border-border/60 bg-muted/35 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
                                        当前正在使用云端同步，连接局域网主机后会切换同步方式。
                                    </div>
                                )}

                                {isLan && status.phase === "unauthorized" && (
                                    <div role="status" className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-foreground">
                                        <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                                        <p className="min-w-0 flex-1">{status.error ?? phaseDetail.unauthorized}</p>
                                    </div>
                                )}

                                {isConnectedView ? (
                                    <div className="space-y-3.5">
                                        <div className="space-y-2 rounded-xl border border-border/60 bg-muted/30 p-3.5">
                                            <div className="text-[11px] font-medium text-muted-foreground">当前主机地址</div>
                                            <p className="break-all font-mono text-sm font-medium text-foreground">{status.address}</p>
                                            <p role="status" className="border-t border-border/50 pt-2 text-xs leading-relaxed text-muted-foreground">
                                                {status.error ?? phaseDetail[status.phase]}
                                            </p>
                                        </div>
                                        {error && (
                                            <div role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/8 px-3 py-2.5 text-xs text-destructive">
                                                <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                                                <p className="min-w-0 flex-1 wrap-anywhere">{error}</p>
                                            </div>
                                        )}
                                        <div className="flex items-center justify-end">
                                            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void disconnect()}>
                                                <Unlink className="size-3.5" />
                                                断开同步
                                            </Button>
                                        </div>
                                    </div>
                                ) : (
                                    <form onSubmit={submit} className="space-y-3.5">
                                        {showQuickActions && (
                                            <>
                                                <div className={`grid gap-2 ${showReconnectSaved && scanner ? "grid-cols-2" : "grid-cols-1"}`}>
                                                    {scanner && (
                                                        <Button
                                                            type="button"
                                                            variant="outline"
                                                            size="sm"
                                                            className="h-9 w-full justify-center"
                                                            disabled={busy}
                                                            onClick={() => {
                                                                if (scanner.scan) scanner.scan();
                                                                else scanner.postMessage?.("scan");
                                                            }}
                                                        >
                                                            <ScanLine className="size-4" />
                                                            扫码配对
                                                        </Button>
                                                    )}
                                                    {showReconnectSaved && (
                                                        <Button
                                                            type="button"
                                                            variant="outline"
                                                            size="sm"
                                                            className="h-9 w-full justify-center"
                                                            disabled={busy}
                                                            onClick={() => {
                                                                setBusy(true);
                                                                setError("");
                                                                void switchSync("lan")
                                                                    .catch((reason) => setError(reason instanceof Error ? reason.message : "无法切换同步方式。"))
                                                                    .finally(() => setBusy(false));
                                                            }}
                                                        >
                                                            <History className="size-4" />
                                                            连回上次主机
                                                        </Button>
                                                    )}
                                                </div>
                                                <div className="flex items-center gap-2.5 text-[11px] text-muted-foreground">
                                                    <span className="h-px flex-1 bg-border/70" />
                                                    <span>或手动输入配对信息</span>
                                                    <span className="h-px flex-1 bg-border/70" />
                                                </div>
                                            </>
                                        )}

                                        <div className="space-y-3">
                                            <label className="block space-y-1.5">
                                                <span className="block text-xs font-medium text-muted-foreground">主机 HTTPS 地址</span>
                                                <Input
                                                    className="h-9 font-mono text-xs sm:text-sm"
                                                    value={address}
                                                    onChange={(event) => setAddress(event.target.value)}
                                                    placeholder="https://192.168.1.20:17371"
                                                    required
                                                />
                                            </label>

                                            {!needsFingerprint && (
                                                <div className="space-y-1.5 rounded-xl border border-border/60 bg-muted/35 p-3 text-xs leading-relaxed text-muted-foreground">
                                                    {unsupportedWebOrigin && (
                                                        <p className="font-medium text-destructive">
                                                            当前网页为局域网 HTTP 地址，主机仅允许 HTTPS 或 localhost / 127.0.0.1 发起配对。
                                                        </p>
                                                    )}
                                                    <p>网页端首次连接自签名主机前，请先在新标签页打开主机 HTTPS 地址，在安全提示页点「高级 → 继续前往」，看到「局域网同步服务已启用」后再回来配对。</p>
                                                    {trustOrigin && (
                                                        <a
                                                            href={trustOrigin}
                                                            target="_blank"
                                                            rel="noopener noreferrer"
                                                            className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4 hover:opacity-80"
                                                        >
                                                            <span>先打开 {trustOrigin} 信任证书</span>
                                                            <ExternalLink className="size-3.5 shrink-0" />
                                                        </a>
                                                    )}
                                                </div>
                                            )}

                                            <label className="block space-y-1.5">
                                                <span className="block text-xs font-medium text-muted-foreground">一次性配对码</span>
                                                <Input
                                                    className="h-9 font-mono text-xs sm:text-sm"
                                                    value={code}
                                                    onChange={(event) => setCode(event.target.value)}
                                                    placeholder="输入主机生成的一次性配对码"
                                                    autoComplete="off"
                                                    required
                                                />
                                            </label>

                                            {needsFingerprint && (
                                                <label className="block space-y-1.5">
                                                    <span className="block text-xs font-medium text-muted-foreground">证书 SHA-256 指纹</span>
                                                    <Input
                                                        className="h-9 font-mono text-xs sm:text-sm"
                                                        value={fingerprint}
                                                        onChange={(event) => setFingerprint(event.target.value)}
                                                        placeholder="输入 64 位 SHA-256 指纹"
                                                        autoComplete="off"
                                                        required
                                                    />
                                                </label>
                                            )}
                                        </div>

                                        {error && (
                                            <div role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/8 px-3 py-2.5 text-xs text-destructive">
                                                <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                                                <p className="min-w-0 flex-1 wrap-anywhere">{error}</p>
                                            </div>
                                        )}

                                        <div className="flex items-center justify-end gap-2 pt-1">
                                            {isLan && status.phase === "unauthorized" && (
                                                <Button type="button" size="sm" variant="outline" className="mr-auto" disabled={busy} onClick={() => void disconnect()}>
                                                    断开同步
                                                </Button>
                                            )}
                                            <Dialog.Close asChild><Button type="button" size="sm" variant="ghost">取消</Button></Dialog.Close>
                                            <Button type="submit" size="sm" disabled={busy}>{busy ? "正在连接…" : "配对并同步"}</Button>
                                        </div>
                                    </form>
                                )}
                            </>
                        )}
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
