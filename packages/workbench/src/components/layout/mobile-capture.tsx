import { useEffect, useState } from "react";
import { ScanLine, Smartphone } from "lucide-react";
import { toast } from "sonner";
import type { CaptureTarget } from "@infinite-canvas/shared/capture";
import { network } from "@workbench/services/network/runtime";
import { storage } from "@workbench/services/storage/runtime";
import { nativeMediaUrl } from "@workbench/services/storage/mobile-media";
import { CanvasDialog } from "../canvas/canvas-dialog";

type Device = { address: string; fingerprint: string; token: string };
type Photo = { key: string; mime: string };
type Draft = { id: string; text: string; photos: Photo[]; target?: CaptureTarget; host?: string };
type Scanner = { scan?: () => void; postMessage?: (command: string) => void; onmessage?: (event: MessageEvent<string>) => void };
const empty = (): Draft => ({ id: crypto.randomUUID(), text: "", photos: [] });

async function request(device: Device, path: string, data?: object, photo?: Photo, session?: string, signal?: AbortSignal) {
    const headers = new Headers();
    if (device.token) headers.set("authorization", "Bearer " + device.token);
    if (session) headers.set("x-canvas-client-id", session);
    if (data || photo) headers.set("content-type", photo?.mime || "application/json");
    const response = await network.request!(device.address + "/api/lan/capture/" + path, {
        method: photo ? "PUT" : data ? "POST" : "GET", headers, body: data ? JSON.stringify(data) : undefined, signal,
    }, "lan-capture", { lanFingerprint: device.fingerprint, parts: photo ? [{ file: { collection: "images", key: photo.key } }] : undefined });
    if (!response.ok) throw new Error(response.status === 401 ? "请重新配对" : response.status === 409 ? "目标已改变或暂停，请重新确认画布" : "采集请求失败");
    return response;
}

export function MobileCapture() {
    const [open, setOpen] = useState(false);
    const [device, setDevice] = useState<Device>();
    const [target, setTarget] = useState<CaptureTarget>();
    const [draft, setDraft] = useState<Draft>(empty);
    const [queue, setQueue] = useState<Draft[]>([]);
    const [busy, setBusy] = useState(false);
    const bridge = (window as Window & { CanvasCapture?: Scanner }).CanvasCapture;
    const [recording, setRecording] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const scanner = (window as Window & { CanvasLanScan?: Scanner }).CanvasLanScan;
    const error = (reason: unknown) => toast.error(reason instanceof Error ? reason.message : "请检查局域网连接");
    async function refresh(host: Device) {
        setTarget(undefined);
        setTarget(await (await request(host, "target")).json() ?? undefined);
    }
    useEffect(() => {
        void Promise.all([storage.state.getItem<Device>("captureDevice"), storage.state.getItem<Draft[]>("captureQueue")]).then(([host, drafts]) => {
            setDevice(host ?? undefined);
            setQueue(drafts ?? []);
            setLoaded(true);
        }).catch(error);
    }, []);
    useEffect(() => { if (open && device) void refresh(device).catch(error); }, [open, device]);
    useEffect(() => {
        if (!open || !scanner) return;
        async function pair(raw: string) {
            const { address, type, code, fingerprint } = JSON.parse(raw);
            if (type !== "capture" || !/^https:\/\/[\d.]+:\d+$/.test(address) || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("请扫描电脑上的手机采集二维码");
            const host = { address, fingerprint, token: "" };
            const response = await request(host, "pair", { code, name: "星序画布 · 移动端" });
            host.token = (await response.json()).token;
            await storage.state.setItem("captureDevice", host);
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
            if (data.error) return toast.info(data.error);
            if (data.recording != null) return setRecording(data.recording);
            setDraft(d => ({ ...d, text: [d.text, data.text].filter(Boolean).join("\n"), photos: [...d.photos, ...(data.photos ?? [])] }));
            setOpen(true);
        }
        const listener = (e: Event) => receive((e as CustomEvent<string>).detail);
        window.addEventListener("canvas-capture", listener);
        if (!scanner?.scan) bridge.onmessage = e => receive(e.data);
        bridge.postMessage?.("ready");
        return () => { window.removeEventListener("canvas-capture", listener); if (!scanner?.scan) bridge.onmessage = undefined; };
    }, [bridge, loaded, scanner]);

    async function add(files: File[]) {
        setBusy(true);
        try {
            const photos = [];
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
        if (!device || !target) return;
        if (item.host && item.host !== device.fingerprint) throw new Error("待发送内容属于另一台电脑，请先重新配对原设备");
        setBusy(true);
        try {
            const pending = { ...item, target, host: device.fingerprint };
            const rest = queue.filter(d => d.id !== item.id);
            await save([...rest, pending]);
            if (item.id === draft.id) setDraft(empty());
            const receipt = await (await request(device, "transfers/" + item.id)).json();
            if (!receipt) {
                const keys = [];
                for (const photo of item.photos) {
                    const res = await request(device, "media/" + photo.key.slice(6), undefined, photo, target.captureSessionId);
                    keys.push((await res.json()).key);
                }
                await request(device, "transfers", { transferId: item.id, captureSessionId: target.captureSessionId, text: item.text, keys }).then(r => r.json());
            }
            await save(rest);
            toast.success("已送达电脑画布");
        } finally { setBusy(false); }
    }
    return <>
        <button className="p-2" aria-label="灵感采集" title="灵感采集" onClick={() => setOpen(true)}><Smartphone size={18}/></button>
        <CanvasDialog open={open} title="灵感采集" onClose={() => { if (recording) bridge?.postMessage?.("speech"); setOpen(false); }}>
            <fieldset disabled={busy || !loaded} className="grid max-h-[76dvh] min-w-0 gap-4 overflow-auto p-4 text-sm [&_button]:rounded [&_button]:p-2 [&_button:hover]:bg-accent [&_button:disabled]:opacity-50">
                <div className="flex items-center justify-between">
                    <button className="flex gap-2" onClick={() => scanner?.postMessage ? scanner.postMessage("scan") : scanner?.scan?.()}><ScanLine size={16}/>扫码配对</button>
                    {device && <button onClick={() => void refresh(device).catch(error)}>刷新画布</button>}
                </div>
                <p>{device ? device.address + " · " + (target?.title || "暂无接收画布") : "在电脑画布底栏打开手机采集，生成配对码。"}</p>
                <textarea className="min-h-24 rounded-lg border bg-transparent p-3" placeholder="输入文字灵感或粘贴链接" value={draft.text} onChange={e => setDraft({ ...draft, text: e.target.value })}/>
                <div className="flex flex-wrap justify-around">
                    <button onClick={() => bridge?.postMessage?.("camera")}>拍照采集</button>
                    <button onClick={() => bridge?.postMessage?.("speech")}>{recording ? "结束听写" : "语音输入"}</button>
                    {scanner?.scan && <button onClick={() => bridge?.postMessage?.("album")}>相册选择</button>}
                </div>
                {!scanner?.scan && <input type="file" multiple accept="image/*" onChange={e => { void add(Array.from(e.target.files ?? [])).catch(error); e.target.value = ""; }}/> }
                <div className="flex gap-2 overflow-auto">{draft.photos.map(photo => <button key={photo.key} title="移除图片" onClick={() => setDraft({ ...draft, photos: draft.photos.filter(p => p !== photo) })}>
                    <img className="size-20 object-contain" src={nativeMediaUrl("images", photo.key)} alt="待发送"/>
                </button>)}</div>
                <button disabled={!target || !draft.photos.length && !draft.text.trim()} onClick={() => void send(draft).catch(error)}>{busy ? "处理中…" : "确认发送到当前画布"}</button>
                {queue.map(d => <div key={d.id} className="border-t py-2">
                    <p className="truncate">待发送 · {d.target?.title} · {d.photos.length} 张图片 {d.text}</p>
                    <button disabled={!target} onClick={() => void send(d).catch(error)}>确认重发到 {target?.title}</button>
                    <button onClick={() => void save(queue.filter(q => q.id !== d.id)).catch(error)}>放弃</button>
                </div>)}
            </fieldset>
        </CanvasDialog>
    </>;
}
