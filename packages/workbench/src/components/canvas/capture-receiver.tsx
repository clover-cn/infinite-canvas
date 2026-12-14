import { BrowserCapture } from "@workbench/services/browser-capture";
import { getLanSyncStatus, subscribeLanSyncStatus } from "@workbench/services/storage/lan-sync";
import { storage } from "@workbench/services/storage/runtime";
import { cloudServerAddress } from "@workbench/services/cloud-runtime";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
    return res.status === 204 ? undefined as T : res.json();
}

type Message = CaptureTransfer & { key: string; type: "transfer" };

export function CaptureReceiver({ session, view, title }: { session: CanvasSession; view: CanvasViewController; title: string }) {
    const account = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus).cloudAccount;
    const web = useMemo(() => storage.kind === "browser" ? new BrowserCapture(account?.id ?? "", session.projectId) : null, [account?.id, session]);
    const [failure, setFailure] = useState("");
    const unavailable = web && (!cloudServerAddress() ? "当前网页未配置云服务，请先配置云服务地址。" :
        !account ? "请先在右上角的账号菜单登录云端，手机端使用同一账号。" :
        !window.isSecureContext ? "请使用 HTTPS 或本机 localhost 打开网页。" : "");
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
    const failed = (error: unknown) => {
        const message = web && error instanceof Error ? error.message : "手机采集连接失败，请检查网络和接收状态";
        setFailure(message);
        toast.error(message);
    };
    const [authorized, setAuthorized] = useState<string[]>([]);
    useEffect(() => {
        setId("");
        setReady(false);
        setDevices([]);
        setAuthorized([]);
        setEnabled(false);
        setQr("");
        setFailure("");
    }, [web]);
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
                    if (!active) return;
                    if (web) await web.publish({ devices: authorized, result });
                    else await admin("/results", "POST", { captureSessionId: id, devices: authorized, result });
                }).catch(failed);
            }
        };
        publish();
        const stop = session.subscribe(publish);
        return () => { active = false; stop(); };
    }, [ready, id, session, authorized, title, web]);
    async function refresh() {
        if (web) {
            if (ready) setDevices(web.devices());
            return;
        }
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
            if (web) web.cancel();
            else if (id) void admin("/pairing", "DELETE", { id }).catch(() => {});
        };
    }, [open, id, web]);
    async function pair() {
        const version = ++pairing.current;
        setQr("");
        const data = web ? { qr: await web.pairing() } : await admin<{ qr: string }>("/pairing", "POST", { id });
        if (version === pairing.current) setQr(data.qr);
    }
    useEffect(() => {
        if (!id || unavailable) return;
        const target = { clientId: workspaceClientId, projectId: session.projectId, captureSessionId: id, title };
        const controller = new AbortController();
        const stream = web ? null : new EventSource(root + "/listen?" + new URLSearchParams(target));
        const inactive = () => controller.signal.aborted || session.signal.aborted || !!stream && stream.readyState !== EventSource.OPEN;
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
            if (inactive() || id !== captureSessionId) throw new Error("接收会话已变更");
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
                if (inactive()) throw new Error("接收已停止");
                const nodeIds = nodes.map((node, i) => node.id = "capture-" + key + "-" + i);
                const existing = session.getSnapshot().nodes.filter(n => nodeIds.includes(n.id));
                if (existing.length && existing.length !== nodeIds.length) throw new Error("投送记录不完整");
                if (!existing.length) session.transact(nodes.map(node => ({ type: "add_node", node })), { source: { kind: "ui" } });
                await session.flush();
                if (!web) await admin("/receipt", "POST", { ...receipt, nodeIds });
                toast.success("已接收手机素材");
                return nodeIds;
            } catch (error) {
                if (web) {
                    if (!inactive()) toast.error("接收失败，请在手机上重试");
                    throw error;
                }
                await admin("/receipt", "POST", receipt).catch(() => {});
                toast.error("接收失败，请在手机上重试");
                return [];
            }
        }
        function handle(data: Message | { type: "ready" | "paired" } | { type: "selection"; nodeId: string; image: CaptureResult["images"][number] }) {
            if (data.type === "ready") setReady(true);
            else if (data.type === "paired") {
                setQr("");
                if (web) { pairing.current++; setDevices(web.devices()); }
                else void refresh().catch(failed);
            }
            else if (data.type === "selection") {
                const apply = async () => {
                    if (inactive()) return toast.error("画布接收已结束");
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
        }
        function stop(reason?: unknown) {
            if (controller.signal.aborted) return;
            controller.abort();
            stream?.close();
            setReady(false);
            setId("");
            setQr("");
            if (web) setEnabled(false);
            if (reason) failed(reason);
            else toast.info("手机接收已停止");
        }
        if (web) {
            void web.listen(target, {
                ready: () => { setReady(true); setEnabled(true); },
                receive,
                paired: () => handle({ type: "paired" }),
                select: (nodeId, image) => handle({ type: "selection", nodeId, image }),
            }, controller.signal).then(() => stop(), stop);
        } else if (stream) {
            stream.onmessage = e => handle(JSON.parse(e.data));
            stream.onerror = () => stop();
        }
        return () => {
            controller.abort();
            stream?.close();
            window.removeEventListener("pointermove", move);
            window.removeEventListener("blur", clearCursor);
            document.documentElement.removeEventListener("pointerleave", clearCursor);
            setReady(false);
        };
    }, [session, view, id, title, web, unavailable]);
    async function start() {
        setFailure("");
        if (web) setDevices(await web.prepare());
        else await admin("", "PUT", { address });
        setId(crypto.randomUUID());
        await refresh();
    }
    return <>
        <button className="rounded p-2 hover:bg-black/5 dark:hover:bg-white/10" title="手机采集" aria-label="手机采集" aria-pressed={ready} onClick={() => setOpen(true)}><Smartphone size={18}/></button>
        <CanvasDialog open={open} width={480} title="手机采集" onClose={() => { setOpen(false); setQr(""); }}>
            <div className="grid gap-4 p-5 text-sm [&_button]:rounded [&_button]:p-2 [&_button:hover]:bg-accent">
                {web && <p className="leading-relaxed">使用手机 App 的「灵感采集」扫码，图片和文字加密传输，无需开启工作区同步。两端请登录同一云账号。</p>}
                {unavailable || failure ? <p role="alert" className="text-destructive">{unavailable || failure}</p> : null}
                <p>{ready ? "正在接收 · " + title : web ? id ? "正在连接云服务…" : account?.username : "仅接收已配对手机发送的素材，无需开启工作区同步。"}</p>
                {!web && <select className="bg-transparent" value={address} onChange={e => setAddress(e.target.value)}>{addresses.map(a => <option key={a}>{a}</option>)}</select>}
                {id ? <button onClick={() => { setId(""); setQr(""); if (web) setEnabled(false); else void admin("/pairing","DELETE", { id }).catch(failed); }}>暂停接收</button>
                    : <button disabled={web ? !!unavailable : !address} onClick={() => void start().catch(failed)}>在此画布接收</button>}
                {ready && <button onClick={() => void pair().catch(failed)}>生成一次性配对码</button>}
                {ready && qr && <img src={qr} className="mx-auto w-52" alt="手机采集配对码"/>}
                {enabled && <>
                    <button onClick={() => void refresh().catch(failed)}>刷新已配对设备</button>
                    {devices.map(d => <div className="flex items-center justify-between" key={d.id}><label><input type="checkbox" checked={authorized.includes(d.id)} onChange={e => setAuthorized(e.target.checked ? [...authorized, d.id] : authorized.filter(v => v !== d.id))}/> 向 {d.name} 发送本画布生成结果及参数</label><button onClick={() => void (web ? web.revoke(d.id) : admin<CaptureDevice[]>("/devices/" + d.id, "DELETE")).then(setDevices).catch(failed)}>解除配对</button></div>)}
                    <button onClick={() => { if (window.confirm("清空所有设备的结果索引？画布原件会保留。")) void (web ? web.publish() : admin("/results", "DELETE")).then(() => toast.success("已清空结果索引")).catch(failed); }}>清空结果索引</button>
                    {!web && <button onClick={() => void admin("", "PUT", { address: null }).then(() => { setEnabled(false); setId(""); setQr(""); }).catch(failed)}>关闭采集服务</button>}
                </>}
            </div>
        </CanvasDialog>
    </>;
}
