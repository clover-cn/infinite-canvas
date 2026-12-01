import { useRef, useState, useSyncExternalStore } from "react";
import { Cloud } from "lucide-react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { checkCloudAvailability } from "@workbench/services/cloud-collaboration";
import { canSwitchSync, currentCloudRecoveryCode, disconnectLanSync, getLanSyncStatus, openCloudSync,
    restoreCloudSync, revokeCloudDevice, subscribeLanSyncStatus, switchSync } from "@workbench/services/storage/lan-sync";

const descriptions = {
    idle: "云端同步未连接。", connecting: "正在连接云端工作区…", online: "云端工作区已连接。",
    offline: "暂时无法同步，修改已保存到本机。", unauthorized: "此设备的配对已失效。",
    expired: "云端副本已过期。", stale: "云端工作区已进入新代际。",
};

export function CloudSyncDialog({ className, style }: { className: string; style?: React.CSSProperties }) {
    const status = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const [open, setOpen] = useState(false);
    const [available, setAvailable] = useState<boolean>();
    const [saved, setSaved] = useState(false);
    const [code, setCode] = useState("");
    const [reveal, setReveal] = useState(false);
    const [confirmRestore, setConfirmRestore] = useState(false);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState("");
    const check = useRef<AbortController | null>(null);
    const connected = status.kind === "cloud";
    const canReveal = connected && status.cloud && !status.cloud.expired && (status.phase === "online" || status.phase === "connecting");

    function changeOpen(next: boolean) {
        setOpen(next);
        check.current?.abort();
        if (!next) return;
        setAvailable(undefined);
        setMessage("");
        setReveal(false);
        setConfirmRestore(false);
        const controller = new AbortController();
        check.current = controller;
        void Promise.all([checkCloudAvailability(controller.signal), canSwitchSync("cloud")]).then(([enabled, paired]) => {
            if (controller.signal.aborted) return;
            setAvailable(enabled);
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

    return <Dialog.Root open={open} onOpenChange={changeOpen}>
        <Dialog.Trigger asChild>
            <button type="button" className={className} style={style} title="云端同步" aria-label="云端同步"><Cloud className="size-4" /></button>
        </Dialog.Trigger>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1200] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1200] max-h-[90dvh] w-[min(460px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 space-y-3 overflow-auto rounded-xl border bg-popover p-5 text-popover-foreground shadow-lg">
                <Dialog.Title className="text-base font-semibold">云端同步</Dialog.Title>
                <Dialog.Description className="text-sm text-muted-foreground">使用恢复码配对，无需创建账号。画布、创作记录、资产、渠道和自定义脚本会加密后同步。</Dialog.Description>
                <p className="text-sm text-muted-foreground">恢复码仅在云副本有效时可用于加入。连续 72 小时无数据更新后云副本会清空，恢复码无法找回已删除的数据。</p>
                {status.kind === "lan" && <p className="text-sm">正在使用局域网同步。连接云端工作区后会切换同步方式。</p>}
                {connected ? <>
                    <p role="status" className="text-sm">{status.error ?? descriptions[status.phase]}</p>
                    {status.cloud?.expiresAt && status.phase !== "expired" && <p className="text-sm text-muted-foreground">云副本到期时间 {new Date(status.cloud.expiresAt).toLocaleString("zh-CN")}</p>}
                    {canReveal && <Button type="button" variant="outline" onClick={() => setReveal(!reveal)}>{reveal ? "隐藏恢复码" : "显示恢复码"}</Button>}
                    {canReveal && reveal && <label className="block text-sm">工作区恢复码<Input value={currentCloudRecoveryCode()} readOnly onFocus={(event) => event.currentTarget.select()} /></label>}
                    {status.phase === "expired" && (confirmRestore ? <div className="space-y-2">
                        <p className="text-sm">此操作会从本机数据建立新云副本。其他设备的旧队列将被拒绝。</p>
                        <Button disabled={busy} type="button" onClick={() => void run(async () => { await restoreCloudSync(); setConfirmRestore(false); })}>确认从本机恢复</Button>
                        <Button disabled={busy} type="button" variant="ghost" onClick={() => setConfirmRestore(false)}>取消</Button>
                    </div> : <Button disabled={busy} type="button" onClick={() => setConfirmRestore(true)}>从本机恢复云副本</Button>)}
                    {status.cloud?.devices.length && (status.phase === "online" || status.phase === "connecting") ? <details className="text-sm">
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
                        {saved && <Button type="button" disabled={busy} onClick={() => void run(() => switchSync("cloud"))}>连接已配对工作区</Button>}
                        <Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => { await openCloudSync(true); setReveal(true); setSaved(true); })}>新建云端工作区</Button>
                    </div>
                    <form className="space-y-2" onSubmit={(event) => {
                        event.preventDefault();
                        void run(async () => { await openCloudSync(false, code); setCode(""); setSaved(true); });
                    }}>
                        <label className="block text-sm">工作区恢复码<Input value={code} autoComplete="off" onChange={(event) => setCode(event.target.value)} required /></label>
                        <Button variant="outline" disabled={busy} type="submit">加入工作区</Button>
                    </form>
                </div> : <p className="text-sm" role="status">{available === undefined ? "正在检查云服务…" : "云服务当前未开放协同。"}</p>}
                {message && <p role="alert" className="text-sm text-destructive">{message}</p>}
                <div className="flex justify-end"><Dialog.Close asChild><Button type="button" variant="ghost">关闭</Button></Dialog.Close></div>
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>;
}
