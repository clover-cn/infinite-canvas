import { nativeAppVersion, nativeDeviceDetails } from "@workbench/services/workbench-device";
import { getLanSyncStatus, subscribeLanSyncStatus, waitForReconnect } from "@workbench/services/storage/lan-sync";
import { cloudCaptureRequest, pairCloudCapture, watchCaptureResults, type CloudPeer } from "@workbench/services/capture-wire";
import { CloudSyncError } from "@workbench/services/cloud-collaboration";
import { cloudServerAddress } from "@workbench/services/cloud-runtime";
import { createParser } from "eventsource-parser";
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ScanLine, Smartphone } from "lucide-react";
import { toast } from "sonner";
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

const ImageCompare = lazy(() => import("../canvas/image-compare"));

function ResultPreview({ device, row, close }: { device: Device; row: CaptureResult; close: () => void }) {
    const [index, setIndex] = useState(0);
    const [compare, setCompare] = useState(false);
    const [url, setUrl] = useState("");
    const [missing, setMissing] = useState(false);
    const [scale, setScale] = useState(1);
    const image = row.images[index];
    const read = async (slot: string, signal: AbortSignal) => (await request(device, "results/" + row.id + "/" + encodeURIComponent(slot), undefined, undefined, undefined, signal)).blob();
    const recommend = async (imageId: string) => {
        await request(device, "selections", { resultId: row.id, imageId });
        toast.success("已提交，请在桌面确认");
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
    return <CanvasDialog title={row.title + " · " + resultStatus(row)} open onClose={close} width={640}>
        <div className="grid gap-3 p-2">
            <div className="max-h-[58dvh] overflow-auto">
                {missing ? "原件不可用或授权已失效" : url ? row.video
                    ? <video controls playsInline className="w-full" src={url} onError={() => setMissing(true)}/>
                    : <img alt="生成结果" className="max-w-none" src={url} style={{ width: scale * 100 + "%" }} onError={() => setMissing(true)} onClick={() => setScale(scale === 1 ? 2 : 1)}/>
                    : image || row.video ? "正在读取原件…" : "暂无可预览原件"}
            </div>
            {!!image && <div className="flex flex-wrap gap-3">
                {row.images.map((item, i) => <button key={item.id} onClick={() => setIndex(i)} aria-pressed={index === i}>第 {i + 1} 张</button>)}
                {row.images.length > 1 && <button onClick={() => setCompare(true)}>对比与盲选</button>}
                <button disabled={!url || missing} onClick={() => void recommend(image.id).catch(() => toast.error("请在桌面打开原画布并开启接收"))}>推荐为主图</button>
            </div>}
        </div>
    </CanvasDialog>;
}

export function CaptureButton() {
    return <button className="p-2" aria-label="灵感采集" title="灵感采集" onClick={() => window.dispatchEvent(new Event("open-capture"))}><Smartphone size={18}/></button>;
}

export function MobileCapture() {
    const [open, setOpen] = useState(false);
    const [paired, setDevice] = useState<Device>();
    const account = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus).cloudAccount;
    const device = paired && "room" in paired && (paired.account !== account?.id || paired.address !== cloudServerAddress()) ? undefined : paired;
    const refreshVersion = useRef(0);
    const sending = useRef<AbortController | null>(null);
    const [target, setTarget] = useState<CaptureTarget>();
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
    const [epoch, setEpoch] = useState(0);
    const [connected, setConnected] = useState(false);
    const current = results.find(r => r.id === selected);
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
            if (alerts && known && !known.has(row.id)) bridge?.postMessage?.(JSON.stringify({ id: row.id, message: row.title + " · " + resultStatus(row) }));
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
    }, [device, epoch, alerts, bridge]);
    useEffect(() => {
        if (!current || seen.includes(current.id)) return;
        const next = [...seen, current.id];
        setSeen(next);
        void storage.state.setItem("captureSeen", next).catch(error);
    }, [current, seen]);
    async function refresh(host: Device) {
        const version = ++refreshVersion.current;
        setTarget(undefined);
        const next = await (await request(host, "target")).json();
        if (version === refreshVersion.current) setTarget(next ?? undefined);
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
            if (data.open) { setOpen(true); setSelected(data.open); setEpoch(n => n + 1); return; }
            if (data.error) return toast.info(data.error);
            if (data.recording != null) return setRecording(data.recording);
            setDraft(d => ({ ...d, text: [d.text, data.text].filter(Boolean).join("\n"), photos: [...d.photos, ...(data.photos ?? [])] }));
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
            setDraft(d => ({ ...d, photos: [...d.photos, ...photos] }));
        } finally { setBusy(false); }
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
            toast.success("已送达电脑画布");
        } finally {
            sending.current = null;
            setBusy(false);
        }
    }
    return <>
        {current && device && open && <ResultPreview key={current.id} device={device} row={current} close={() => setSelected(undefined)} />}
        <CanvasDialog open={open && !current} title="灵感采集" onClose={() => { if (recording) bridge?.postMessage?.("speech"); setOpen(false); }}>
            <fieldset disabled={busy || !loaded} className="grid max-h-[76dvh] min-w-0 gap-4 overflow-auto p-4 text-sm [&_button]:rounded [&_button]:p-2 [&_button:hover]:bg-accent [&_button:disabled]:opacity-50">
                <div className="flex items-center justify-between">
                    <button className="flex gap-2" onClick={() => scanner?.postMessage ? scanner.postMessage("scan") : scanner?.scan?.()}><ScanLine size={16}/>扫码配对</button>
                    {device && <button onClick={() => void refresh(device).catch(error)}>刷新画布</button>}
                </div>
                <p>{device ? ("room" in device ? "网页版" : device.address) + " · " + (target?.title || "暂无接收画布")
                    : paired ? "请登录配对时使用的云账号，或重新扫码。" : "在电脑画布底栏打开手机采集，生成配对码。网页版请登录同一云账号。"}</p>
                <textarea className="min-h-24 rounded-lg border bg-transparent p-3" placeholder="输入文字灵感或粘贴链接" value={draft.text} onChange={e => setDraft({ ...draft, text: e.target.value })}/>
                <div className="flex flex-wrap justify-around">
                    <button onClick={() => bridge?.postMessage?.("camera")}>拍照采集</button>
                    <button onClick={() => bridge?.postMessage?.("speech")}>{recording ? "结束听写" : "语音输入"}</button>
                    {scanner?.scan && <button onClick={() => bridge?.postMessage?.("album")}>相册选择</button>}
                </div>
                {!scanner?.scan && <input type="file" multiple accept="image/*" onChange={e => { void add(Array.from(e.target.files ?? [])).catch(error); e.target.value = ""; }}/> }
                <div className="flex gap-2 overflow-auto">{draft.photos.map(photo => <button key={photo.key} title="移除图片" onClick={() => {
                    setDraft({ ...draft, photos: draft.photos.filter(p => p !== photo) });
                    void storage.images.removeItem(photo.key).catch(error);
                }}>
                    <img className="size-20 object-contain" src={nativeMediaUrl("images", photo.key)} alt="待发送"/>
                </button>)}</div>
                <button disabled={!target || !draft.photos.length && !draft.text.trim()} onClick={() => void send(draft).catch(error)}>{busy ? "处理中…" : "确认发送到当前画布"}</button>
                {queue.map(d => <div key={d.id} className="border-t py-2">
                    <p className="truncate">待发送 · {d.target?.title} · {d.photos.length} 张图片 {d.text}</p>
                    <button disabled={!target} onClick={() => void send(d).catch(error)}>确认重发到 {target?.title}</button>
                    <button onClick={() => void save(queue.filter(q => q.id !== d.id)).then(() => Promise.all(d.photos.map(p => storage.images.removeItem(p.key)))).catch(error)}>放弃</button>
                </div>)}
                {device && <section className="grid gap-2 border-t pt-3">
                    <div className="flex items-center justify-between"><strong>生成结果</strong>
                        <button onClick={() => setEpoch(n => n + 1)}>{connected ? "刷新" : "重新连接"}</button>
                    </div>
                    <label><input type="checkbox" checked={alerts} onChange={e => {
                        const enabled = e.target.checked;
                        if (enabled) bridge?.postMessage?.("notifications");
                        setAlerts(enabled);
                        void storage.state.setItem("captureAlerts", enabled).catch(error);
                    }}/> 本地通知</label>
                    {results.map(r => <button key={r.id} className="text-left" onClick={() => setSelected(r.id)}>
                        {seen.includes(r.id) ? "" : "未读 · "}{r.title} · {resultStatus(r)} · {new Date(r.createdAt).toLocaleString()}
                    </button>)}
                </section>}
            </fieldset>
        </CanvasDialog>
    </>;
}
