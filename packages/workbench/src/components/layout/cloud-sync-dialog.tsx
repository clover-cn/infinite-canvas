import { useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { Cloud } from "lucide-react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { readCloudAvailability, type CloudLimits } from "@workbench/services/cloud-collaboration";
import { storage } from "@workbench/services/storage/runtime";
import { canSwitchSync, currentCloudRecoveryCode, disconnectLanSync, getLanSyncStatus, openCloudSync,
    readLocalCloudAvailability, readLocalCloudRecoveryCode, restoreCloudSync,
    revokeCloudDevice, subscribeLanSyncStatus, switchSync } from "@workbench/services/storage/lan-sync";

const descriptions = {
    idle: "云端同步未连接。", connecting: "正在连接云端工作区…",
    syncing: "正在同步工作区数据和资源…", online: "云端工作区已连接。",
    offline: "暂时无法同步，修改已保存到本机。", unauthorized: "此设备的配对已失效。",
    expired: "云端副本已过期。", stale: "云端工作区已进入新代际。",
};

function formatQuotaBytes(bytes: number) {
    const gib = 1024 * 1024 * 1024;
    const mib = 1024 * 1024;
    if (bytes >= gib && bytes % gib === 0) return `${bytes / gib} GiB`;
    if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GiB`;
    return `${Math.max(1, Math.round(bytes / mib))} MiB`;
}

export function CloudSyncDialog({ className, style }: { className: string; style?: React.CSSProperties }) {
    const status = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const serverMode = storage.kind === "server";
    const hostSharing = serverMode && Boolean(status.hostSharing);
    const [open, setOpen] = useState(false);
    const [available, setAvailable] = useState<boolean>();
    const [limits, setLimits] = useState<CloudLimits>();
    const [saved, setSaved] = useState(false);
    const [code, setCode] = useState("");
    const [reveal, setReveal] = useState(false);
    const [recoveryText, setRecoveryText] = useState("");
    const [confirmRestore, setConfirmRestore] = useState(false);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState("");
    const check = useRef<AbortController | null>(null);
    const needsRepair = status.kind === "cloud" && (status.phase === "unauthorized" || status.phase === "stale");
    const connected = status.kind === "cloud" && !needsRepair;
    const canManagePairing = status.phase === "online" || status.phase === "connecting" || status.phase === "syncing";
    const canReveal = connected && status.cloud && !status.cloud.expired && canManagePairing;

    function changeOpen(next: boolean) {
        setOpen(next);
        check.current?.abort();
        if (!next) return;
        setAvailable(undefined);
        setLimits(undefined);
        setMessage("");
        setReveal(false);
        setRecoveryText("");
        setConfirmRestore(false);
        const controller = new AbortController();
        check.current = controller;
        const availability = serverMode ? readLocalCloudAvailability(controller.signal) : readCloudAvailability(controller.signal);
        void Promise.all([availability, canSwitchSync("cloud")]).then(([info, paired]) => {
            if (controller.signal.aborted) return;
            setAvailable(info.enabled);
            setLimits(info.limits);
            setSaved(paired);
        }, () => {
            if (controller.signal.aborted) return;
            setAvailable(false);
            setMessage("无法连接云服务，请检查网络后重新打开。");
        });
    }

    async function run(action: () => Promise<unknown>) {
        try {
            setBusy(true);
            setMessage("");
            await action();
        } catch (error) { setMessage(error instanceof Error ? error.message : "操作失败，请重试。"); }
        finally { setBusy(false); }
    }

    async function toggleReveal() {
        if (reveal) {
            setReveal(false);
            return;
        }
        if (serverMode) {
            await run(async () => {
                const value = await readLocalCloudRecoveryCode();
                setRecoveryText(value);
                setReveal(true);
            });
            return;
        }
        setRecoveryText(currentCloudRecoveryCode());
        setReveal(true);
    }

    const triggerTitle = hostSharing
        ? "云端同步（本机正在共享）"
        : connected && status.phase === "online"
            ? "云端同步（已连接）"
            : "云端同步";

    return <Dialog.Root open={open} onOpenChange={changeOpen}>
        <Dialog.Trigger asChild>
            <button type="button" className={className} style={style} title={triggerTitle} aria-label={triggerTitle}><Cloud className="size-4" /></button>
        </Dialog.Trigger>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1200] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1200] max-h-[90dvh] w-[min(460px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 space-y-3 overflow-auto rounded-xl border bg-popover p-5 text-popover-foreground shadow-lg">
                <Dialog.Title className="text-base font-semibold">云端同步</Dialog.Title>
                <Dialog.Description className="text-sm text-muted-foreground">使用恢复码配对，无需创建账号。画布、创作记录、资产、渠道和自定义脚本会加密后同步。</Dialog.Description>
                <p className="text-sm text-muted-foreground">恢复码仅在云副本有效时可用于加入。连续 72 小时无数据更新后云副本会清空，恢复码无法找回已删除的数据。</p>
                {limits && <p className="text-sm text-muted-foreground">
                    单个工作区上限 {formatQuotaBytes(limits.workspaceBytes)}、单素材 {formatQuotaBytes(limits.assetBytes)}、最多 {limits.devices} 台设备。超额时修改仍保存在本机，清理空间或移除设备后可继续同步。
                </p>}
                {hostSharing ? <div className="space-y-4">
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
                </div> : <>
                    {status.kind === "lan" && <p className="text-sm">正在使用局域网同步。连接云端工作区后会切换同步方式。</p>}
                    {needsRepair && <p role="status" className="text-sm">{status.error ?? descriptions[status.phase]}</p>}
                    {connected ? <>
                        <p role="status" className="text-sm">{status.error ?? descriptions[status.phase]}</p>
                        {status.cloud?.expiresAt && status.phase !== "expired" && <p className="text-sm text-muted-foreground">云副本到期时间 {new Date(status.cloud.expiresAt).toLocaleString("zh-CN")}</p>}
                        {canReveal && <Button type="button" variant="outline" disabled={busy} onClick={() => void toggleReveal()}>{reveal ? "隐藏恢复码" : "显示恢复码"}</Button>}
                        {canReveal && reveal && <label className="block text-sm">工作区恢复码<Input value={recoveryText || currentCloudRecoveryCode()} readOnly onFocus={(event) => event.currentTarget.select()} /></label>}
                        {status.phase === "expired" && (confirmRestore ? <div className="space-y-2">
                            <p className="text-sm">此操作会从本机数据建立新云副本。其他设备的旧队列将被拒绝。</p>
                            <Button disabled={busy} type="button" onClick={() => void run(async () => { await restoreCloudSync(); setConfirmRestore(false); })}>确认从本机恢复</Button>
                            <Button disabled={busy} type="button" variant="ghost" onClick={() => setConfirmRestore(false)}>取消</Button>
                        </div> : <Button disabled={busy} type="button" onClick={() => setConfirmRestore(true)}>从本机恢复云副本</Button>)}
                        {status.cloud?.devices.length && canManagePairing ? <details className="text-sm">
                            <summary className="cursor-pointer">配对设备 · {status.cloud.devices.length}</summary>
                            <ul className="mt-2 space-y-1">
                                {status.cloud.devices.map((device) => <li className="flex items-center justify-between gap-2" key={device.id}>
                                    <span>{device.id === status.cloud!.device ? "本机" : `设备 ${device.id.slice(0, 8)}`}</span>
                                    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => revokeCloudDevice(device.id))}>解除配对</Button>
                                </li>)}
                            </ul>
                        </details> : null}
                        <div><Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => { await disconnectLanSync(); setSaved(true); })}>暂停云端同步</Button></div>
                    </> : available ? <div className="space-y-3">
                        <div className="flex flex-wrap gap-2">
                            {saved && !needsRepair && <Button type="button" disabled={busy} onClick={() => void run(() => switchSync("cloud"))}>连接已配对工作区</Button>}
                            <Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => {
                                const created = await openCloudSync(true);
                                setRecoveryText(created);
                                setReveal(true);
                                setSaved(true);
                            })}>新建云端工作区</Button>
                        </div>
                        <form className="space-y-2" onSubmit={(event) => {
                            event.preventDefault();
                            void run(async () => {
                                await openCloudSync(false, code);
                                setCode("");
                                setSaved(true);
                            });
                        }}>
                            <label className="block text-sm">工作区恢复码<Input value={code} autoComplete="off" onChange={(event) => setCode(event.target.value)} required /></label>
                            <Button variant="outline" disabled={busy} type="submit">加入工作区</Button>
                        </form>
                    </div> : <p className="text-sm" role="status">{available === undefined ? "正在检查云服务…" : "云服务当前未开放协同。"}</p>}
                    {message && <p role="alert" className="text-sm text-destructive">{message}</p>}
                    <div className="flex justify-end gap-2">
                        {needsRepair && <Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => { await disconnectLanSync(); setSaved(false); })}>清除失效配对</Button>}
                        <Dialog.Close asChild><Button type="button" variant="ghost">关闭</Button></Dialog.Close>
                    </div>
                </>}
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>;
}
