import { useEffect, useState, useSyncExternalStore } from "react";
import { Network, ScanLine } from "lucide-react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { canSwitchSync, disconnectLanSync, getLanSyncStatus, pairLanSync, subscribeLanSyncStatus, switchSync } from "@workbench/services/storage/lan-sync";
import { isNativeWorkbench } from "@workbench/services/workbench-device";

type Scanner = { scan?: () => void; postMessage?: (command: string) => void; onmessage?: (event: MessageEvent<string>) => void };
type Pairing = { address: string; code: string; fingerprint: string };
const phaseText = {
    idle: "未连接", connecting: "正在同步", online: "同步已连接",
    offline: "暂时离线。修改会保存在此设备，重连后继续同步。",
    unauthorized: "配对已失效，请在主机生成新配对码。",
    expired: "云副本已过期。", stale: "云端配对已失效。",
};

export function LanSyncDialog({ className, style }: { className: string; style?: React.CSSProperties }) {
    const status = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const native = isNativeWorkbench();
    const scanner = native ? (window as Window & { CanvasLanScan?: Scanner }).CanvasLanScan : undefined;
    const [open, setOpen] = useState(false);
    const [address, setAddress] = useState("");
    const [code, setCode] = useState("");
    const [fingerprint, setFingerprint] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [saved, setSaved] = useState(false);

    function changeOpen(next: boolean) {
        setOpen(next);
        if (next) void canSwitchSync("lan").then(setSaved, () => setSaved(false));
    }

    useEffect(() => {
        if (!open || !scanner) return;
        const read = (value: string) => {
            try {
                const result = JSON.parse(value) as Pairing;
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

    return <Dialog.Root open={open} onOpenChange={changeOpen}>
        <Dialog.Trigger asChild>
            <button type="button" className={className} style={style} title="局域网同步" aria-label="局域网同步">
                <Network className="size-4" />
            </button>
        </Dialog.Trigger>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1200] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1200] max-h-[90dvh] w-[min(440px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-xl border bg-popover p-5 text-popover-foreground shadow-lg">
                <Dialog.Title className="text-base font-semibold">局域网同步</Dialog.Title>
                <Dialog.Description className="mt-2 text-sm text-muted-foreground">连接后，画布、创作记录、资产、模型渠道（含 API Key）和自定义调用脚本会与共享工作区合并。</Dialog.Description>
                <div role="status" className="my-3 text-sm">{status.kind === "cloud" ? "正在使用云端同步。连接局域网主机后会切换同步方式。" : status.error ?? phaseText[status.phase]}</div>
                {status.kind === "lan" && status.address && status.phase !== "unauthorized" ? <div className="space-y-3">
                    <p className="break-all font-mono text-sm">{status.address}</p>
                    <Button type="button" variant="outline" onClick={() => void disconnectLanSync()}>断开同步</Button>
                    <Dialog.Close asChild><Button type="button" variant="ghost" className="ml-2">关闭</Button></Dialog.Close>
                </div> : <form onSubmit={submit} className="space-y-3">
                    {saved && status.kind !== "lan" && <Button type="button" variant="outline" disabled={busy} onClick={() => {
                        setBusy(true);
                        void switchSync("lan").then(() => setError(""), (reason) => setError(reason instanceof Error ? reason.message : "无法切换同步方式。")).finally(() => setBusy(false));
                    }}>连接已配对的主机</Button>}
                    {scanner && <Button type="button" variant="outline" onClick={() => {
                        if (scanner.scan) scanner.scan();
                        else scanner.postMessage?.("scan");
                    }}><ScanLine className="size-4" />扫描配对二维码</Button>}
                    <label className="block space-y-1 text-sm"><span>主机 HTTPS 地址</span>
                        <Input value={address} onChange={(event) => setAddress(event.target.value)} placeholder="https://192.168.1.20:17371" required />
                    </label>
                    <label className="block space-y-1 text-sm"><span>一次性配对码</span>
                        <Input value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" required />
                    </label>
                    {native && <label className="block space-y-1 text-sm"><span>证书 SHA-256 指纹</span>
                        <Input value={fingerprint} onChange={(event) => setFingerprint(event.target.value)} autoComplete="off" required />
                    </label>}
                    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                    <div className="flex justify-end gap-2">
                        <Dialog.Close asChild><Button type="button" variant="ghost">关闭</Button></Dialog.Close>
                        <Button type="submit" disabled={busy}>{busy ? "正在连接…" : "配对并同步"}</Button>
                    </div>
                </form>}
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>;
}
