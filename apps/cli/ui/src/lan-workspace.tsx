import { useEffect, useState, useSyncExternalStore } from "react";
import { Network } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import {
    disconnectLanSync, getLanSyncStatus, receiveLocalLanState, subscribeLanSyncStatus, type LocalLanState,
} from "@infinite-canvas/workbench/services/storage/lan-sync";

type LanHost = {
    addresses: string[];
    interfaces?: { address: string; name: string }[];
    address?: string;
    devices: { id: string; name: string }[];
    client?: LocalLanState["client"];
    cloud?: LocalLanState["cloud"];
};
type Pairing = { address: string; code: string; fingerprint: string; qr: string };
const endpoint = "/api/lan/admin";

async function request<T>(path = "", options?: RequestInit): Promise<T> {
    const response = await fetch(endpoint + path, options);
    const data = await response.json().catch(() => null) as (T & { message?: string }) | null;
    if (!response.ok) throw new Error(data?.message || "暂时无法更改局域网共享，请检查网卡和端口后重试。");
    return data as T;
}

export default function LanWorkspacePage() {
    const syncStatus = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const [host, setHost] = useState<LanHost>();
    const [selected, setSelected] = useState("");
    const [pairing, setPairing] = useState<Pairing>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const remoteSyncActive = Boolean(syncStatus.kind && (syncStatus.phase !== "idle" || syncStatus.address));
    const isCloudSync = syncStatus.kind === "cloud";

    function applyHost(value: LanHost) {
        setHost(value);
        if (value.client) {
            receiveLocalLanState({ sharing: Boolean(value.address), hostAddress: value.address, client: value.client, cloud: value.cloud });
        }
    }

    useEffect(() => {
        const controller = new AbortController();
        void request<LanHost>("", { signal: controller.signal }).then((value) => {
            if (controller.signal.aborted) return;
            applyHost(value);
            setSelected((prev) => prev && value.addresses.includes(prev) ? prev : (value.addresses[0] ?? ""));
        }).catch((reason) => { if (!controller.signal.aborted) setError(reason.message); });
        return () => controller.abort();
    }, [syncStatus.hostSharing, syncStatus.hostAddress]);

    async function update(action: () => Promise<void>) {
        setBusy(true);
        setError("");
        try { await action(); }
        catch (reason) { setError(reason instanceof Error ? reason.message : "操作失败，请重试。"); }
        finally { setBusy(false); }
    }

    const share = (address: string | null) => update(async () => {
        setPairing(undefined);
        applyHost(await request<LanHost>("", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ address }) }));
    });

    return <main className="h-full overflow-auto px-6 py-10 text-foreground sm:px-10">
        <div className="mx-auto max-w-3xl">
            <header className="mb-8 flex items-center gap-3 border-b pb-5">
                <Network aria-hidden className="size-6" /><h1 className="text-2xl font-semibold">局域网工作区</h1>
            </header>
            {error && <p role="alert" className="mb-4 text-sm text-destructive">{error}</p>}
            {remoteSyncActive && !host?.address && <section role="status" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/40 p-4 text-sm">
                <div className="min-w-0 space-y-1">
                    <p className="font-medium text-foreground">
                        {isCloudSync ? "当前正在使用云端同步" : "当前正在同步其他局域网主机"}
                        {syncStatus.address ? `（${syncStatus.address}）` : ""}
                    </p>
                    <p className="text-muted-foreground">
                        {isCloudSync ? "为防止多路套娃同步，请先暂停云端同步，再将本机开启为局域网主机。" : "为防止套娃同步，请先断开当前局域网同步，再将本机开启为局域网主机。"}
                    </p>
                </div>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void update(() => disconnectLanSync())}>
                    {isCloudSync ? "暂停云端同步" : "断开同步"}
                </Button>
            </section>}
            {host && <>
                <p className="mb-4 text-sm text-muted-foreground">已配对设备可同步模型渠道、API Key 和自定义调用脚本。</p>
                <div className="flex flex-wrap items-center gap-3">
                    {host.address ? <>
                        <code className="rounded bg-muted px-3 py-2 text-sm">{host.address}</code>
                        <Button type="button" disabled={busy} onClick={() => void update(async () => setPairing(await request<Pairing>("/pairing", { method: "POST" })))}>生成配对码</Button>
                        <Button type="button" variant="outline" disabled={busy} onClick={() => void share(null)}>关闭共享</Button>
                    </> : <>
                        <label htmlFor="lan-address" className="text-sm font-medium">局域网地址</label>
                        <select id="lan-address" value={selected} disabled={busy || remoteSyncActive} onChange={(event) => setSelected(event.target.value)} className="rounded-md border bg-background px-3 py-2 text-sm disabled:opacity-50">
                            {host.addresses.length ? host.addresses.map((address) => {
                                const iface = host.interfaces?.find((item) => item.address === address)?.name;
                                return <option key={address} value={address}>{iface ? `${address} (${iface})` : address}</option>;
                            }) : <option value="">没有可用的局域网地址</option>}
                        </select>
                        <Button type="button" disabled={busy || remoteSyncActive || !selected} onClick={() => void share(selected)}>开启共享</Button>
                    </>}
                </div>
                {pairing && <section className="mt-7 grid items-start gap-5 rounded-lg border p-5 sm:grid-cols-[160px_1fr]">
                    <img src={pairing.qr} alt="局域网工作区配对二维码" width={160} height={160} className="rounded border bg-white" />
                    <dl className="min-w-0 space-y-2 text-sm">
                        <div><dt className="text-muted-foreground">地址</dt><dd className="select-all break-all font-mono">{pairing.address}</dd></div>
                        <div><dt className="text-muted-foreground">一次性配对码</dt><dd className="select-all break-all font-mono">{pairing.code}</dd></div>
                        <div><dt className="text-muted-foreground">证书 SHA-256 指纹</dt><dd className="select-all break-all font-mono">{pairing.fingerprint}</dd></div>
                    </dl>
                </section>}
                {host.address && <section className="mt-8">
                    <div className="flex items-center justify-between border-b pb-2">
                        <h2 className="font-semibold">已配对设备</h2>
                        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void update(async () => applyHost(await request<LanHost>()))}>刷新</Button>
                    </div>
                    {host.devices.length ? <ul className="divide-y">
                        {host.devices.map(({ id, name }) => <li className="flex items-center justify-between gap-3 py-2" key={id}>
                            <span className="min-w-0 truncate text-sm">{name}</span>
                            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void update(async () => applyHost(await request<LanHost>(`/devices/${id}`, { method: "DELETE" })))}>撤销</Button>
                        </li>)}
                    </ul> : <p className="py-3 text-sm text-muted-foreground">还没有设备配对。</p>}
                </section>}
            </>}
        </div>
    </main>;
}
