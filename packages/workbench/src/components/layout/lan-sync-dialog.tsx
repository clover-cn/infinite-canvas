import { useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { ExternalLink, Network, ScanLine } from "lucide-react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { canSwitchSync, disconnectLanSync, getLanSyncStatus, pairLanSync, subscribeLanSyncStatus, switchSync } from "@workbench/services/storage/lan-sync";
import { storage } from "@workbench/services/storage/runtime";
import { canUseCanvas, isNativeWorkbench } from "@workbench/services/workbench-device";

type Scanner = { scan?: () => void; postMessage?: (command: string) => void; onmessage?: (event: MessageEvent<string>) => void };
type Pairing = { address: string; code: string; fingerprint: string };
const phaseText = {
    idle: "未连接", connecting: "正在同步", syncing: "正在同步", online: "同步已连接",
    offline: "暂时离线。修改会保存在此设备，重连后继续同步。",
    unauthorized: "配对已失效，请在主机生成新配对码。",
    revoked: "云端工作区访问权限已撤销。",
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

    const triggerTitle = hostSharing
        ? "局域网同步（本机正在共享）"
        : status.kind === "lan" && status.phase === "online"
            ? "局域网同步（已连接）"
            : "局域网同步";

    return <Dialog.Root open={open} onOpenChange={changeOpen}>
        {!hideTrigger && (
            <Dialog.Trigger asChild>
                <button type="button" className={className} style={style} title={triggerTitle} aria-label={triggerTitle}>
                    <Network className="size-4" />
                </button>
            </Dialog.Trigger>
        )}
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1200] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1200] max-h-[90dvh] w-[min(440px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-xl border bg-popover p-5 text-popover-foreground shadow-lg">
                <Dialog.Title className="text-base font-semibold">局域网同步</Dialog.Title>
                <Dialog.Description className="mt-2 text-sm text-muted-foreground">连接后，{canUseCanvas() ? "画布、" : ""}创作记录、资产、模型渠道（含 API Key）和自定义调用脚本会与共享工作区合并。</Dialog.Description>
                {hostSharing ? <div className="mt-4 space-y-4">
                    <div role="status" className="rounded-lg border bg-muted/40 p-3 text-sm text-foreground">
                        <p>本机已开启局域网共享{status.hostAddress ? `（${status.hostAddress}）` : ""}，不能同时连接其他局域网主机。</p>
                        <p className="mt-1 text-muted-foreground">如需连接其他主机，请先前往「局域网工作区」关闭本机共享。</p>
                    </div>
                    <div className="flex justify-end gap-2">
                        <Dialog.Close asChild><Button type="button" variant="ghost">关闭</Button></Dialog.Close>
                        <Button asChild variant="outline">
                            <Link to="/lan" onClick={() => setOpen(false)}>前往局域网工作区</Link>
                        </Button>
                    </div>
                </div> : <>
                    <div role="status" className="my-3 text-sm">{status.kind === "cloud" ? "正在使用云端同步。连接局域网主机后会切换同步方式。" : status.error ?? phaseText[status.phase]}</div>
                    {status.kind === "lan" && status.address && status.phase !== "unauthorized" ? <div className="space-y-3">
                        <p className="break-all font-mono text-sm">{status.address}</p>
                        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                        <div className="flex items-center gap-2">
                            <Button type="button" variant="outline" disabled={busy} onClick={() => void disconnect()}>断开同步</Button>
                            <Dialog.Close asChild><Button type="button" variant="ghost">关闭</Button></Dialog.Close>
                        </div>
                    </div> : <form onSubmit={submit} className="space-y-3">
                        {saved && status.kind !== "lan" && <Button type="button" variant="outline" disabled={busy} onClick={() => {
                            setBusy(true);
                            setError("");
                            void switchSync("lan").catch((reason) => setError(reason instanceof Error ? reason.message : "无法切换同步方式。")).finally(() => setBusy(false));
                        }}>连接已配对的主机</Button>}
                        {scanner && <Button type="button" variant="outline" onClick={() => {
                            if (scanner.scan) scanner.scan();
                            else scanner.postMessage?.("scan");
                        }}><ScanLine className="size-4" />扫描配对二维码</Button>}
                        <label className="block space-y-1 text-sm"><span>主机 HTTPS 地址</span>
                            <Input value={address} onChange={(event) => setAddress(event.target.value)} placeholder="https://192.168.1.20:17371" required />
                        </label>
                        {!needsFingerprint && <div className="space-y-1.5 rounded-lg border bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground">
                            {unsupportedWebOrigin && <p className="text-destructive">当前网页为局域网 HTTP 地址，主机仅允许 HTTPS 或 localhost / 127.0.0.1 发起配对。</p>}
                            <p>网页端首次连接自签名主机前，请先在当前浏览器新标签页打开主机 HTTPS 地址，在安全提示页点「高级 → 继续前往」，看到「局域网同步服务已启用」后再回来配对。</p>
                            {trustOrigin && <a href={trustOrigin} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4 hover:opacity-80">
                                <span>先打开 {trustOrigin} 信任证书</span>
                                <ExternalLink className="size-3.5 shrink-0" />
                            </a>}
                        </div>}
                        <label className="block space-y-1 text-sm"><span>一次性配对码</span>
                            <Input value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" required />
                        </label>
                        {needsFingerprint && <label className="block space-y-1 text-sm"><span>证书 SHA-256 指纹</span>
                            <Input value={fingerprint} onChange={(event) => setFingerprint(event.target.value)} autoComplete="off" required />
                        </label>}
                        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                        <div className="flex justify-end gap-2">
                            {status.kind === "lan" && status.phase === "unauthorized" && (
                                <Button type="button" variant="outline" disabled={busy} onClick={() => void disconnect()}>断开同步</Button>
                            )}
                            <Dialog.Close asChild><Button type="button" variant="ghost">关闭</Button></Dialog.Close>
                            <Button type="submit" disabled={busy}>{busy ? "正在连接…" : "配对并同步"}</Button>
                        </div>
                    </form>}
                </>}
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>;
}
