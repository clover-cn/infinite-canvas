import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { TabletSmartphone } from "lucide-react";
import { toast } from "sonner";
import type { CreateAgentItem } from "@workbench/services/create/agent-logs";
import type { CreateLog } from "@workbench/services/create/logs";
import type { ReferenceImage } from "@workbench/types/image";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { storage } from "@workbench/services/storage/runtime";
import { imageBlobDimensions, readImageBlob } from "@workbench/services/image-storage";
import { nativeMediaInfo, nativeMediaUrl } from "@workbench/services/storage/mobile-media";
import { createCanvasNode, imageMetadata } from "@workbench/lib/canvas/canvas-node-factory";
import { fitNodeSize } from "@workbench/lib/canvas/canvas-node-size";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { CanvasViewController } from "@workbench/lib/canvas/canvas-view";
import { CanvasDialog } from "../canvas/canvas-dialog";

type Idea = { text: string; keys: string[] };
type Packet = { id: string; messages: Idea[]; draft: string };
const bridge = () => (window as Window & { CanvasCapture?: { postMessage(value: string): void } }).CanvasCapture;

export function SendInspiration({ items, logs, draft, references }: {
    items?: CreateAgentItem[]; logs: CreateLog[]; draft: string; references: ReferenceImage[];
}) {
    const [open, setOpen] = useState(false);
    const [picked, setPicked] = useState<string[]>([]);
    const choices: { id: string; text: string; keys: string[] }[] = [];
    function add(id: string, text: string, images: { storageKey?: string }[]) {
        const keys = images.flatMap(i => i.storageKey ? [i.storageKey] : []);
        if (text || keys.length) choices.push({ id, text, keys });
    }
    for (const item of items ?? []) {
        if (item.role === "user" || item.role === "assistant") add(item.id, item.text, item.role === "user" ? item.references ?? [] : []);
        if (item.role === "tool" && item.outputs?.length && !logs.some(l => l.id === item.logId)) add(item.id, "", item.outputs);
    }
    for (const log of logs) add(log.id, log.prompt, [...log.references, ...(log.kind === "image" ? log.images : [])]);
    if (references.length) add("draft-images", "草稿配图", references);
    function prepare() {
        const packet: Packet = { id: crypto.randomUUID(), draft, messages: choices.filter(c => picked.includes(c.id)).map(({ text, keys }) => ({ text, keys })) };
        bridge()?.postMessage("continue:" + JSON.stringify(packet));
        setOpen(false);
    }
    useEffect(() => () => bridge()?.postMessage("continue:"), []);
    return <>
        <button className="absolute left-3 top-3 z-10 flex items-center gap-1 rounded p-2 text-sm hover:bg-accent" onClick={() => setOpen(true)}>
            <TabletSmartphone size={16}/>流转到平板
        </button>
        <CanvasDialog open={open} onClose={() => setOpen(false)} title="选择流转内容" width={480}>
            <div className="grid gap-3 p-3">
                {choices.map(c => <label key={c.id} className="line-clamp-3">
                    <input type="checkbox" checked={picked.includes(c.id)} onChange={e => setPicked(e.target.checked ? [...picked, c.id] : picked.filter(id => id !== c.id))}/>
                    {c.text} {c.keys.length ? " · 配图 " + c.keys.length : ""}
                </label>)}
                {draft && <p className="whitespace-pre-wrap">未发送草稿 · {draft}</p>}
                <button disabled={!draft && !picked.length} onClick={prepare}>准备接续</button>
            </div>
        </CanvasDialog>
    </>;
}

let destination: { id: string; packet: Packet } | undefined;
const pendingKey = "harmonyContinuation";

export function ReceiveInspiration() {
    const [packet, setPacket] = useState<Packet>();
    const [project, setProject] = useState("");
    const [available, setAvailable] = useState<string[]>([]);
    const [check, setCheck] = useState(0);
    const projects = useCanvasStore(s => s.projects);
    const hydrated = useCanvasStore(s => s.hydrated);
    const navigate = useNavigate();
    useEffect(() => {
        let live = true;
        void storage.state.getItem<Packet>(pendingKey).then(value => { if (live && value) setPacket(value); });
        const receive = (e: Event) => {
            const value: Packet = JSON.parse((e as CustomEvent<string>).detail);
            if (!Array.isArray(value.messages) || typeof value.draft !== "string") return;
            setPacket(value);
            void storage.state.setItem(pendingKey, value);
        };
        window.addEventListener("canvas-inspiration", receive);
        return () => { live = false; window.removeEventListener("canvas-inspiration", receive); };
    }, []);
    useEffect(() => {
        if (!packet) return;
        let live = true;
        setAvailable([]);
        const keys = [...new Set(packet.messages.flatMap(m => m.keys))];
        void Promise.all(keys.map(async k => await nativeMediaInfo("images", k).catch(() => null) ? k : "")).then(keys => {
            if (live) setAvailable(keys.filter(Boolean));
        });
        return () => { live = false; };
    }, [packet, check]);
    if (!packet) return null;
    const keys = [...new Set(packet.messages.flatMap(m => m.keys))];
    const missing = keys.filter(k => !available.includes(k));
    function enter(value: Packet) {
        if (project && !projects.some(p => p.id === project)) return toast.error("目标画布已不存在");
        const id = project || useCanvasStore.getState().createProject("接力灵感");
        destination = { id, packet: { ...value, messages: value.messages.map(m => ({ ...m, keys: m.keys.filter(k => available.includes(k)) })) } };
        setPacket(undefined);
        navigate("/canvas/" + id);
        window.dispatchEvent(new Event("place-inspiration"));
    }
    return <CanvasDialog open title="手机灵感接力" width={560} onClose={() => { setPacket(undefined); void storage.state.removeItem(pendingKey); }}>
        <div className="grid gap-3 p-4">
            {packet.messages.map((m, i) => <p className="whitespace-pre-wrap" key={i}>{m.text}</p>)}
            {packet.draft && <p>草稿 · {packet.draft}</p>}
            <div className="flex flex-wrap gap-2">{available.map(k => <img key={k} className="size-24 object-contain" src={nativeMediaUrl("images", k)} alt="配图"/>)}</div>
            {!!missing.length && <p>有 {missing.length} 张图片尚未同步，请开启局域网或云同步以获取原图。
                <button className="underline" onClick={() => setCheck(n => n + 1)}>重新检查</button></p>}
            <select className="bg-transparent" value={project} onChange={e => setProject(e.target.value)}>
                <option value="">新建画布</option>{projects.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
            </select>
            <button disabled={!hydrated || !packet.draft && !available.length && !packet.messages.some(m => m.text)} onClick={() => enter(packet)}>
                {missing.length ? "仅放入当前可用内容" : "放入画布"}
            </button>
        </div>
    </CanvasDialog>;
}

export function useInspirationPlacement(session: CanvasSession, active: CanvasViewController | null) {
    useEffect(() => {
        if (!active) return;
        const view = active;
        async function place() {
            if (!destination || destination.id !== session.projectId) return;
            const { packet } = destination;
            destination = undefined;
            const start = view.getCenter();
            const nodes = [];
            let y = start.y;
            const keys = new Set<string>();
            for (const message of [...packet.messages, { text: packet.draft, keys: [] }]) {
                if (message.text) {
                    const node = createCanvasNode("text", { x: start.x, y }, { content: message.text, status: "success" });
                    node.id = "flow-" + packet.id + "-" + nodes.length;
                    node.position.y = y;
                    nodes.push(node);
                    y += node.height + 32;
                }
                for (const key of message.keys) {
                    if (keys.has(key)) continue;
                    keys.add(key);
                    const blob = await readImageBlob(key, undefined, { signal: session.signal });
                    const size = await imageBlobDimensions(blob, session.signal);
                    const node = createCanvasNode("image", start, imageMetadata({ ...size, storageKey: key, bytes: blob.size, mimeType: blob.type }));
                    node.id = "flow-" + packet.id + "-" + nodes.length;
                    Object.assign(node, fitNodeSize(size.width, size.height, node.width, node.height));
                    node.position = { x: start.x - node.width / 2, y };
                    nodes.push(node);
                    y += node.height + 32;
                }
            }
            if (session.signal.aborted) return;
            const ops = nodes.filter(n => !session.getSnapshot().nodes.some(v => v.id === n.id)).map(node => ({ type: "add_node" as const, node }));
            if (ops.length) session.transact(ops, { source: { kind: "ui" } });
            await session.flush();
            if ((await storage.state.getItem<Packet>(pendingKey))?.id === packet.id) await storage.state.removeItem(pendingKey);
            toast.success("灵感已放入画布");
        }
        const run = () => void place().catch(() => toast.error("接力未完成，重新打开应用可恢复预览"));
        run();
        window.addEventListener("place-inspiration", run);
        return () => window.removeEventListener("place-inspiration", run);
    }, [session, active]);
}
