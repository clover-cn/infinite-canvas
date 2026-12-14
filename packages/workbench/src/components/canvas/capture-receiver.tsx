import { useEffect, useRef, useState } from "react";
import { Smartphone } from "lucide-react";
import { toast } from "sonner";
import { buildImageSlotSelection } from "./nodes/image-transactions";
import type { CaptureResult, CaptureDevice, CaptureTransfer } from "@infinite-canvas/shared/capture";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { CanvasViewController } from "@workbench/lib/canvas/canvas-view";
import { createCanvasNode, imageMetadata } from "@workbench/lib/canvas/canvas-node-factory";
import { fitNodeSize } from "@workbench/lib/canvas/canvas-node-size";
import { imageBlobDimensions, readImageBlob } from "@workbench/services/image-storage";
import { workspaceClientId } from "@workbench/services/lan-workspace";
import { CanvasDialog } from "./canvas-dialog";

const root = "/api/lan/admin/capture";
async function admin<T>(path: string, method = "GET", data?: unknown): Promise<T> {
    const res = await fetch(root + path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
    if (!res.ok) throw new Error("请确认接收服务和局域网地址");
    return res.status === 204 ? undefined : res.json();
}

type Message = CaptureTransfer & { key: string; type: string };

export function CaptureReceiver({ session, view, title }: { session: CanvasSession; view: CanvasViewController; title: string }) {
    const [open, setOpen] = useState(false);
    const [address, setAddress] = useState("");
    const [addresses, setAddresses] = useState<string[]>([]);
    const [devices, setDevices] = useState<CaptureDevice[]>([]);
    const [qr, setQr] = useState("");
    const pairing = useRef(0);
    const [enabled, setEnabled] = useState(false);
    const [id, setId] = useState("");
    const [ready, setReady] = useState(false);
    const cursor = useRef<{ x: number; y: number } | null>(null);
    const failed = () => toast.error("手机采集连接失败，请检查网络和接收状态");
    const [authorized, setAuthorized] = useState<string[]>([]);
    useEffect(() => {
        if (!ready || !id || !authorized.length) return;
        let active = true;
        const batches = new Map<string, string>();
        const publish = () => {
            for (const node of session.getSnapshot().nodes) {
                const m = node.metadata;
                if (!m || node.type !== "image" && node.type !== "video") continue;
                if (m.status === "loading" || m.images?.some(i => i.status === "loading")) {
                    if (!batches.has(node.id)) batches.set(node.id, crypto.randomUUID());
                    continue;
                }
                const batch = batches.get(node.id);
                if (!batch) continue;
                batches.delete(node.id);
                if (m.status !== "success" && m.status !== "error") continue;
                const images = (m.images ?? []).filter(i => i.status === "success" && i.storageKey).map(i => ({
                    id: i.id, status: i.status, content: "", storageKey: i.storageKey, bytes: i.bytes, mimeType: i.mimeType,
                    naturalWidth: i.naturalWidth, naturalHeight: i.naturalHeight, generationSnapshot: i.generationSnapshot,
                }));
                const result: CaptureResult = {
                    id: batch, projectId: session.projectId, nodeId: node.id, title: node.title || title,
                    status: m.status === "error" ? "error" : m.images?.some(i => i.status === "error") ? "partial" : "success",
                    images, video: node.type === "video" && m.status === "success" ? m.storageKey : undefined, createdAt: Date.now(),
                };
                void session.flush().then(async () => {
                    if (active) await admin("/results", "POST", { captureSessionId: id, devices: authorized, result });
                }).catch(failed);
            }
        };
        publish();
        const stop = session.subscribe(publish);
        return () => { active = false; stop(); };
    }, [ready, id, session, authorized, title]);
    async function refresh() {
        const state = await admin<{ addresses: string[]; capturing: boolean }>("");
        setAddresses(state.addresses);
        setAddress(state.addresses[0] ?? "");
        setEnabled(state.capturing);
        if (state.capturing) setDevices(await admin<CaptureDevice[]>("/devices"));
    }
    useEffect(() => {
        if (!open) return;
        void refresh().catch(failed);
        return () => {
            pairing.current++;
            if (id) void admin("/pairing", "DELETE", { id }).catch(() => {});
        };
    }, [open, id]);
    async function pair() {
        const version = ++pairing.current;
        setQr("");
        const data = await admin<{ qr: string }>("/pairing", "POST", { id });
        if (version === pairing.current) setQr(data.qr);
    }
    useEffect(() => {
        if (!id) return;
        const params = new URLSearchParams({ clientId: workspaceClientId, projectId: session.projectId, captureSessionId: id, title });
        const stream = new EventSource(root + "/listen?" + params);
        function move(e: PointerEvent) {
            const target = e.target instanceof Element ? e.target : null;
            const rect = target?.closest("[data-canvas-viewport]")?.getBoundingClientRect();
            cursor.current = rect && !target?.closest("button,input,[role=dialog],[data-node-panel]") ? { x: e.clientX - rect.left, y: e.clientY - rect.top } : null;
        }
        function clearCursor() { cursor.current = null; }
        window.addEventListener("pointermove", move);
        window.addEventListener("blur", clearCursor);
        document.documentElement.addEventListener("pointerleave", clearCursor);
        async function receive(message: Message) {
            const { key, captureSessionId, keys, text } = message;
            if (id !== captureSessionId) return;
            const receipt = { key, captureSessionId };
            try {
                const { viewport } = session.getSnapshot();
                const point = cursor.current;
                const start = point ? { x: (point.x - viewport.x) / viewport.k, y: (point.y - viewport.y) / viewport.k } : view.getCenter();
                const nodes: ReturnType<typeof createCanvasNode>[] = [];
                let x = start.x;
                for (const storageKey of keys) {
                    const blob = await readImageBlob(storageKey, undefined, { signal: session.signal });
                    const size = await imageBlobDimensions(blob, session.signal);
                    const node = createCanvasNode("image", start, imageMetadata({ storageKey, ...size, bytes: blob.size, mimeType: blob.type }));
                    Object.assign(node, fitNodeSize(size.width, size.height, node.width, node.height));
                    node.position = { x: nodes.length ? x : x - node.width / 2, y: start.y - node.height / 2 };
                    x = node.position.x + node.width + 32;
                    nodes.push(node);
                }
                if (text) {
                    const node = createCanvasNode("text", start, { content: text, status: "success" });
                    if (nodes.length) node.position.x = x;
                    nodes.push(node);
                }
                if (stream.readyState !== EventSource.OPEN || session.signal.aborted) return;
                const nodeIds = nodes.map((node, i) => node.id = "capture-" + key + "-" + i);
                const existing = session.getSnapshot().nodes.filter(n => nodeIds.includes(n.id));
                if (existing.length && existing.length !== nodeIds.length) throw new Error("投送记录不完整");
                if (!existing.length) session.transact(nodes.map(node => ({ type: "add_node", node })), { source: { kind: "ui" } });
                await session.flush();
                await admin("/receipt", "POST", { ...receipt, nodeIds });
                toast.success("已接收手机素材");
            } catch {
                await admin("/receipt", "POST", receipt).catch(() => {});
                toast.error("接收失败，请在手机上重试");
            }
        }
        stream.onmessage = e => {
            const data = JSON.parse(e.data);
            if (data.type === "ready") setReady(true);
            else if (data.type === "paired") {
                setQr("");
                void refresh().catch(failed);
            }
            else if (data.type === "selection") {
                const apply = async () => {
                    if (session.signal.aborted || stream.readyState !== EventSource.OPEN) return toast.error("画布接收已结束");
                    const node = session.getSnapshot().nodes.find(n => n.id === data.nodeId);
                    if (!node?.metadata?.images?.some(i => i.id === data.image.id && i.storageKey === data.image.storageKey)) return toast.error("图片已失效");
                    session.transact([buildImageSlotSelection(node, data.image.id)], { source: { kind: "ui" } });
                    await session.flush();
                };
                const node = session.getSnapshot().nodes.find(n => n.id === data.nodeId);
                const index = node?.metadata?.images?.findIndex(i => i.id === data.image.id) ?? -1;
                if (index >= 0) toast("手机推荐「" + node?.title + "」第 " + (index + 1) + " 张", {
                    action: { label: "设为主图", onClick: () => void apply().catch(failed) },
                });
            }
            else if (data.type === "transfer") void receive(data);
        };
        stream.onerror = () => { stream.close(); setReady(false); setId(""); toast.info("手机接收已停止"); };
        return () => {
            stream.close();
            window.removeEventListener("pointermove", move);
            window.removeEventListener("blur", clearCursor);
            document.documentElement.removeEventListener("pointerleave", clearCursor);
            setReady(false);
        };
    }, [session, view, id, title]);
    async function start() {
        await admin("", "PUT", { address });
        setId(crypto.randomUUID());
        await refresh();
    }
    return <>
        <button className="rounded p-2 hover:bg-black/5 dark:hover:bg-white/10" title="手机采集" aria-label="手机采集" aria-pressed={ready} onClick={() => setOpen(true)}><Smartphone size={18}/></button>
        <CanvasDialog open={open} title="手机采集" onClose={() => { setOpen(false); setQr(""); }}>
            <div className="grid gap-4 p-5 text-sm [&_button]:rounded [&_button]:p-2 [&_button:hover]:bg-accent">
                <p>{ready ? "正在接收 · " + title : "仅接收已配对手机发送的素材，无需开启工作区同步。"}</p>
                <select className="bg-transparent" value={address} onChange={e => setAddress(e.target.value)}>{addresses.map(a => <option key={a}>{a}</option>)}</select>
                {id ? <button onClick={() => { setId(""); setQr(""); void admin("/pairing","DELETE", { id }).catch(failed); }}>暂停接收</button>
                    : <button disabled={!address} onClick={() => void start().catch(failed)}>在此画布接收</button>}
                {ready && <button onClick={() => void pair().catch(failed)}>生成一次性配对码</button>}
                {ready && qr && <img src={qr} className="mx-auto w-52" alt="手机采集配对码"/>}
                {enabled && <>
                    <button onClick={() => void refresh().catch(failed)}>刷新已配对设备</button>
                    {devices.map(d => <div className="flex items-center justify-between" key={d.id}><label><input type="checkbox" checked={authorized.includes(d.id)} onChange={e => setAuthorized(e.target.checked ? [...authorized, d.id] : authorized.filter(v => v !== d.id))}/> 向 {d.name} 发送本画布生成结果及参数</label><button onClick={() => void admin<CaptureDevice[]>("/devices/" + d.id, "DELETE").then(setDevices).catch(failed)}>解除配对</button></div>)}
                    <button onClick={() => { if (window.confirm("清空所有设备的结果索引？画布原件会保留。")) void admin("/results", "DELETE").then(() => toast.success("已清空结果索引")).catch(failed); }}>清空结果索引</button>
                    <button onClick={() => void admin("", "PUT", { address: null }).then(() => { setEnabled(false); setId(""); setQr(""); }).catch(failed)}>关闭采集服务</button>
                </>}
            </div>
        </CanvasDialog>
    </>;
}
