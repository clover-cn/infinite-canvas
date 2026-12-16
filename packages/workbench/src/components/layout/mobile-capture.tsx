import { nativeAppVersion, nativeDeviceDetails } from "@workbench/services/workbench-device";
import { getLanSyncStatus, subscribeLanSyncStatus, waitForReconnect } from "@workbench/services/storage/lan-sync";
import { cloudCaptureRequest, pairCloudCapture, watchCaptureResults, type CloudPeer } from "@workbench/services/capture-wire";
import type { TransferRoute } from "@infinite-canvas/shared/peer";
import { CaptureDirect, captureQr, directLinks, subscribeCaptureRoute } from "@workbench/services/capture-direct";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { CloudSyncError } from "@workbench/services/cloud-collaboration";
import { cloudServerAddress } from "@workbench/services/cloud-runtime";
import { createParser } from "eventsource-parser";
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import {
    AlertCircle, Bell, Camera, Check, ChevronRight, Clock, Columns2, Film, ImageIcon, ImagePlus,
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
import { TransferPath } from "../transfer-path";

type Device = { address: string; fingerprint: string; token: string } | (CloudPeer & { fingerprint: string });
type Host = { fingerprint: string; name: string; lan?: Device; cloud?: CloudPeer & { fingerprint: string } };
type Photo = { key: string; mime: string };
type Draft = { id: string; text: string; photos: Photo[]; target?: CaptureTarget; host?: string };
type Scanner = { scan?: () => void; postMessage?: (command: string) => void; onmessage?: (event: MessageEvent<string>) => void };
const empty = (): Draft => ({ id: crypto.randomUUID(), text: "", photos: [] });
/** 离线直连回执码有效倒计时（秒），与 WebView 底层 ICE 握手超时窗口匹配。 */
const answerTimeoutSeconds = 25;

async function request(device: Device, path: string, data?: object, photo?: Photo, session?: string,
    signal?: AbortSignal, via?: (route: TransferRoute) => void) {
    if ("room" in device) return cloudCaptureRequest(device, path, data, photo, session, signal, via);
    const headers = new Headers();
    if (device.token) headers.set("authorization", "Bearer " + device.token);
    if (session) headers.set("x-canvas-client-id", session);
    if (data || photo) headers.set("content-type", photo?.mime || "application/json");
    via?.("lan");
    const response = await network.request!(device.address + "/api/lan/capture/" + path, {
        method: photo ? "PUT" : data ? "POST" : "GET", headers, body: data ? JSON.stringify(data) : undefined, signal,
    }, "lan-capture", { lanFingerprint: device.fingerprint, parts: photo ? [{ file: { collection: "images", key: photo.key } }] : undefined });
    if (response.status === 401) { window.dispatchEvent(new CustomEvent("capture-revoked", { detail: device })); throw new Error("请重新配对"); }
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
    const [source, setSource] = useState<TransferRoute>();
    const [index, setIndex] = useState(0);
    const [compare, setCompare] = useState(false);
    const [url, setUrl] = useState("");
    const [missing, setMissing] = useState(false);
    const [scale, setScale] = useState(1);
    const [recommending, setRecommending] = useState(false);
    const image = row.images[index];
    const read = async (slot: string, signal: AbortSignal, via?: (route: TransferRoute) => void) =>
        (await request(device, "results/" + row.id + "/" + encodeURIComponent(slot), undefined, undefined, undefined, signal, via)).blob();
    const recommend = async (imageId: string) => {
        setRecommending(true);
        try {
            await request(device, "selections", { resultId: row.id, imageId });
            toast.success("已提交推荐，请在接收端确认");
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
        setSource(undefined);
        void read(row.video ? "video" : image.id, controller.signal, route => {
            if (!controller.signal.aborted) setSource(route);
        }).then(blob => {
            if (!controller.signal.aborted) setUrl(local = URL.createObjectURL(blob));
        }).catch(() => { if (!controller.signal.aborted) setMissing(true); });
        return () => { controller.abort(); if (local) URL.revokeObjectURL(local); };
    }, [device, row, image, compare]);
    if (compare) return <Suspense fallback={null}><ImageCompare items={row.images.map(item => ({
        ...item, storageKey: undefined, title: row.title, nodeId: row.nodeId, read: signal => read(item.id, signal),
    }))} close={() => setCompare(false)} apply={item => recommend(item.id)}/></Suspense>;
    return <CanvasDialog title={row.title} description={resultStatus(row) + " · " + formatShortTime(row.createdAt)} open onClose={close} width={640}>
        <div className="mt-3 space-y-3">
            {source && !missing && <TransferPath label="原件回传" route={source} />}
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
                        onClick={() => void recommend(image.id).catch(() => toast.error("请在接收端打开原画布并开启接收"))}
                    >
                        {recommending ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                        推荐为主图
                    </Button>
                </div>
            )}
        </div>
    </CanvasDialog>;
}

export function CaptureButton({ className, style }: { className?: string; style?: CSSProperties } = {}) {
    return (
        <button
            type="button"
            className={cn(
                "inline-flex size-9 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-black/5 dark:hover:bg-white/10",
                className,
            )}
            style={style}
            aria-label="灵感采集"
            title="灵感采集"
            onClick={() => window.dispatchEvent(new Event("open-capture"))}
        >
            <Smartphone className={className ? "size-4" : "size-[18px]"} />
        </button>
    );
}

export function MobileCapture() {
    const [open, setOpen] = useState(false);
    const [tab, setTab] = useState<"capture" | "results">("capture");
    const [hosts, setHosts] = useState<Host[]>([]);
    const [active, setActive] = useState("");
    const [preferCloud, setPreferCloud] = useState(false);
    const [answerQr, setAnswerQr] = useState("");
    const [answerExpired, setAnswerExpired] = useState(false);
    const [answerRemaining, setAnswerRemaining] = useState(0);
    const pendingAnswer = useRef("");
    const paired = active ? hosts.find(h => h.fingerprint === active) : hosts[0];
    const account = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus).cloudAccount;
    const peer = paired?.cloud;
    const route = useSyncExternalStore(subscribeCaptureRoute, () => peer && directLinks.get(peer.id)?.route || "cloud");
    const direct = peer && directLinks.get(peer.id)?.open;
    const cloud = peer && (peer.token ? peer.account === account?.id && peer.address === cloudServerAddress() : direct) ? peer : undefined;
    const device = preferCloud && cloud ? cloud : paired?.lan ?? cloud;
    const refreshVersion = useRef(0);
    const sending = useRef<AbortController | null>(null);
    const [sent, setSent] = useState<{ host: string; session: string; route: TransferRoute }>();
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
        void storage.state.getItem<string[]>("captureSeen").then(ids => setSeen(ids ?? []));
        void storage.state.getItem<boolean>("captureAlerts").then(value => setAlerts(Boolean(value)));
        const revoke = (event: Event) => {
            const revoked = (event as CustomEvent<Device>).detail;
            setHosts(prev => prev.map(h => h.lan === revoked ? { ...h, lan: undefined } : h.cloud === revoked ? { ...h, cloud: undefined } : h)
                .filter(h => h.lan || h.cloud));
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
                if (event.type === "revoked") window.dispatchEvent(new CustomEvent("capture-revoked", { detail: host }));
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
                    if (!("room" in host) && cloud && !sending.current) {
                        setPreferCloud(true);
                        return;
                    }
                    if ("room" in host) {
                        if (reason instanceof CloudSyncError && reason.code === "CAPTURE_REVOKED") {
                            window.dispatchEvent(new CustomEvent("capture-revoked", { detail: host }));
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
    }, [device, epoch, bridge, cloud]);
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
                if (!next && host === paired?.lan && cloud && !sending.current) { setPreferCloud(true); return; }
                setTarget(next ?? undefined);
                if (notify) toast.success(next?.title ? `已连接画布「${next.title}」` : "接收端暂未开启画布接收");
            }
        } catch (reason) {
            if (version !== refreshVersion.current) return;
            setTarget(undefined);
            if (host === paired?.lan && cloud && !sending.current) setPreferCloud(true);
            else throw reason;
        } finally {
            if (version === refreshVersion.current) setRefreshingTarget(false);
        }
    }
    useEffect(() => {
        void Promise.all([storage.state.getItem<Host[]>("captureDevices"), storage.state.getItem<Draft[]>("captureQueue")]).then(([host, drafts]) => {
            setHosts(host ?? []);
            setActive(host?.[0]?.fingerprint ?? "");
            setQueue(drafts ?? []);
            setLoaded(true);
        }).catch(error);
    }, []);
    useEffect(() => {
        if (!loaded) return;
        const saved = hosts.filter(h => h.lan || h.cloud?.token);
        saved.sort((a, b) => Number(b.fingerprint === active) - Number(a.fingerprint === active));
        void storage.state.setItem("captureDevices", saved).catch(error);
    }, [hosts, active, loaded]);
    useEffect(() => () => { for (const link of directLinks.values()) link.close(); }, []);
    useEffect(() => {
        setRefreshingTarget(false);
        setTarget(undefined);
        setSelected(undefined);
        setResults([]);
        if (!device) setTab("capture");
        return () => { refreshVersion.current++; sending.current?.abort(); };
    }, [device]);
    useEffect(() => { if (open && device) void refresh(device).catch(error); }, [open, device, epoch]);
    useEffect(() => {
        if (!open || !scanner) return;
        async function pair(raw: string) {
            const qr = JSON.parse(raw);
            const { type, room, id, offer } = qr;
            const lan = type === "capture" ? qr : qr.lan;
            if (type !== "capture" && type !== "web-capture") throw new Error("请扫描手机采集配对码");
            if (type === "web-capture" && ![room, id].every(v => typeof v === "string" && /^[a-f0-9-]{36}$/.test(v))) throw new Error("采集码无效");
            if (type === "web-capture" && hosts.some(h => h.cloud?.id === id)) throw new Error("此配对码已使用，请在接收端刷新配对码");
            if (lan && (typeof lan.address !== "string" || typeof lan.fingerprint !== "string" || !/^https:\/\/[\d.]+:\d+$/.test(lan.address) || !/^[a-f0-9]{64}$/.test(lan.fingerprint))) throw new Error("局域网地址无效");
            let link: CaptureDirect | undefined;
            let answer: string | undefined;
            if (typeof offer === "string" && type === "web-capture" && typeof RTCPeerConnection !== "undefined") {
                try {
                    directLinks.get(id)?.close();
                    link = new CaptureDirect(id, open => {
                        const wasPending = pendingAnswer.current === id;
                        if (wasPending) pendingAnswer.current = "";
                        if (open) {
                            setAnswerQr("");
                            setAnswerExpired(false);
                            setAnswerRemaining(0);
                            toast.success("已建立局域网直连");
                        } else {
                            directLinks.delete(id);
                            setHosts(prev => prev.filter(h => h.cloud?.id !== id || h.cloud?.token || h.lan));
                            // 底层 WebRTC 提前超时断开时切到失效提示卡，避免回执码静默消失。
                            if (wasPending) {
                                setAnswerExpired(true);
                                setAnswerRemaining(0);
                            }
                        }
                        setEpoch(n => n + 1);
                    });
                    directLinks.set(id, link);
                    answer = await link.describe(offer);
                } catch (reason) {
                    link?.close();
                    if (!qr.account) throw reason;
                }
            }
            const fingerprint = lan?.fingerprint ?? room;
            const host: Host = { fingerprint, name: [typeof qr.platform === "string" ? qr.platform : "桌面", typeof qr.title === "string" && qr.title, fingerprint.slice(0, 6)].filter(Boolean).join(" · ") };
            async function pairLan() {
                if (!lan) return;
                const device = { address: lan.address, fingerprint: lan.fingerprint, token: "" };
                const response = await request(device, "pair", { code: lan.code, name: "星序画布 · 移动端" });
                device.token = (await response.json()).token;
                host.lan = device;
            }
            const [local, remote] = await Promise.allSettled([
                pairLan(),
                type === "web-capture" && qr.account ? pairCloudCapture(raw, answer) : undefined,
            ]);
            if (remote.status === "fulfilled") host.cloud = remote.value;
            if (!host.cloud && answer && link && !link.open && directLinks.has(id)) {
                const image = await captureQr({ type: "capture-answer", id, answer });
                if (!link.open && directLinks.has(id)) {
                    pendingAnswer.current = id;
                    setAnswerExpired(false);
                    setAnswerRemaining(answerTimeoutSeconds);
                    setAnswerQr(image);
                }
            }
            if (!host.cloud && answer && directLinks.has(id)) host.cloud = { room, id, fingerprint: room, address: "", account: "", token: "" };
            if (!host.cloud && !host.lan) {
                if (remote.status === "rejected") throw remote.reason;
                if (local.status === "rejected") throw local.reason;
                throw new Error("当前设备不支持局域网直连，请登录云端后重新配对");
            }
            const previous = hosts.find(h => h.fingerprint === fingerprint || room && h.cloud?.room === room)?.cloud;
            if (previous && previous.id !== id) directLinks.get(previous.id)?.close();
            setHosts(prev => [host, ...prev.filter(h => h.fingerprint !== fingerprint && (!room || h.cloud?.room !== room))]);
            setActive(fingerprint);
            setPreferCloud(false);
            if (host.cloud?.token || host.lan) toast.success(host.lan && host.cloud ? "局域网和云端已配对" : host.lan ? "已通过局域网配对" : "已通过云端配对");
        }
        const receive = (e: Event) => void pair((e as CustomEvent<string>).detail).catch(error);
        if (scanner.postMessage) scanner.onmessage = e => void pair(e.data).catch(error);
        window.addEventListener("canvas-lan-scan", receive);
        return () => { window.removeEventListener("canvas-lan-scan", receive); if (scanner.postMessage) scanner.onmessage = undefined; };
    }, [open, scanner, hosts]);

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
        const show = () => { if (!sending.current) setPreferCloud(false); setOpen(true); setEpoch(n => n + 1); };
        window.addEventListener("open-capture", show);
        window.addEventListener("canvas-capture", listener);
        if (!scanner?.scan) bridge.onmessage = e => receive(e.data);
        bridge.postMessage?.("ready");
        return () => { window.removeEventListener("open-capture", show); window.removeEventListener("canvas-capture", listener); if (!scanner?.scan) bridge.onmessage = undefined; };
    }, [bridge, loaded, scanner]);

    useEffect(() => {
        if (!answerQr || answerExpired) return;
        const deadline = Date.now() + answerTimeoutSeconds * 1000;
        setAnswerRemaining(answerTimeoutSeconds);
        const timer = window.setInterval(() => {
            const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
            setAnswerRemaining(left);
            if (left > 0) return;
            window.clearInterval(timer);
            const pendingId = pendingAnswer.current;
            if (!pendingId) return;
            pendingAnswer.current = "";
            setAnswerExpired(true);
            const pendingLink = directLinks.get(pendingId);
            if (pendingLink && !pendingLink.open) pendingLink.close();
        }, 250);
        return () => window.clearInterval(timer);
    }, [answerQr, answerExpired]);

    function cancelPendingAnswer() {
        pendingAnswer.current = "";
        setAnswerQr("");
        setAnswerExpired(false);
        setAnswerRemaining(0);
        for (const link of directLinks.values()) if (!link.open && !hosts.some(h => h.cloud?.id === link.id && h.cloud.token)) link.close();
    }

    function triggerScan() {
        cancelPendingAnswer();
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
        if (!paired || !device || !target || sending.current) return;
        if (item.host && item.host !== paired.fingerprint) throw new Error("请切换回原接收设备");
        if (item.target && item.target.projectId !== target.projectId) throw new Error("请先在原画布开启接收");
        const controller = sending.current = new AbortController();
        setSent(undefined);
        let lastRoute: TransferRoute | undefined;
        const via = (route: TransferRoute) => {
            if (controller.signal.aborted || route === lastRoute) return;
            lastRoute = route;
            setSent({ host: paired.fingerprint, session: target.captureSessionId, route });
        };
        const deliver = async (route: Device) => {
            // 照片按实际发送分片显示；纯文字按正文显示，不让探测或回执请求覆盖它。
            const submit = (path: string, data?: object, photo?: Photo) =>
                request(route, path, data, photo, photo ? target.captureSessionId : undefined, controller.signal,
                    photo || (path === "transfers" && !item.photos.length) ? via : undefined);
            const current: CaptureTarget | null = await (await submit("target")).json();
            if (current?.captureSessionId !== target.captureSessionId || current.projectId !== target.projectId) {
                throw new Error("接收画布已改变，请刷新后重试");
            }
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
        };
        setBusy(true);
        try {
            const pending = { ...item, target, host: paired.fingerprint };
            const rest = queue.filter(d => d.id !== item.id);
            await save([...rest, pending]);
            if (item.id === draft.id) setDraft(current => current === item ? empty() : current);
            try {
                await deliver(paired.lan ?? device);
                if (paired.lan) setPreferCloud(false);
            } catch (reason) {
                controller.signal.throwIfAborted();
                if (!cloud?.token || (!paired.lan && (!direct || directLinks.get(cloud.id)?.open))) throw reason;
                await deliver(cloud);
                setPreferCloud(true);
            }
            await save(rest);
            for (const photo of item.photos) await storage.images.removeItem(photo.key).catch(error);
            toast.success(`已送达「${target.title}」`);
        } catch (error) {
            setSent(undefined);
            throw error;
        } finally {
            sending.current = null;
            setBusy(false);
        }
    }

    const hasDraftContent = draft.photos.length > 0 || draft.text.trim().length > 0;
    const recent = sent && sent.host === paired?.fingerprint && sent.session === target?.captureSessionId ? sent.route : undefined;
    const draftSummary = [
        draft.photos.length ? `${draft.photos.length} 张图片` : "",
        draft.text.trim() ? "文字" : "",
    ].filter(Boolean).join(" + ");

    const sendButtonText = busy
        ? "正在发送到画布…"
        : !device
            ? "请先扫码配对画布"
            : !target
                ? "等待接收端开启「在此画布接收」"
                : draftSummary
                    ? `发送到「${target.title}」（${draftSummary}）`
                    : `发送到「${target.title}」`;

    return <>
        {current && device && open && <ResultPreview key={current.id} device={device} row={current} close={() => setSelected(undefined)} />}
        <CanvasDialog
            open={open && !current}
            width={460}
            title="灵感采集"
            onClose={() => {
                if (recording) bridge?.postMessage?.("speech");
                if (answerQr || answerExpired) cancelPendingAnswer();
                setOpen(false);
            }}
        >
            <fieldset disabled={busy || !loaded} className="mt-3 flex max-h-[76dvh] min-w-0 flex-col gap-3.5 overflow-y-auto text-sm">
                {(answerQr || answerExpired) ? (
                    <div className="space-y-3">
                        {/* 离线直连两步进度提示 */}
                        <div className="flex items-center justify-center gap-2 text-xs">
                            <div className="inline-flex items-center gap-1.5 font-medium text-emerald-600 dark:text-emerald-400">
                                <span className="grid size-5 place-items-center rounded-full bg-emerald-500/15">
                                    <Check className="size-3" />
                                </span>
                                <span>已扫平板配对码</span>
                            </div>
                            <div className={cn("h-px w-8", answerExpired ? "bg-amber-500/40" : "bg-emerald-500/40")} />
                            <div className={cn(
                                "inline-flex items-center gap-1.5 font-medium",
                                answerExpired ? "text-amber-600 dark:text-amber-400" : "text-foreground",
                            )}>
                                <span className={cn(
                                    "grid size-5 place-items-center rounded-full text-[11px]",
                                    answerExpired ? "bg-amber-500/15 text-amber-600 dark:text-amber-400" : "bg-foreground text-background",
                                )}>
                                    {answerExpired ? "!" : "2"}
                                </span>
                                <span>{answerExpired ? "回执码已失效" : "等待平板扫回执码"}</span>
                            </div>
                        </div>

                        {answerExpired ? (
                            <div className="flex flex-col items-center gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-6 text-center">
                                <div className="grid size-10 place-items-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400">
                                    <AlertCircle className="size-5" />
                                </div>
                                <div className="space-y-1">
                                    <p className="text-sm font-medium text-foreground">回执码已超时失效</p>
                                    <p className="text-xs leading-relaxed text-muted-foreground">
                                        离线直连需在有效时间内由平板扫描回执码。请先在平板刷新配对码，再用手机重新扫码。
                                    </p>
                                </div>
                                <div className="mt-1 flex items-center gap-2">
                                    <Button type="button" size="sm" onClick={triggerScan}>
                                        <ScanLine className="size-4" />
                                        重新扫码
                                    </Button>
                                    <Button type="button" variant="ghost" size="sm" onClick={cancelPendingAnswer}>
                                        返回
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <>
                                <div className="flex items-start gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3 py-2.5 text-xs leading-relaxed text-emerald-700 dark:text-emerald-300">
                                    <Check className="mt-0.5 size-4 shrink-0" />
                                    <span>扫码成功！请在平板上点击「手机已扫码，扫描回执码」，扫描下方二维码完成离线直连。</span>
                                </div>

                                <div className="flex flex-col items-center gap-3 rounded-xl border border-border/80 bg-card/40 p-4">
                                    <div className="rounded-xl border border-black/10 bg-white p-2.5 shadow-xs">
                                        <img className="w-64 max-w-full select-none" src={answerQr} alt="手机直连回执码" />
                                    </div>
                                    <div className={cn(
                                        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
                                        answerRemaining <= 8
                                            ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                                            : "bg-muted text-muted-foreground",
                                    )}>
                                        <Clock className="size-3.5" />
                                        <span>请尽快用平板扫码，剩余 {answerRemaining} 秒有效</span>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <Button type="button" variant="outline" size="sm" onClick={triggerScan}>
                                            <ScanLine className="size-3.5" />
                                            重新扫码
                                        </Button>
                                        <Button type="button" variant="ghost" size="sm" onClick={cancelPendingAnswer}>
                                            取消配对
                                        </Button>
                                    </div>
                                </div>
                            </>
                        )}
                    </div>
                ) : (
                    <>
                {hosts.length > 0 && <Select value={paired?.fingerprint ?? ""} disabled={busy} onValueChange={value => {
                    cancelPendingAnswer();
                    setActive(value);
                    setPreferCloud(false);
                }}>
                    <SelectTrigger aria-label="接收设备" className="w-full"><SelectValue placeholder="请选择接收设备" /></SelectTrigger>
                    <SelectContent>{hosts.map(h => <SelectItem key={h.fingerprint} value={h.fingerprint}>{h.name}</SelectItem>)}</SelectContent>
                </Select>}
                <div className="rounded-xl border border-border/80 bg-muted/35 p-3">
                    {device ? (
                        <div className="flex flex-wrap items-center justify-between gap-2.5">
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
                                {!target ? (
                                    <p className="pl-4 text-xs text-muted-foreground">请在接收端开启接收</p>
                                ) : !("room" in device) && (
                                    <p className="truncate pl-4 font-mono text-xs text-muted-foreground">{device.address.replace(/^https:\/\//, "")}</p>
                                )}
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
                                    onClick={() => preferCloud && paired?.lan ? setPreferCloud(false) : void refresh(device, true).catch(error)}
                                >
                                    <RefreshCw className={cn("size-3.5", refreshingTarget && "animate-spin")} />
                                    刷新
                                </Button>
                            </div>
                            {target && (
                                <div role="status" className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/70 pt-2.5">
                                    <TransferPath label="当前通道" route={"room" in device ? route : "lan"} />
                                    {recent && <TransferPath label={busy ? "正在发送" : "上次发送"} route={recent} />}
                                </div>
                            )}
                        </div>
                    ) : (
                        <div className="space-y-2.5">
                            <div className="flex items-start gap-2.5">
                                <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                                    <Smartphone className="size-4" />
                                </div>
                                <div className="min-w-0 flex-1 space-y-0.5">
                                    <p className="font-medium text-foreground">
                                        {paired ? "接收设备未连接" : "尚未配对画布"}
                                    </p>
                                    <p className="text-xs leading-relaxed text-muted-foreground">
                                        {paired
                                            ? "请登录配对账号，或重新扫描接收端配对码。"
                                            : "在接收端画布工具栏点击「手机采集」生成配对码，扫码即可实时投送。"}
                                    </p>
                                </div>
                            </div>
                            {scanner && (
                                <Button type="button" size="sm" className="w-full" onClick={triggerScan}>
                                    <ScanLine className="size-4" />
                                    扫码配对画布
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
                                暂无推送的生成结果。在接收端「手机采集」里打开对应设备的推送开关后，图片或视频生成完成会同步到这里。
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
                    </>
                )}
            </fieldset>
        </CanvasDialog>
    </>;
}
