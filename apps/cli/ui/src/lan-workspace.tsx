import { useEffect, useState, useSyncExternalStore } from "react";
import { AlertCircle, Copy, Laptop, Network, QrCode, Radio, RefreshCw, ShieldCheck, Unlink } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { useCopyText } from "@infinite-canvas/workbench/hooks/use-copy-text";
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
    const copyText = useCopyText();
    const [host, setHost] = useState<LanHost>();
    const [selected, setSelected] = useState("");
    const [pairing, setPairing] = useState<Pairing>();
    const [busy, setBusy] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState("");
    const remoteSyncActive = Boolean(syncStatus.kind && (syncStatus.phase !== "idle" || syncStatus.address));
    const isCloudSync = syncStatus.kind === "cloud";
    const sharing = Boolean(host?.address);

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

    const refreshDevices = async () => {
        setRefreshing(true);
        try {
            await update(async () => applyHost(await request<LanHost>()));
        } finally {
            setRefreshing(false);
        }
    };

    const pairingFields = pairing ? [
        { label: "主机 HTTPS 地址", value: pairing.address, copyLabel: "已复制主机地址" },
        { label: "一次性配对码", value: pairing.code, copyLabel: "已复制配对码" },
        { label: "证书 SHA-256 指纹", value: pairing.fingerprint, copyLabel: "已复制证书指纹" },
    ] : [];

    return (
        <main className="h-full overflow-auto bg-background text-foreground">
            <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6 sm:px-8 sm:py-10">
                <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border/70 pb-5">
                    <div className="flex min-w-0 items-start gap-3.5">
                        <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-foreground/[0.06] text-foreground">
                            <Network aria-hidden className="size-5" />
                        </div>
                        <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                                <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">局域网工作区</h1>
                                {host && (
                                    <span
                                        role="status"
                                        className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
                                    >
                                        <span
                                            aria-hidden
                                            className={`size-1.5 rounded-full ${sharing ? "bg-emerald-500" : "bg-muted-foreground/45"}`}
                                        />
                                        {sharing ? "共享中" : "未开启"}
                                    </span>
                                )}
                            </div>
                            <p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
                                已配对设备可同步画布、创作记录、资产、模型渠道（含 API Key）和自定义调用脚本。
                            </p>
                        </div>
                    </div>
                </header>

                {error && (
                    <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-destructive/25 bg-destructive/8 px-3.5 py-3 text-sm text-destructive">
                        <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0" />
                        <p className="min-w-0 flex-1 wrap-anywhere">{error}</p>
                    </div>
                )}

                {remoteSyncActive && !sharing && (
                    <section role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/70 bg-muted/40 p-4 text-sm">
                        <div className="min-w-0 space-y-1">
                            <p className="font-medium text-foreground">
                                {isCloudSync ? "当前正在使用云端同步" : "当前正在同步其他局域网主机"}
                                {syncStatus.address ? `（${syncStatus.address}）` : ""}
                            </p>
                            <p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
                                {isCloudSync
                                    ? "为防止多路套娃同步，请先暂停云端同步，再将本机开启为局域网主机。"
                                    : "为防止套娃同步，请先断开当前局域网同步，再将本机开启为局域网主机。"}
                            </p>
                        </div>
                        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void update(() => disconnectLanSync())}>
                            {isCloudSync ? "暂停云端同步" : "断开同步"}
                        </Button>
                    </section>
                )}

                {host ? (
                    <>
                        {/* 主机共享控制区 */}
                        <section className="overflow-hidden rounded-2xl border border-border/70 bg-card/60">
                            <div className="flex flex-wrap items-center justify-between gap-4 p-4 sm:p-5">
                                {host.address ? (
                                    <>
                                        <div className="min-w-0 flex-1 space-y-1">
                                            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                                                <Radio aria-hidden className="size-3.5 text-emerald-500" />
                                                <span>当前共享地址</span>
                                            </div>
                                            <div className="flex items-center gap-1.5">
                                                <code className="truncate font-mono text-sm font-medium text-foreground sm:text-base">{host.address}</code>
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="icon-xs"
                                                    aria-label="复制共享地址"
                                                    title="复制共享地址"
                                                    onClick={() => void copyText(host.address!, "已复制共享地址")}
                                                >
                                                    <Copy className="size-3.5" />
                                                </Button>
                                            </div>
                                        </div>
                                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                                            <Button
                                                type="button"
                                                size="sm"
                                                disabled={busy}
                                                onClick={() => void update(async () => setPairing(await request<Pairing>("/pairing", { method: "POST" })))}
                                            >
                                                <QrCode className="size-4" />
                                                {pairing ? "刷新配对码" : "生成配对码"}
                                            </Button>
                                            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void share(null)}>
                                                关闭共享
                                            </Button>
                                        </div>
                                    </>
                                ) : (
                                    <div className="flex w-full flex-col gap-3 sm:flex-row sm:items-end">
                                        <div className="min-w-0 flex-1 space-y-1.5">
                                            <label htmlFor="lan-address" className="block text-xs font-medium text-muted-foreground">
                                                监听局域网网卡地址
                                            </label>
                                            <Select
                                                value={selected}
                                                disabled={busy || remoteSyncActive || !host.addresses.length}
                                                onValueChange={setSelected}
                                            >
                                                <SelectTrigger id="lan-address" className="h-9 w-full bg-background font-mono text-sm">
                                                    <SelectValue placeholder={host.addresses.length ? "选择局域网地址" : "没有可用的局域网地址"} />
                                                </SelectTrigger>
                                                <SelectContent>
                                                    {host.addresses.map((address) => {
                                                        const iface = host.interfaces?.find((item) => item.address === address)?.name;
                                                        return (
                                                            <SelectItem key={address} value={address} className="font-mono text-xs sm:text-sm">
                                                                {iface ? `${address} (${iface})` : address}
                                                            </SelectItem>
                                                        );
                                                    })}
                                                </SelectContent>
                                            </Select>
                                        </div>
                                        <Button type="button" size="sm" className="h-9 shrink-0 px-4" disabled={busy || remoteSyncActive || !selected} onClick={() => void share(selected)}>
                                            开启共享
                                        </Button>
                                    </div>
                                )}
                            </div>

                            {/* 配对二维码与凭据详情 */}
                            {pairing && (
                                <div className="border-t border-border/70 bg-muted/25 p-4 sm:p-5">
                                    <div className="grid items-start gap-5 sm:grid-cols-[188px_1fr]">
                                        <div className="flex flex-col items-center gap-2.5">
                                            <div className="rounded-xl border border-border/60 bg-white p-2.5 shadow-xs">
                                                <img
                                                    src={pairing.qr}
                                                    alt="局域网工作区配对二维码"
                                                    width={160}
                                                    height={160}
                                                    className="block size-40 rounded-sm"
                                                />
                                            </div>
                                            <p className="text-center text-[11px] leading-snug text-muted-foreground">
                                                移动端打开「局域网同步」扫码接入
                                            </p>
                                        </div>
                                        <div className="min-w-0 space-y-2.5">
                                            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                                                <ShieldCheck aria-hidden className="size-3.5" />
                                                <span>一次性配对凭据（使用后立即失效）</span>
                                            </div>
                                            <dl className="space-y-2">
                                                {pairingFields.map((field) => (
                                                    <div
                                                        key={field.label}
                                                        className="flex items-start justify-between gap-3 rounded-xl border border-border/60 bg-background/80 px-3 py-2.5"
                                                    >
                                                        <div className="min-w-0 flex-1 space-y-0.5">
                                                            <dt className="text-[11px] font-medium text-muted-foreground">{field.label}</dt>
                                                            <dd className="select-all break-all font-mono text-xs leading-relaxed text-foreground sm:text-[13px]">
                                                                {field.value}
                                                            </dd>
                                                        </div>
                                                        <Button
                                                            type="button"
                                                            variant="ghost"
                                                            size="icon-xs"
                                                            className="mt-0.5 shrink-0 text-muted-foreground hover:text-foreground"
                                                            aria-label={`复制${field.label}`}
                                                            title={`复制${field.label}`}
                                                            onClick={() => void copyText(field.value, field.copyLabel)}
                                                        >
                                                            <Copy className="size-3.5" />
                                                        </Button>
                                                    </div>
                                                ))}
                                            </dl>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </section>

                        {/* 已配对设备列表 */}
                        {host.address && (
                            <section className="overflow-hidden rounded-2xl border border-border/70 bg-card/60">
                                <div className="flex items-center justify-between gap-3 border-b border-border/70 px-4 py-3 sm:px-5">
                                    <div className="flex items-center gap-2">
                                        <h2 className="text-sm font-semibold">已配对设备</h2>
                                        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                                            {host.devices.length}
                                        </span>
                                    </div>
                                    <Button type="button" size="sm" variant="ghost" className="h-8 gap-1.5 text-xs text-muted-foreground hover:text-foreground" disabled={busy} onClick={() => void refreshDevices()}>
                                        <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
                                        刷新
                                    </Button>
                                </div>
                                {host.devices.length ? (
                                    <ul className="divide-y divide-border/60">
                                        {host.devices.map(({ id, name }) => (
                                            <li className="flex items-center justify-between gap-3 px-4 py-3 sm:px-5" key={id}>
                                                <div className="flex min-w-0 items-center gap-2.5">
                                                    <div className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted/70 text-muted-foreground">
                                                        <Laptop aria-hidden className="size-4" />
                                                    </div>
                                                    <span className="min-w-0 truncate text-sm font-medium text-foreground">{name}</span>
                                                </div>
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant="ghost"
                                                    className="h-8 shrink-0 gap-1 text-xs text-muted-foreground hover:text-destructive"
                                                    disabled={busy}
                                                    onClick={() => void update(async () => applyHost(await request<LanHost>(`/devices/${id}`, { method: "DELETE" })))}
                                                >
                                                    <Unlink className="size-3.5" />
                                                    撤销
                                                </Button>
                                            </li>
                                        ))}
                                    </ul>
                                ) : (
                                    <div className="px-4 py-9 text-center sm:px-5">
                                        <p className="text-sm font-medium text-foreground">还没有设备配对</p>
                                        <p className="mt-1 text-xs text-muted-foreground">
                                            点击上方「生成配对码」，使用其他设备扫码或填写配对信息即可接入同步。
                                        </p>
                                    </div>
                                )}
                            </section>
                        )}
                    </>
                ) : !error ? (
                    <div role="status" className="rounded-2xl border border-border/60 bg-muted/25 px-4 py-10 text-center text-sm text-muted-foreground">
                        正在读取局域网状态…
                    </div>
                ) : null}
            </div>
        </main>
    );
}
