import { nativeAppVersion, nativeDeviceDetails } from "@workbench/services/workbench-device";
import { getLanSyncStatus, subscribeLanSyncStatus, waitForReconnect } from "@workbench/services/storage/lan-sync";
import { cloudCaptureRequest, pairCloudCapture, watchCaptureResults, type CloudPeer } from "@workbench/services/capture-wire";
import { CloudSyncError } from "@workbench/services/cloud-collaboration";
import { cloudServerAddress } from "@workbench/services/cloud-runtime";
import { createParser } from "eventsource-parser";
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import {
    AlertCircle, Bell, Camera, Check, ChevronRight, Columns2, Film, ImageIcon, ImagePlus,
    Loader2, Mic, RefreshCw, RotateCcw, ScanLine, Send, Smartphone, Square, Trash2, X, ZoomIn, ZoomOut,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@infinite-canvas/plugin-sdk/ui/badge";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@infinite-canvas/plugin-sdk/ui/tabs";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import type { CaptureResult, CaptureTarget } from "@infinite-canvas/shared/capture";
import { network } from "@workbench/services/network/runtime";
import { storage } from "@workbench/services/storage/runtime";
import { nativeMediaUrl } from "@workbench/services/storage/mobile-media";
import { CanvasDialog } from "../canvas/canvas-dialog";

type Device = { address: string; fingerprint: string; token: string } | (CloudPeer & { fingerprint: string });
type Photo = { key: string; mime: string };
type Draft = { id: string; text: string; photos: Photo[]; target?: CaptureTarget; host?: string };
type Scanner = { scan?: () => void; postMessage?: (command: string) => void; onmessage?: (event: MessageEvent<string>) => void };
const empty = (): Draft => ({ id: crypto.randomUUID(), text: "", photos: [] });

async function request(device: Device, path: string, data?: object, photo?: Photo, session?: string, signal?: AbortSignal) {
    if ("room" in device) return cloudCaptureRequest(device, path, data, photo, session, signal);
    const headers = new Headers();
    if (device.token) headers.set("authorization", "Bearer " + device.token);
    if (session) headers.set("x-canvas-client-id", session);
    if (data || photo) headers.set("content-type", photo?.mime || "application/json");
    const response = await network.request!(device.address + "/api/lan/capture/" + path, {
        method: photo ? "PUT" : data ? "POST" : "GET", headers, body: data ? JSON.stringify(data) : undefined, signal,
    }, "lan-capture", { lanFingerprint: device.fingerprint, parts: photo ? [{ file: { collection: "images", key: photo.key } }] : undefined });
    if (response.status === 401) { window.dispatchEvent(new Event("capture-revoked")); throw new Error("请重新配对"); }
    if (!response.ok) throw new Error(response.status === 409 ? "目标已改变或暂停，请重新确认画布" : "采集请求失败");
    return response;
}

const resultStatus = (row: CaptureResult) => row.status === "error" ? "生成失败" : row.status === "partial" ? "部分完成" : "生成完成";

function formatShortTime(timestamp: number) {
    const date = new Date(timestamp);
    const now = new Date();
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    if (date.toDateString() === now.toDateString()) return `今天 ${hh}:${mm}`;
    return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

const ImageCompare = lazy(() => import("../canvas/image-compare"));

function ResultPreview({ device, row, close }: { device: Device; row: CaptureResult; close: () => void }) {
    const [index, setIndex] = useState(0);
    const [compare, setCompare] = useState(false);
    const [url, setUrl] = useState("");
    const [missing, setMissing] = useState(false);
    const [scale, setScale] = useState(1);
    const [recommending, setRecommending] = useState(false);
    const image = row.images[index];
    const read = async (slot: string, signal: AbortSignal) => (await request(device, "results/" + row.id + "/" + encodeURIComponent(slot), undefined, undefined, undefined, signal)).blob();
    const recommend = async (imageId: string) => {
        setRecommending(true);
        try {
            await request(device, "selections", { resultId: row.id, imageId });
            toast.success("已提交推荐，请在电脑端确认");
        } finally {
            setRecommending(false);
        }
    };
    useEffect(() => {
        if (compare || !row.video && !image) return;
        const controller = new AbortController();
        let local = "";
        setMissing(false);
        setUrl("");
        setScale(1);
        void read(row.video ? "video" : image.id, controller.signal).then(blob => {
            if (!controller.signal.aborted) setUrl(local = URL.createObjectURL(blob));
        }).catch(() => { if (!controller.signal.aborted) setMissing(true); });
        return () => { controller.abort(); if (local) URL.revokeObjectURL(local); };
    }, [device, row, image, compare]);
    if (compare) return <Suspense fallback={null}><ImageCompare items={row.images.map(item => ({
        ...item, storageKey: undefined, title: row.title, nodeId: row.nodeId, read: signal => read(item.id, signal),
    }))} close={() => setCompare(false)} apply={item => recommend(item.id)}/></Suspense>;
    return <CanvasDialog title={row.title} description={resultStatus(row) + " · " + formatShortTime(row.createdAt)} open onClose={close} width={640}>
        <div className="mt-3 space-y-3">
            <div className="relative overflow-hidden rounded-xl border border-border/80 bg-muted/40">
                <div className="max-h-[54dvh] min-h-[200px] overflow-auto">
                    {missing ? (
                        <div className="flex h-[200px] flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground">
                            <AlertCircle className="size-5 text-destructive/80" />
                            <span>原件不可用或授权已失效</span>
                        </div>
                    ) : url ? row.video ? (
                        <video controls playsInline className="mx-auto max-h-[54dvh] w-full bg-black" src={url} onError={() => setMissing(true)} />
                    ) : (
                        <img
                            alt="生成结果"
                            className={cn("mx-auto block max-w-none select-none", scale === 1 ? "cursor-zoom-in" : "cursor-zoom-out")}
                            src={url}
                            style={{ width: scale * 100 + "%" }}
                            onError={() => setMissing(true)}
                            onClick={() => setScale(scale === 1 ? 2 : 1)}
                        />
                    ) : image || row.video ? (
                        <div className="flex h-[200px] items-center justify-center gap-2 text-xs text-muted-foreground">
                            <Loader2 className="size-4 animate-spin" />
                            <span>正在读取高清原件…</span>
                        </div>
                    ) : (
                        <div className="flex h-[200px] items-center justify-center text-xs text-muted-foreground">
                            暂无可预览原件
                        </div>
                    )}
                </div>
                {url && !row.video && !missing && (
                    <button
                        type="button"
                        onClick={() => setScale(scale === 1 ? 2 : 1)}
                        className="absolute bottom-2.5 right-2.5 inline-flex items-center gap-1 rounded-full bg-black/60 px-2.5 py-1 text-xs font-medium text-white backdrop-blur-xs transition hover:bg-black/75"
                    >
                        {scale === 1 ? <ZoomIn className="size-3.5" /> : <ZoomOut className="size-3.5" />}
                        {scale === 1 ? "100%" : "200%"}
                    </button>
                )}
            </div>

            {row.images.length > 1 && (
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                    {row.images.map((item, i) => (
                        <Button
                            key={item.id}
                            type="button"
                            size="xs"
                            variant={index === i ? "default" : "outline"}
                            onClick={() => setIndex(i)}
                            aria-pressed={index === i}
                            className="shrink-0"
                        >
                            第 {i + 1} 张
                        </Button>
                    ))}
                </div>
            )}

            {Boolean(image) && (
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/70 pt-3">
                    {row.images.length > 1 && (
                        <Button type="button" variant="outline" size="sm" onClick={() => setCompare(true)}>
                            <Columns2 className="size-3.5" />
                            对比与盲选
                        </Button>
                    )}
                    <Button
                        type="button"
                        size="sm"
                        disabled={!url || missing || recommending}
                        onClick={() => void recommend(image.id).catch(() => toast.error("请在电脑打开原画布并开启接收"))}
                    >
                        {recommending ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                        推荐为主图
                    </Button>
                </div>
            )}
        </div>
    </CanvasDialog>;
}

type CaptureStatus = { connected: boolean; targetTitle?: string };
let captureStatus: CaptureStatus = { connected: false };
const captureStatusListeners = new Set<() => void>();
function setCaptureStatus(next: CaptureStatus) {
    if (captureStatus.connected === next.connected && captureStatus.targetTitle === next.targetTitle) return;
    captureStatus = next;
    for (const listener of captureStatusListeners) listener();
}
const subscribeCaptureStatus = (listener: () => void) => {
    captureStatusListeners.add(listener);
    return () => { captureStatusListeners.delete(listener); };
};
const getCaptureStatus = () => captureStatus;

export function CaptureButton({ className, style }: { className?: string; style?: CSSProperties } = {}) {
    const status = useSyncExternalStore(subscribeCaptureStatus, getCaptureStatus);
    const label = status.connected
        ? (status.targetTitle ? `灵感采集 · 已连接（${status.targetTitle}）` : "灵感采集 · 已连接")
        : "灵感采集";
    return (
        <button
            type="button"
            className={cn(
                "relative inline-flex size-9 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-black/5 dark:hover:bg-white/10",
                className,
            )}
            style={style}
            aria-label={label}
            title={label}
            onClick={() => window.dispatchEvent(new Event("open-capture"))}
        >
            <Smartphone className={className ? "size-4" : "size-[18px]"} />
            {status.connected && (
                <span className="pointer-events-none absolute right-0.5 top-0.5 flex size-2">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75" />
                    <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
                </span>
            )}
        </button>
    );
}

export function MobileCapture() {
    const [open, setOpen] = useState(false);
    const [tab, setTab] = useState<"capture" | "results">("capture");
    const [paired, setDevice] = useState<Device>();
    const account = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus).cloudAccount;
    const device = paired && "room" in paired && (paired.account !== account?.id || paired.address !== cloudServerAddress()) ? undefined : paired;
    const refreshVersion = useRef(0);
    const sending = useRef<AbortController | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const [target, setTarget] = useState<CaptureTarget>();
    const [refreshingTarget, setRefreshingTarget] = useState(false);
    const [draft, setDraft] = useState<Draft>(empty);
    const [queue, setQueue] = useState<Draft[]>([]);
    const [busy, setBusy] = useState(false);
    const bridge = (window as Window & { CanvasCapture?: Scanner }).CanvasCapture;
    const [recording, setRecording] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const scanner = (window as Window & { CanvasLanScan?: Scanner }).CanvasLanScan;
    const error = (reason: unknown) => {
        if (reason instanceof Error && reason.name === "AbortError") return;
        toast.error(reason instanceof Error ? reason.message : "请检查采集连接");
    };
    const [results, setResults] = useState<CaptureResult[]>([]);
    const [selected, setSelected] = useState<string>();
    const [seen, setSeen] = useState<string[]>([]);
    const [alerts, setAlerts] = useState(false);
    const alertsRef = useRef(false);
    alertsRef.current = alerts;
    const [epoch, setEpoch] = useState(0);
    const [connected, setConnected] = useState(false);
    const current = results.find(r => r.id === selected);
    const unreadCount = results.filter(r => !seen.includes(r.id)).length;

    useEffect(() => {
        setCaptureStatus({ connected: Boolean(device && (connected || target)), targetTitle: target?.title });
    }, [device, connected, target]);
    useEffect(() => () => setCaptureStatus({ connected: false }), []);

    useEffect(() => {
        void storage.state.getItem<string[]>("captureSeen").then(ids => setSeen(ids ?? []));
        void storage.state.getItem<boolean>("captureAlerts").then(value => setAlerts(Boolean(value)));
        const revoke = () => {
            setResults([]);
            setSelected(undefined);
            setTarget(undefined);
            setDevice(undefined);
            void storage.state.removeItem("captureDevice").catch(error);
        };
        window.addEventListener("capture-revoked", revoke);
        const resume = () => { if (document.visibilityState === "visible") setEpoch(n => n + 1); };
        window.addEventListener("online", resume);
        document.addEventListener("visibilitychange", resume);
        return () => { window.removeEventListener("capture-revoked", revoke); window.removeEventListener("online", resume); document.removeEventListener("visibilitychange", resume); };
    }, []);
    useEffect(() => {
        if (!device) return;
        const controller = new AbortController();
        const { signal } = controller;
        let known: Set<string> | undefined;
        const announce = (row: CaptureResult) => {
            if (alertsRef.current && known && !known.has(row.id)) bridge?.postMessage?.(JSON.stringify({ id: row.id, message: row.title + " · " + resultStatus(row) }));
            known?.add(row.id);
        };
        const load = async () => {
            const rows: CaptureResult[] = await (await request(device, "results", undefined, undefined, undefined, signal)).json();
            signal.throwIfAborted();
            for (const row of rows) announce(row);
            known = new Set(rows.map(r => r.id));
            setResults(rows);
            return rows[0]?.id ?? "empty";
        };
        async function listen(host: Device) {
            if ("room" in host) {
                return watchCaptureResults(host, signal, (rows, target) => {
                    setConnected(true);
                    for (const row of rows) announce(row);
                    known = new Set(rows.map(r => r.id));
                    // 轮询不应让正在播放的视频重新加载。
                    setResults(prev => {
                        const existing = new Map(prev.map(r => [r.id, r]));
                        return rows.map(row => existing.get(row.id) ?? row);
                    });
                    setSelected(id => rows.some(r => r.id === id) ? id : undefined);
                    setTarget(target);
                });
            }
            let last = await load();
            if (nativeAppVersion?.platform === "harmony" && (nativeDeviceDetails?.apiLevel ?? 0) < 20) {
                setConnected(true);
                while (!signal.aborted) {
                    await request(host, "changes/" + last, undefined, undefined, undefined, signal);
                    last = await load();
                }
                return;
            }
            const stream = await request(host, "events", undefined, undefined, undefined, signal);
            const reader = stream.body!.getReader();
            const decoder = new TextDecoder();
            const parser = createParser({ onEvent: ({ data }) => {
                if (signal.aborted) return;
                const event = JSON.parse(data);
                if (event.type === "ready") { setConnected(true); void load().catch(() => {}); }
                if (event.type === "revoked") window.dispatchEvent(new Event("capture-revoked"));
                if (event.type === "clear") { setResults([]); setSelected(undefined); }
                if (event.type !== "result") return;
                const row: CaptureResult = event.result;
                setResults(prev => [row, ...prev.filter(r => r.id !== row.id)]);
                announce(row);
            } });
            while (!signal.aborted) {
                const part = await reader.read();
                if (part.done) break;
                parser.feed(decoder.decode(part.value, { stream: true }));
            }
        }
        async function watch(host: Device) {
            for (; !signal.aborted; await waitForReconnect(signal)) {
                try { await listen(host); }
                catch (reason) {
                    if (signal.aborted) return;
                    if ("room" in host) {
                        if (reason instanceof CloudSyncError && reason.code === "CAPTURE_REVOKED") {
                            window.dispatchEvent(new Event("capture-revoked"));
                            return;
                        }
                        setTarget(undefined);
                        if (reason instanceof CloudSyncError && reason.status === 429) await waitForReconnect(signal, reason.retryAfterMs);
                    }
                }
                if (!signal.aborted) setConnected(false);
            }
        }
        void watch(device);
        return () => { controller.abort(); setConnected(false); };
    }, [device, epoch, bridge]);
    useEffect(() => {
        if (!current || seen.includes(current.id)) return;
        const next = [...seen, current.id];
        setSeen(next);
        void storage.state.setItem("captureSeen", next).catch(error);
    }, [current, seen]);
    async function refresh(host: Device, notify = false) {
        const version = ++refreshVersion.current;
        setRefreshingTarget(true);
        try {
            const next = await (await request(host, "target")).json();
            if (version === refreshVersion.current) {
                setTarget(next ?? undefined);
                if (notify) toast.success(next?.title ? `已连接画布「${next.title}」` : "电脑端暂未开启画布接收");
            }
        } finally {
            if (version === refreshVersion.current) setRefreshingTarget(false);
        }
    }
    useEffect(() => {
        void Promise.all([storage.state.getItem<Device>("captureDevice"), storage.state.getItem<Draft[]>("captureQueue")]).then(([host, drafts]) => {
            setDevice(host ?? undefined);
            setQueue(drafts ?? []);
            setLoaded(true);
        }).catch(error);
    }, []);
    useEffect(() => {
        setTarget(undefined);
        setSelected(undefined);
        setResults([]);
        if (!device) setTab("capture");
        return () => { refreshVersion.current++; sending.current?.abort(); };
    }, [device]);
    useEffect(() => { if (open && device) void refresh(device).catch(error); }, [open, device]);
    useEffect(() => {
        if (!open || !scanner) return;
        async function pair(raw: string) {
            const { address, type, code, fingerprint } = JSON.parse(raw);
            let host: Device;
            if (type === "web-capture") {
                host = await pairCloudCapture(raw);
            } else {
                if (type !== "capture" || !/^https:\/\/[\d.]+:\d+$/.test(address) || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("请扫描电脑上的手机采集二维码");
                host = { address, fingerprint, token: "" };
                const response = await request(host, "pair", { code, name: "星序画布 · 移动端" });
                host.token = (await response.json()).token;
            }
            await storage.state.setItem("captureDevice", host);
            setResults([]);
            setDevice(host);
            toast.success("配对成功");
        }
        const receive = (e: Event) => void pair((e as CustomEvent<string>).detail).catch(error);
        if (scanner.postMessage) scanner.onmessage = e => void pair(e.data).catch(error);
        window.addEventListener("canvas-lan-scan", receive);
        return () => { window.removeEventListener("canvas-lan-scan", receive); if (scanner.postMessage) scanner.onmessage = undefined; };
    }, [open, scanner]);

    useEffect(() => {
        if (!bridge || !loaded) return;
        function receive(raw: string) {
            const data = JSON.parse(raw);
            if (data.open) { setOpen(true); setTab("results"); setSelected(data.open); setEpoch(n => n + 1); return; }
            if (data.error) return toast.info(data.error);
            if (data.recording != null) return setRecording(data.recording);
            setDraft(d => ({ ...d, text: [d.text, data.text].filter(Boolean).join("\n"), photos: [...d.photos, ...(data.photos ?? [])] }));
            setTab("capture");
            setOpen(true);
        }
        const listener = (e: Event) => receive((e as CustomEvent<string>).detail);
        const show = () => { setOpen(true); setEpoch(n => n + 1); };
        window.addEventListener("open-capture", show);
        window.addEventListener("canvas-capture", listener);
        if (!scanner?.scan) bridge.onmessage = e => receive(e.data);
        bridge.postMessage?.("ready");
        return () => { window.removeEventListener("open-capture", show); window.removeEventListener("canvas-capture", listener); if (!scanner?.scan) bridge.onmessage = undefined; };
    }, [bridge, loaded, scanner]);

    function triggerScan() {
        if (scanner?.postMessage) scanner.postMessage("scan");
        else scanner?.scan?.();
    }
    function triggerAlbum() {
        if (scanner?.scan) bridge?.postMessage?.("album");
        else fileInputRef.current?.click();
    }
    async function add(files: File[]) {
        setBusy(true);
        try {
            const photos: Photo[] = [];
            for (const file of files) {
                if (!file.type.startsWith("image/")) continue;
                const key = "image:" + crypto.randomUUID();
                await storage.images.setItem(key, file);
                photos.push({ key, mime: file.type });
            }
            if (photos.length) setDraft(d => ({ ...d, photos: [...d.photos, ...photos] }));
        } finally { setBusy(false); }
    }
    function removeDraftPhoto(photo: Photo) {
        setDraft(prev => ({ ...prev, photos: prev.photos.filter(p => p.key !== photo.key) }));
        void storage.images.removeItem(photo.key).catch(error);
    }
    async function save(next: Draft[]) {
        await storage.state.setItem("captureQueue", next);
        setQueue(next);
    }
    async function send(item: Draft) {
        if (!device || !target || sending.current) return;
        if (item.host && item.host !== device.fingerprint) throw new Error("待发送内容属于另一台电脑，请先重新配对原设备");
        const controller = sending.current = new AbortController();
        const submit = (path: string, data?: object, photo?: Photo) =>
            request(device, path, data, photo, photo ? target.captureSessionId : undefined, controller.signal);
        setBusy(true);
        try {
            const pending = { ...item, target, host: device.fingerprint };
            const rest = queue.filter(d => d.id !== item.id);
            await save([...rest, pending]);
            if (item.id === draft.id) setDraft(current => current === item ? empty() : current);
            let receipt = await (await submit("transfers/" + item.id)).json();
            if (!receipt) {
                const keys = [];
                for (const photo of item.photos) {
                    const res = await submit("media/" + photo.key.slice(6), undefined, photo);
                    keys.push((await res.json()).key);
                }
                receipt = await submit("transfers", { transferId: item.id, captureSessionId: target.captureSessionId, text: item.text, keys }).then(r => r.json());
            }
            if (receipt?.transferId !== item.id || !receipt.nodeIds?.length) throw new Error("未收到画布保存回执，请重试");
            await save(rest);
            for (const photo of item.photos) await storage.images.removeItem(photo.key).catch(error);
            toast.success(`已送达「${target.title}」`);
        } finally {
            sending.current = null;
            setBusy(false);
        }
    }

    const hasDraftContent = draft.photos.length > 0 || draft.text.trim().length > 0;
    const hostLabel = device ? ("room" in device ? "网页版加密通道" : device.address.replace(/^https:\/\//, "")) : "";
    const draftSummary = [
        draft.photos.length ? `${draft.photos.length} 张图片` : "",
        draft.text.trim() ? "文字" : "",
    ].filter(Boolean).join(" + ");

    const sendButtonText = busy
        ? "正在发送到画布…"
        : !device
            ? "请先扫码配对电脑"
            : !target
                ? "等待电脑开启「在此画布接收」"
                : draftSummary
                    ? `发送到「${target.title}」（${draftSummary}）`
                    : `发送到「${target.title}」`;

    return <>
        {current && device && open && <ResultPreview key={current.id} device={device} row={current} close={() => setSelected(undefined)} />}
        <CanvasDialog
            open={open && !current}
            width={460}
            title="灵感采集"
            onClose={() => { if (recording) bridge?.postMessage?.("speech"); setOpen(false); }}
        >
            <fieldset disabled={busy || !loaded} className="mt-3 flex max-h-[76dvh] min-w-0 flex-col gap-3.5 overflow-y-auto text-sm">
                {/* 顶部连接状态卡片 */}
                <div className="rounded-xl border border-border/80 bg-muted/35 p-3">
                    {device ? (
                        <div className="flex items-center justify-between gap-2.5">
                            <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="flex items-center gap-2">
                                    <span className={cn(
                                        "inline-block size-2 shrink-0 rounded-full",
                                        target ? "bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.55)]" : "bg-amber-500",
                                    )} />
                                    <span className="truncate font-medium text-foreground">
                                        {target?.title || "暂无接收画布"}
                                    </span>
                                </div>
                                <p className="truncate pl-4 font-mono text-xs text-muted-foreground">
                                    {hostLabel}
                                    {!target && " · 请在电脑开启接收"}
                                </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                                {scanner && (
                                    <Button type="button" variant="outline" size="icon-sm" title="重新扫码配对" aria-label="重新扫码配对" onClick={triggerScan}>
                                        <ScanLine className="size-4" />
                                    </Button>
                                )}
                                <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={refreshingTarget}
                                    onClick={() => void refresh(device, true).catch(error)}
                                >
                                    <RefreshCw className={cn("size-3.5", refreshingTarget && "animate-spin")} />
                                    刷新
                                </Button>
                            </div>
                        </div>
                    ) : (
                        <div className="space-y-2.5">
                            <div className="flex items-start gap-2.5">
                                <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                                    <Smartphone className="size-4" />
                                </div>
                                <div className="min-w-0 flex-1 space-y-0.5">
                                    <p className="font-medium text-foreground">
                                        {paired ? "云账号未匹配" : "尚未配对电脑画布"}
                                    </p>
                                    <p className="text-xs leading-relaxed text-muted-foreground">
                                        {paired
                                            ? "请登录配对时使用的云账号，或重新扫描电脑端配对码。"
                                            : "在电脑画布底栏点击「手机采集」生成配对码，扫码即可实时投送。"}
                                    </p>
                                </div>
                            </div>
                            {scanner && (
                                <Button type="button" size="sm" className="w-full" onClick={triggerScan}>
                                    <ScanLine className="size-4" />
                                    扫码配对电脑
                                </Button>
                            )}
                        </div>
                    )}
                </div>

                {/* 分段切换：采集发送 / 生成结果 */}
                <Tabs value={tab} onValueChange={(v) => setTab(v as "capture" | "results")} className="min-w-0 gap-3">
                    <TabsList className="grid w-full grid-cols-2">
                        <TabsTrigger value="capture" className="gap-1.5">
                            <span>采集发送</span>
                            {queue.length > 0 && (
                                <Badge variant="secondary" className="h-4 px-1.5 text-[11px]">{queue.length}</Badge>
                            )}
                        </TabsTrigger>
                        <TabsTrigger value="results" disabled={!device} className="gap-1.5">
                            <span>生成结果</span>
                            {unreadCount > 0 && (
                                <Badge variant="default" className="h-4 px-1.5 text-[11px]">{unreadCount}</Badge>
                            )}
                        </TabsTrigger>
                    </TabsList>

                    {/* Tab 1：采集发送 */}
                    <TabsContent value="capture" className="mt-0 space-y-3">
                        {/* 一体化输入与图片预览卡 */}
                        <div className="overflow-hidden rounded-xl border border-border/80 bg-background/60 transition-shadow focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20">
                            {recording && (
                                <div className="flex items-center justify-between border-b border-destructive/20 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
                                    <span className="flex items-center gap-2 font-medium">
                                        <span className="inline-block size-2 animate-pulse rounded-full bg-destructive" />
                                        正在语音听写，说话内容将填入下方…
                                    </span>
                                    <button
                                        type="button"
                                        className="font-medium underline underline-offset-2"
                                        onClick={() => bridge?.postMessage?.("speech")}
                                    >
                                        结束
                                    </button>
                                </div>
                            )}

                            <div className="relative">
                                <Textarea
                                    className="min-h-24 resize-none border-0 bg-transparent px-3.5 py-3 text-sm shadow-none focus-visible:ring-0"
                                    placeholder={draft.photos.length > 0
                                        ? "描述想对图片做的处理，将自动连线到新图片节点输入框…"
                                        : "输入文字灵感、生成需求或粘贴链接…"}
                                    value={draft.text}
                                    onChange={e => setDraft({ ...draft, text: e.target.value })}
                                    onKeyDown={e => {
                                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && target && hasDraftContent && !busy) {
                                            e.preventDefault();
                                            void send(draft).catch(error);
                                        }
                                    }}
                                />
                                {draft.text.length > 0 && (
                                    <button
                                        type="button"
                                        title="清空文字"
                                        aria-label="清空文字"
                                        onClick={() => setDraft({ ...draft, text: "" })}
                                        className="absolute right-2 top-2 grid size-6 place-items-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                    >
                                        <X className="size-3.5" />
                                    </button>
                                )}
                            </div>

                            {/* 待发送图片横向预览条 */}
                            {draft.photos.length > 0 && (
                                <div className="flex gap-2 overflow-x-auto border-t border-border/60 bg-muted/20 px-3 py-2.5">
                                    {draft.photos.map((photo, idx) => (
                                        <div key={photo.key} className="relative size-20 shrink-0 overflow-hidden rounded-lg border border-border/80 bg-muted/60">
                                            <img
                                                className="size-full object-cover"
                                                src={nativeMediaUrl("images", photo.key)}
                                                alt={`待发送图片 ${idx + 1}`}
                                            />
                                            <span className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/55 px-1 text-[10px] font-medium text-white">
                                                {idx + 1}
                                            </span>
                                            <button
                                                type="button"
                                                title="移除图片"
                                                aria-label={`移除第 ${idx + 1} 张图片`}
                                                onClick={() => removeDraftPhoto(photo)}
                                                className="absolute right-1 top-1 grid size-5 place-items-center rounded-full bg-black/65 text-white transition hover:bg-destructive"
                                            >
                                                <X className="size-3" />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}

                            {/* 底部快捷采集工具条 */}
                            <div className="grid grid-cols-3 gap-1.5 border-t border-border/60 bg-muted/25 p-2">
                                <button
                                    type="button"
                                    disabled={!bridge}
                                    onClick={() => bridge?.postMessage?.("camera")}
                                    className="flex flex-col items-center justify-center gap-1 rounded-lg border border-transparent py-2 text-xs font-medium text-foreground/85 transition hover:border-border/70 hover:bg-background active:scale-[0.98] disabled:opacity-50"
                                >
                                    <Camera className="size-4 text-muted-foreground" />
                                    <span>拍照采集</span>
                                </button>
                                <button
                                    type="button"
                                    disabled={!bridge}
                                    onClick={() => bridge?.postMessage?.("speech")}
                                    className={cn(
                                        "flex flex-col items-center justify-center gap-1 rounded-lg border py-2 text-xs font-medium transition active:scale-[0.98] disabled:opacity-50",
                                        recording
                                            ? "border-destructive/40 bg-destructive/10 text-destructive"
                                            : "border-transparent text-foreground/85 hover:border-border/70 hover:bg-background",
                                    )}
                                >
                                    {recording ? <Square className="size-4 fill-current" /> : <Mic className="size-4 text-muted-foreground" />}
                                    <span>{recording ? "结束听写" : "语音输入"}</span>
                                </button>
                                <button
                                    type="button"
                                    onClick={triggerAlbum}
                                    className="flex flex-col items-center justify-center gap-1 rounded-lg border border-transparent py-2 text-xs font-medium text-foreground/85 transition hover:border-border/70 hover:bg-background active:scale-[0.98] disabled:opacity-50"
                                >
                                    <ImagePlus className="size-4 text-muted-foreground" />
                                    <span>相册选择</span>
                                </button>
                            </div>
                        </div>

                        {/* 隐藏文件选择器，供非原生相册环境由「相册选择」按钮触发 */}
                        {!scanner?.scan && (
                            <input
                                ref={fileInputRef}
                                type="file"
                                multiple
                                accept="image/*"
                                className="hidden"
                                onChange={e => { void add(Array.from(e.target.files ?? [])).catch(error); e.target.value = ""; }}
                            />
                        )}

                        {/* 主发送 CTA */}
                        <Button
                            type="button"
                            size="lg"
                            className="w-full"
                            disabled={!device || !target || !hasDraftContent || busy}
                            onClick={() => void send(draft).catch(error)}
                        >
                            {busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
                            <span className="truncate">{sendButtonText}</span>
                        </Button>

                        {/* 待重发队列 */}
                        {queue.length > 0 && (
                            <div className="space-y-2 border-t border-border/70 pt-3">
                                <div className="flex items-center justify-between">
                                    <span className="text-xs font-medium text-muted-foreground">待重发队列</span>
                                    <Badge variant="secondary" className="h-4 px-1.5 text-[11px]">{queue.length}</Badge>
                                </div>
                                <div className="space-y-2">
                                    {queue.map(d => (
                                        <div key={d.id} className="rounded-xl border border-border/80 bg-muted/25 p-3 space-y-2">
                                            <div className="flex items-start justify-between gap-2">
                                                <div className="min-w-0 flex-1 space-y-0.5">
                                                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                                                        <Badge variant="outline" className="h-4 px-1.5 text-[10px]">待发送</Badge>
                                                        {d.photos.length > 0 && <span>{d.photos.length} 张图片</span>}
                                                        {d.target?.title && <span className="truncate text-muted-foreground">· 原目标 {d.target.title}</span>}
                                                    </div>
                                                    {d.text && <p className="line-clamp-2 text-xs text-muted-foreground">{d.text}</p>}
                                                </div>
                                                {d.photos[0] && (
                                                    <img
                                                        src={nativeMediaUrl("images", d.photos[0].key)}
                                                        alt="缩略图"
                                                        className="size-10 shrink-0 rounded-md border border-border/70 object-cover"
                                                    />
                                                )}
                                            </div>
                                            <div className="flex items-center justify-end gap-2">
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="xs"
                                                    className="text-muted-foreground hover:text-destructive"
                                                    onClick={() => void save(queue.filter(q => q.id !== d.id)).then(() => Promise.all(d.photos.map(p => storage.images.removeItem(p.key)))).catch(error)}
                                                >
                                                    <Trash2 className="size-3" />
                                                    放弃
                                                </Button>
                                                <Button
                                                    type="button"
                                                    variant="outline"
                                                    size="xs"
                                                    disabled={!target}
                                                    onClick={() => void send(d).catch(error)}
                                                >
                                                    <RotateCcw className="size-3" />
                                                    {target ? `重发到「${target.title}」` : "等待画布接收"}
                                                </Button>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </TabsContent>

                    {/* Tab 2：生成结果与通知 */}
                    <TabsContent value="results" className="mt-0 space-y-3">
                        <div className="flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2.5">
                            <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                                <Bell className="size-3.5 text-muted-foreground" />
                                <span>本地完成通知</span>
                                <Switch
                                    size="sm"
                                    checked={alerts}
                                    onCheckedChange={enabled => {
                                        if (enabled) bridge?.postMessage?.("notifications");
                                        setAlerts(enabled);
                                        void storage.state.setItem("captureAlerts", enabled).catch(error);
                                    }}
                                />
                            </label>
                            <div className="flex items-center gap-2">
                                <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                    <span className={cn("inline-block size-1.5 rounded-full", connected ? "bg-emerald-500" : "bg-muted-foreground/50")} />
                                    {connected ? "已连接" : "已断开"}
                                </span>
                                <Button type="button" variant="outline" size="xs" onClick={() => setEpoch(n => n + 1)}>
                                    <RefreshCw className="size-3" />
                                    {connected ? "刷新" : "重连"}
                                </Button>
                            </div>
                        </div>

                        {results.length === 0 ? (
                            <div className="rounded-xl border border-dashed border-border/80 px-4 py-8 text-center text-xs leading-relaxed text-muted-foreground">
                                暂无推送的生成结果。在电脑端「手机采集」里打开对应设备的推送开关后，图片或视频生成完成会同步到这里。
                            </div>
                        ) : (
                            <div className="space-y-2">
                                {results.map(r => {
                                    const unread = !seen.includes(r.id);
                                    const statusVariant = r.status === "error" ? "destructive" : r.status === "partial" ? "secondary" : "outline";
                                    return (
                                        <button
                                            key={r.id}
                                            type="button"
                                            onClick={() => setSelected(r.id)}
                                            className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/80 bg-card/40 px-3.5 py-3 text-left transition hover:border-border hover:bg-accent/50 active:scale-[0.99]"
                                        >
                                            <div className="min-w-0 flex-1 space-y-1">
                                                <div className="flex items-center gap-2">
                                                    {unread && <span className="inline-block size-2 shrink-0 rounded-full bg-primary" />}
                                                    <span className="truncate font-medium text-foreground">{r.title}</span>
                                                    <Badge variant={statusVariant} className="h-4 px-1.5 text-[10px]">
                                                        {resultStatus(r)}
                                                    </Badge>
                                                </div>
                                                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                                                    <span className="inline-flex items-center gap-1">
                                                        {r.video ? <Film className="size-3" /> : <ImageIcon className="size-3" />}
                                                        {r.video ? "视频" : `${r.images.length} 张图片`}
                                                    </span>
                                                    <span>·</span>
                                                    <span>{formatShortTime(r.createdAt)}</span>
                                                </div>
                                            </div>
                                            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </TabsContent>
                </Tabs>
            </fieldset>
        </CanvasDialog>
    </>;
}
