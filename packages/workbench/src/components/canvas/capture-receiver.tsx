import { BrowserCapture } from "@workbench/services/browser-capture";
import { captureAddress, getLanSyncStatus, subscribeLanSyncStatus } from "@workbench/services/storage/lan-sync";
import { storage } from "@workbench/services/storage/runtime";
import { isNativeWorkbench } from "@workbench/services/workbench-device";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AlertCircle, Cloud, MonitorDown, ScanLine, Loader2, Pause, Play, Power, QrCode, RefreshCw, Smartphone, Trash2, Unlink, Wifi } from "lucide-react";
import { toast } from "sonner";
import {
    AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
    AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@infinite-canvas/plugin-sdk/ui/alert-dialog";
import { Badge } from "@infinite-canvas/plugin-sdk/ui/badge";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { nodeOpenPanel } from "@infinite-canvas/plugin-sdk/builtin";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { executeCommand } from "@workbench/lib/plugins/commands";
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
    const desktop = storage.kind === "server";
    const tablet = isNativeWorkbench();
    const cloudAddress = captureAddress();
    const receiver = useMemo(() => new BrowserCapture(account?.id ?? "", session.projectId), [account?.id, session, cloudAddress]);
    const [failure, setFailure] = useState("");
    const [offline, setOffline] = useState(false);
    const cloudIssue = offline ? "仅局域网" : !cloudAddress ? "未配置云服务" : !account ? "登录同一云账号后可用" : !window.isSecureContext ? "请使用 HTTPS 或 localhost" : "";
    const unavailable = !desktop && !(tablet && typeof RTCPeerConnection !== "undefined") ? cloudIssue : "";
    const [cloud, setCloud] = useState<"idle" | "connecting" | "ready" | "failed">("idle");
    const [lanReady, setLanReady] = useState(false);
    const [lanEnabled, setLanEnabled] = useState(false);
    const [cloudDevices, setCloudDevices] = useState<CaptureDevice[]>([]);
    const [open, setOpen] = useState(false);
    const [address, setAddress] = useState("");
    const [addresses, setAddresses] = useState<string[]>([]);
    const [lanDevices, setDevices] = useState<CaptureDevice[]>([]);
    const [qr, setQr] = useState("");
    const pairing = useRef(0);
    const [enabled, setEnabled] = useState(false);
    const [id, setId] = useState("");
    const ready = Boolean(id && (lanReady || cloud === "ready" || tablet && typeof RTCPeerConnection !== "undefined"));
    const localId = (id: string) => id.replaceAll("-", "");
    const devices = [
        ...lanDevices.filter(d => !cloudDevices.some(c => localId(c.id) === d.id)).map(d => ({ ...d, name: d.name + " · 局域网" })),
        ...cloudDevices.map(d => desktop ? { ...d, name: d.name + (lanDevices.some(l => l.id === localId(d.id)) ? " · 局域网和云端" : " · 云端") } : d),
    ];
    const scanner = (window as Window & { CanvasLanScan?: { scan?: () => void; postMessage?: (cmd: string) => void; onmessage?: (e: MessageEvent<string>) => void } }).CanvasLanScan;
    useEffect(() => {
        if (!tablet || !open || !qr || !scanner) return;
        const accept = (raw: string) => void receiver.acceptAnswer(raw).then(() => setQr("")).catch(() => toast.error("请扫描手机上的直连回执码"));
        const scan = (event: Event) => accept((event as CustomEvent<string>).detail);
        if (scanner.postMessage) scanner.onmessage = event => accept(event.data);
        window.addEventListener("canvas-lan-scan", scan);
        return () => {
            if (scanner.postMessage) scanner.onmessage = undefined;
            window.removeEventListener("canvas-lan-scan", scan);
        };
    }, [tablet, open, qr, scanner, receiver]);
    const [starting, setStarting] = useState(false);
    const [pairingBusy, setPairingBusy] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [revokingId, setRevokingId] = useState<string | null>(null);
    const [confirmClearOpen, setConfirmClearOpen] = useState(false);
    const [confirmRevokeDevice, setConfirmRevokeDevice] = useState<CaptureDevice | null>(null);
    const autoPairPending = useRef(false);
    const cursor = useRef<{ x: number; y: number } | null>(null);
    const failed = (error: unknown) => {
        const message = error instanceof Error ? error.message : "手机采集连接失败，请检查网络和接收状态";
        setFailure(message);
        toast.error(message);
    };
    const [authorized, setAuthorized] = useState<string[]>([]);
    useEffect(() => {
        setId("");
        setLanReady(false);
        setCloud("idle");
        setCloudDevices([]);
        setDevices([]);
        setAuthorized([]);
        setLanEnabled(false);
        setEnabled(false);
        setQr("");
        setFailure("");
        autoPairPending.current = false;
    }, [receiver]);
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
                    const local = lanDevices.filter(d => authorized.includes(d.id)).map(d => d.id);
                    const remote = cloudDevices.filter(d => authorized.includes(localId(d.id))).map(d => d.id);
                    await Promise.all([
                        local.length && lanReady && admin("/results", "POST", { captureSessionId: id, devices: local, result }),
                        remote.length && receiver.publish({ devices: remote, result }),
                    ]);
                }).catch(failed);
            }
        };
        publish();
        const stop = session.subscribe(publish);
        return () => { active = false; stop(); };
    }, [ready, id, session, authorized, title, receiver, lanReady, lanDevices, cloudDevices]);
    async function refresh() {
        setRefreshing(true);
        try {
            setCloudDevices(receiver.devices());
            if (!desktop) return receiver.devices();
            const state = await admin<{ addresses: string[]; capturing: boolean }>("");
            setAddresses(state.addresses);
            setAddress(prev => prev && state.addresses.includes(prev) ? prev : (state.addresses[0] ?? ""));
            setEnabled(state.capturing || !!id);
            if (state.capturing) {
                const list = await admin<CaptureDevice[]>("/devices");
                setDevices(list);
                return list;
            }
            setDevices([]);
            return [];
        } finally {
            setRefreshing(false);
        }
    }
    useEffect(() => {
        if (!open) return;
        void refresh().catch(failed);
        return () => {
            pairing.current++;
            setPairingBusy(false);
            receiver.cancel();
            if (desktop && id) void admin("/pairing", "DELETE", { id }).catch(() => {});
        };
    }, [open, id, receiver]);
    async function pair() {
        autoPairPending.current = false;
        const version = ++pairing.current;
        setPairingBusy(true);
        setFailure("");
        try {
            const lan = lanReady ? await admin<{ qr: string; captureId: string; address: string; code: string; fingerprint: string }>("/pairing", "POST", { id }) : undefined;
            if (version !== pairing.current) return;
            const image = lan && cloud !== "ready" ? lan.qr : await receiver.pairing(tablet, lan && { address: lan.address, code: lan.code, fingerprint: lan.fingerprint }, lan?.captureId);
            if (version === pairing.current) setQr(image);
        } catch (error) {
            if (version === pairing.current) throw error;
        } finally {
            if (version === pairing.current) setPairingBusy(false);
        }
    }
    useEffect(() => {
        if (!id || unavailable) return;
        const target = { clientId: workspaceClientId, projectId: session.projectId, captureSessionId: id, title };
        const controller = new AbortController();
        const stream = !lanEnabled ? null : new EventSource(root + "/listen?" + new URLSearchParams(target));
        const inactive = () => controller.signal.aborted || session.signal.aborted;
        function move(e: PointerEvent) {
            const target = e.target instanceof Element ? e.target : null;
            const rect = target?.closest("[data-canvas-viewport]")?.getBoundingClientRect();
            cursor.current = rect && !target?.closest("button,input,[role=dialog],[data-node-panel]") ? { x: e.clientX - rect.left, y: e.clientY - rect.top } : null;
        }
        function clearCursor() { cursor.current = null; }
        window.addEventListener("pointermove", move);
        window.addEventListener("blur", clearCursor);
        document.documentElement.addEventListener("pointerleave", clearCursor);
        async function receive(message: Message, local = false) {
            const { key: receiptKey, transferId: key, captureSessionId, keys, text } = message;
            if (inactive() || id !== captureSessionId) throw new Error("接收会话已变更");
            const receipt = { key: receiptKey, captureSessionId };
            try {
                const { viewport } = session.getSnapshot();
                const point = cursor.current;
                const start = point ? { x: (point.x - viewport.x) / viewport.k, y: (point.y - viewport.y) / viewport.k } : view.getCenter();
                const promptText = text?.trim() ?? "";
                const attachTarget = keys.length > 0 && Boolean(promptText);
                const sourceNodes: ReturnType<typeof createCanvasNode>[] = [];
                for (const storageKey of keys) {
                    const blob = await readImageBlob(storageKey, undefined, { signal: session.signal });
                    const size = await imageBlobDimensions(blob, session.signal);
                    const node = createCanvasNode("image", start, imageMetadata({ storageKey, ...size, bytes: blob.size, mimeType: blob.type }));
                    Object.assign(node, fitNodeSize(size.width, size.height, node.width, node.height));
                    sourceNodes.push(node);
                }

                const nodes: ReturnType<typeof createCanvasNode>[] = [];
                let targetNode: ReturnType<typeof createCanvasNode> | null = null;
                if (attachTarget) {
                    // 图片+文字：左侧保留原图素材，右侧自动建空图片节点、连线作为参考并填充输入框。
                    targetNode = createCanvasNode("image", start, { composerContent: promptText });
                    const gapX = 120;
                    const gapY = 24;
                    const leftWidth = Math.max(...sourceNodes.map(n => n.width));
                    const leftHeight = sourceNodes.reduce((sum, n) => sum + n.height, 0) + gapY * (sourceNodes.length - 1);
                    const totalWidth = leftWidth + gapX + targetNode.width;
                    const leftX = start.x - totalWidth / 2;
                    let currentY = start.y - leftHeight / 2;
                    for (const src of sourceNodes) {
                        src.position = { x: leftX + (leftWidth - src.width) / 2, y: currentY };
                        currentY += src.height + gapY;
                        nodes.push(src);
                    }
                    targetNode.position = { x: leftX + leftWidth + gapX, y: start.y - targetNode.height / 2 };
                    nodes.push(targetNode);
                } else if (sourceNodes.length) {
                    let x = start.x;
                    for (const src of sourceNodes) {
                        src.position = { x: nodes.length ? x : x - src.width / 2, y: start.y - src.height / 2 };
                        x = src.position.x + src.width + 32;
                        nodes.push(src);
                    }
                } else if (promptText) {
                    targetNode = createCanvasNode("text", start, { composerContent: promptText });
                    nodes.push(targetNode);
                }

                if (inactive()) throw new Error("接收已停止");
                const nodeIds = nodes.map((node, i) => node.id = "capture-" + key + "-" + i);
                const connections = attachTarget && targetNode
                    ? sourceNodes.map((src, i) => ({ id: "capture-edge-" + key + "-" + i, fromNodeId: src.id, toNodeId: targetNode!.id }))
                    : [];
                const existing = session.getSnapshot().nodes.filter(n => nodeIds.includes(n.id));
                if (existing.length && existing.length !== nodeIds.length) throw new Error("投送记录不完整");
                const selectedIds = targetNode ? [targetNode.id] : nodeIds;
                if (!existing.length) {
                    const ops: CanvasDocumentOp[] = [
                        ...nodes.map(node => ({ type: "add_node" as const, node })),
                        ...connections.map(connection => ({ type: "connect_nodes" as const, connection })),
                    ];
                    session.transact(ops, {
                        source: { kind: "ui" },
                        selection: { nodeIds: selectedIds, connectionId: null },
                    });
                }
                await session.flush();
                if (!existing.length && targetNode) {
                    void executeCommand(nodeOpenPanel, { nodeId: targetNode.id }, { scope: view.scope, signal: session.signal, session }).catch(() => {});
                }
                if (local) await admin("/receipt", "POST", { ...receipt, nodeIds });
                toast.success("已接收手机素材");
                return nodeIds;
            } catch (error) {
                if (!local) {
                    if (!inactive()) toast.error("接收失败，请在手机上重试");
                    throw error;
                }
                await admin("/receipt", "POST", receipt).catch(() => {});
                toast.error("接收失败，请在手机上重试");
                return [];
            }
        }
        function handle(data: Message | { type: "ready" | "paired" } | { type: "selection"; nodeId: string; image: CaptureResult["images"][number] }) {
            if (data.type === "ready") { setLanReady(true); setFailure(prev => prev.startsWith("局域网接收已断开") ? "" : prev); }
            else if (data.type === "paired") {
                setQr("");
                toast.success("新手机已配对连接");
                pairing.current++;
                setPairingBusy(false);
                void refresh().catch(failed);
            }
            else if (data.type === "selection") {
                const apply = async () => {
                    if (inactive()) return toast.error("画布接收已结束");
                    const node = session.getSnapshot().nodes.find(n => n.id === data.nodeId);
                    if (!node?.metadata?.images?.some(i => i.id === data.image.id && i.storageKey === data.image.storageKey)) return toast.error("图片已失效");
                    session.transact([buildImageSlotSelection(node, data.image.id)], { source: { kind: "ui" } });
                    await session.flush();
                    toast.success("已设为主图");
                };
                const node = session.getSnapshot().nodes.find(n => n.id === data.nodeId);
                const index = node?.metadata?.images?.findIndex(i => i.id === data.image.id) ?? -1;
                if (index >= 0) toast("手机推荐「" + node?.title + "」第 " + (index + 1) + " 张", {
                    action: { label: "设为主图", onClick: () => void apply().catch(failed) },
                });
            }
            else if (data.type === "transfer") void receive(data, true).catch(failed);
        }
        const hooks = {
            ready: () => { if (!inactive()) setCloud("ready"); },
            receive,
            paired: () => handle({ type: "paired" }),
            changed: () => setCloudDevices(receiver.devices()),
            select: (nodeId: string, image: CaptureResult["images"][number]) => handle({ type: "selection", nodeId, image }),
        };
        receiver.bind(target, hooks, controller.signal);
        if (!cloudIssue) {
            setCloud("connecting");
            const disconnected = (reason?: unknown) => {
                if (inactive()) return;
                setCloud("failed");
                if (!tablet && !stream) { setQr(""); setEnabled(false); setId(""); }
                setFailure(reason instanceof Error ? reason.message : "云端接收已断开，请重新开启接收。");
            };
            void receiver.listen(target, hooks, controller.signal).then(() => disconnected(), disconnected);
        }
        if (stream) {
            stream.onmessage = e => handle(JSON.parse(e.data));
            stream.onerror = () => {
                setLanReady(false);
                setFailure("局域网接收已断开，正在重新连接。");
            };
        }
        return () => {
            controller.abort();
            stream?.close();
            window.removeEventListener("pointermove", move);
            window.removeEventListener("blur", clearCursor);
            document.documentElement.removeEventListener("pointerleave", clearCursor);
            setLanReady(false);
            setCloud("idle");
        };
    }, [session, view, id, title, receiver, cloudIssue, lanEnabled]);
    // 首次开启接收且尚无已配对设备时自动展开配对码，减少一次多余点击。
    useEffect(() => {
        if (!open || !ready || !autoPairPending.current || (desktop && lanEnabled && !lanReady)) return;
        if (cloud === "connecting") return;
        autoPairPending.current = false;
        if (devices.length === 0 && !qr) void pair().catch(failed);
    }, [open, ready, devices.length, qr, cloud, lanEnabled, lanReady]);
    async function start() {
        setFailure("");
        setStarting(true);
        try {
            const peers = await receiver.prepare(desktop || tablet);
            setCloudDevices(peers);
            let local: CaptureDevice[] = [];
            let listening = false;
            if (desktop && address) {
                try {
                    await admin("", "PUT", { address });
                    local = await refresh();
                    listening = true;
                } catch (error) {
                    if (cloudIssue) throw error;
                    setFailure("局域网未能启动，将使用云端接收。");
                }
            }
            setCloud(cloudIssue ? "idle" : "connecting");
            setLanEnabled(listening);
            setEnabled(true);
            autoPairPending.current = !local.length && !peers.length;
            setId(crypto.randomUUID());
        } finally {
            setStarting(false);
        }
    }
    function pauseReceiving() {
        const currentId = id;
        setId("");
        setQr("");
        autoPairPending.current = false;
        if (!lanEnabled) setEnabled(false);
        else if (currentId) void admin("/pairing", "DELETE", { id: currentId }).catch(failed);
    }
    async function handleAddressChange(nextAddress: string) {
        setAddress(nextAddress);
        if (!id) return;
        // 接收中切换网卡时重新绑定监听地址，确保手机访问的是新地址。
        setFailure("");
        setQr("");
        setStarting(true);
        try {
            await admin("", "PUT", { address: nextAddress });
            setLanEnabled(true);
            setId(crypto.randomUUID());
            await refresh();
            toast.success("已切换局域网地址");
        } catch (error) {
            failed(error);
        } finally {
            setStarting(false);
        }
    }
    async function revokeDevice(device: CaptureDevice) {
        setRevokingId(device.id);
        try {
            const key = localId(device.id);
            setAuthorized(prev => prev.filter(v => v !== key));
            await Promise.all([
                device.id.includes("-") && receiver.revoke(device.id).then(setCloudDevices),
                lanDevices.some(d => d.id === key) && admin<CaptureDevice[]>("/devices/" + key, "DELETE").then(setDevices),
            ]);
            toast.success(`已解除与「${device.name}」的配对`);
        } catch (error) {
            failed(error);
        } finally {
            setRevokingId(null);
            setConfirmRevokeDevice(null);
        }
    }
    async function clearResults() {
        try {
            await receiver.publish();
            if (desktop && lanEnabled) await admin("/results", "DELETE");
            toast.success("已清空结果索引");
        } catch (error) {
            failed(error);
        } finally {
            setConfirmClearOpen(false);
        }
    }
    async function shutdownService() {
        try {
            await admin("", "PUT", { address: null });
            setEnabled(false);
            setId("");
            setQr("");
            setDevices([]);
            setAuthorized([]);
            toast.info("已关闭采集服务");
        } catch (error) {
            failed(error);
        }
    }

    const connecting = Boolean(id && !ready);
    const statusLabel = ready ? "正在接收" : connecting ? "正在连接" : enabled ? "已暂停接收" : "未开启";

    return <>
        <button
            type="button"
            className="relative inline-flex size-9 items-center justify-center rounded-lg transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            title={ready ? `手机采集 · 正在接收（${title}）` : "手机采集"}
            aria-label={ready ? `手机采集 · 正在接收（${title}）` : "手机采集"}
            aria-pressed={ready}
            onClick={() => setOpen(true)}
        >
            {tablet ? <MonitorDown className="size-[18px]" /> : <Smartphone className="size-[18px]" />}
            {ready ? (
                <span
                    className="pointer-events-none absolute right-1.5 top-1.5 size-1.5 rounded-full bg-emerald-500 motion-safe:animate-pulse"
                    aria-hidden
                />
            ) : null}
        </button>

        <CanvasDialog
            open={open}
            width={500}
            title="手机采集"
            description={tablet ? "同一局域网可双向扫码离线直连。跨网络投送需登录同一云账号，无需开启同步。" : !desktop
                ? "使用手机 App「灵感采集」扫码加密传输素材，无需开启工作区同步。"
                : "仅接收已配对手机发送的图片和文字，无需开启工作区同步。"}
            onClose={() => { setOpen(false); setQr(""); }}
        >
            <div className="mt-4 space-y-4 text-sm">
                {/* 错误与不可用提示 */}
                {(unavailable || failure) && (
                    <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2.5 text-xs leading-relaxed text-destructive">
                        <AlertCircle className="mt-0.5 size-4 shrink-0" />
                        <span>{unavailable || failure}</span>
                    </div>
                )}

                {/* 主状态卡片 + 核心启停操作 */}
                <div className="rounded-xl border border-border/80 bg-muted/35 p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-2">
                                <span className={cn(
                                    "inline-block size-1.5 shrink-0 rounded-full",
                                    ready ? "bg-emerald-500 motion-safe:animate-pulse" : connecting ? "bg-amber-500 motion-safe:animate-pulse" : "bg-muted-foreground/40",
                                )} />
                                <span className="font-medium text-foreground">{statusLabel}</span>
                                <Badge variant={ready ? "default" : "secondary"} className="max-w-[180px] truncate font-normal">
                                    {title}
                                </Badge>
                            </div>
                            <p className="truncate text-xs text-muted-foreground">
                                {ready
                                    ? "手机发送的图片与文字将直接落入当前画布"
                                    : connecting
                                        ? "正在连接接收通道…"
                                        : tablet ? "同一局域网可离线扫码直连" : !desktop
                                            ? (account?.username ? `云账号：${account.username}（两端需登录同一账号）` : "请先登录云账号后开启接收")
                                            : "开启后，已配对手机可直接向此画布投送素材"}
                            </p>
                        </div>

                        {id ? (
                            <Button type="button" variant="outline" size="sm" onClick={pauseReceiving}>
                                <Pause className="size-3.5" />
                                暂停接收
                            </Button>
                        ) : (
                            <Button
                                type="button"
                                size="sm"
                                disabled={starting || !!unavailable || (desktop && !address && !!cloudIssue)}
                                onClick={() => void start().catch(failed)}
                            >
                                {starting ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                                {starting ? "正在开启…" : "在此画布接收"}
                            </Button>
                        )}
                    </div>

                    <div className="mt-3 flex items-center justify-between border-t border-border/70 pt-3 text-xs text-muted-foreground">
                        <span className="flex items-center gap-1.5"><Cloud className="size-3.5" />云端投送</span>
                        <span>{cloudIssue || (cloud === "ready" ? "已连接 · " + account?.username : cloud === "connecting" ? "连接中" : cloud === "failed" ? "连接失败" : "待开启")}</span>
                    </div>
                    {(desktop || tablet && typeof RTCPeerConnection !== "undefined") && account && cloudAddress && <label className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
                        仅使用局域网
                        <Switch checked={offline} disabled={!!id || starting} onCheckedChange={setOffline} />
                    </label>}
                    {tablet && <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
                        <span className="flex items-center gap-1.5"><Wifi className="size-3.5" />局域网直连</span>
                        <span>{typeof RTCPeerConnection === "undefined" ? "当前系统不支持" : id ? "可离线配对" : "待开启"}</span>
                    </div>}
                    {/* 局域网网卡地址选择 */}
                    {desktop && (
                        <div className="mt-3 flex items-center justify-between gap-3 border-t border-border/60 pt-3">
                            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                <Wifi className="size-3.5 shrink-0" />
                                <span>局域网{lanReady ? " · 已连接" : "地址"}</span>
                            </div>
                            {addresses.length > 0 ? (
                                <Select value={address} onValueChange={(val) => void handleAddressChange(val)} disabled={starting}>
                                    <SelectTrigger size="sm" className="w-[180px] font-mono text-xs">
                                        <SelectValue placeholder="选择本机 IP" />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {addresses.map(a => (
                                            <SelectItem key={a} value={a} className="font-mono text-xs">{a}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            ) : (
                                <span className="text-xs text-muted-foreground">未检测到局域网 IP</span>
                            )}
                        </div>
                    )}
                </div>

                {/* 配对二维码区域 */}
                {ready && (
                    <div className="rounded-xl border border-border/80 bg-card/40 p-3.5">
                        <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                                <QrCode className="size-4 text-muted-foreground" />
                                <span className="font-medium">扫码配对新手机</span>
                            </div>
                            <div className="flex items-center gap-1.5">
                                {qr && (
                                    <Button type="button" variant="ghost" size="xs" onClick={() => {
                                        receiver.cancel();
                                        if (lanReady) void admin("/pairing", "DELETE", { id }).catch(failed);
                                        setQr("");
                                    }}>
                                        收起
                                    </Button>
                                )}
                                <Button type="button" variant="outline" size="xs" disabled={pairingBusy} onClick={() => void pair().catch(failed)}>
                                    {pairingBusy ? <Loader2 className="size-3 animate-spin" /> : <QrCode className="size-3" />}
                                    {qr ? "刷新配对码" : "生成配对码"}
                                </Button>
                            </div>
                        </div>

                        {qr ? (
                            <div className="mt-3 flex flex-col items-center gap-2.5 border-t border-border/60 pt-3.5">
                                {/* 固定白底安全区，保证深色主题下二维码也能高对比度识别 */}
                                <div className="rounded-xl border border-black/10 bg-white p-3 shadow-xs">
                                    <img src={qr} className={cn("max-w-full select-none", tablet ? "w-72" : "w-52")} alt="手机采集配对码" />
                                </div>
                                <p className="text-center text-xs text-muted-foreground">
                                    打开手机端「灵感采集 → 扫码配对」，此码仅单次有效
                                    {tablet && scanner && <Button type="button" variant="outline" size="sm" className="mt-2 flex" onClick={() => scanner.scan ? scanner.scan() : scanner.postMessage?.("scan")}>
                                        <ScanLine className="size-4" />离线配对 · 扫描手机回执码
                                    </Button>}
                                </p>
                            </div>
                        ) : (
                            <p className="mt-1.5 text-xs text-muted-foreground">
                                配对码仅用于建立独立素材投送通道，不共享你的模型密钥与工作区数据。
                            </p>
                        )}
                    </div>
                )}

                {/* 已配对设备列表 */}
                {enabled && (
                    <div className="space-y-2.5">
                        <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                                <span className="text-xs font-medium text-muted-foreground">已配对设备</span>
                                <Badge variant="secondary" className="h-4 px-1.5 text-[11px]">{devices.length}</Badge>
                            </div>
                            <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                disabled={refreshing}
                                onClick={() => void refresh().catch(failed)}
                            >
                                <RefreshCw className={cn("size-3", refreshing && "animate-spin")} />
                                刷新
                            </Button>
                        </div>

                        {devices.length === 0 ? (
                            <div className="rounded-xl border border-dashed border-border/80 px-4 py-6 text-center text-xs text-muted-foreground">
                                暂无已配对手机{ready ? "，点击上方「生成配对码」即可添加" : "，开启接收后可扫码配对"}
                            </div>
                        ) : (
                            <div className="space-y-2">
                                {devices.map(d => {
                                    const key = localId(d.id);
                                    const pushed = authorized.includes(key);
                                    return (
                                        <div key={d.id} className="rounded-xl border border-border/80 bg-muted/25 p-3 transition-colors">
                                            <div className="flex items-center justify-between gap-2">
                                                <div className="flex min-w-0 items-center gap-2">
                                                    <div className="grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                                                        <Smartphone className="size-3.5" />
                                                    </div>
                                                    <span className="truncate font-medium text-foreground">{d.name}</span>
                                                </div>
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="xs"
                                                    className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                                                    disabled={revokingId === d.id}
                                                    onClick={() => setConfirmRevokeDevice(d)}
                                                >
                                                    <Unlink className="size-3" />
                                                    解除配对
                                                </Button>
                                            </div>
                                            <label className="mt-2.5 flex cursor-pointer items-center justify-between gap-3 border-t border-border/50 pt-2.5 text-xs text-muted-foreground">
                                                <span>同步推送本画布生成结果与参数（用于手机预览挑图）</span>
                                                <Switch
                                                    size="sm"
                                                    checked={pushed}
                                                    onCheckedChange={checked => setAuthorized(prev => checked ? (prev.includes(key) ? prev : [...prev, key]) : prev.filter(v => v !== key))}
                                                />
                                            </label>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                )}

                {/* 底部管理操作栏 */}
                {enabled && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="text-muted-foreground hover:text-foreground"
                            onClick={() => setConfirmClearOpen(true)}
                        >
                            <Trash2 className="size-3.5" />
                            清空结果索引
                        </Button>
                        {desktop && (
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
                                onClick={() => void shutdownService()}
                            >
                                <Power className="size-3.5" />
                                关闭采集服务
                            </Button>
                        )}
                    </div>
                )}
            </div>
        </CanvasDialog>

        {/* 清空结果索引确认弹窗 */}
        <AlertDialog open={confirmClearOpen} onOpenChange={setConfirmClearOpen}>
            <AlertDialogContent size="sm">
                <AlertDialogHeader>
                    <AlertDialogTitle>清空结果索引？</AlertDialogTitle>
                    <AlertDialogDescription>
                        将清除所有已配对手机上可见的生成结果记录，画布中的原始图片与视频会完整保留。
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" onClick={() => void clearResults()}>
                        确认清空
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>

        {/* 解除配对确认弹窗 */}
        <AlertDialog open={Boolean(confirmRevokeDevice)} onOpenChange={(next) => { if (!next) setConfirmRevokeDevice(null); }}>
            <AlertDialogContent size="sm">
                <AlertDialogHeader>
                    <AlertDialogTitle>解除设备配对？</AlertDialogTitle>
                    <AlertDialogDescription>
                        解除后「{confirmRevokeDevice?.name}」将立即断开连接，无法再向此电脑投送素材或查看生成结果。
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction
                        variant="destructive"
                        onClick={() => { if (confirmRevokeDevice) void revokeDevice(confirmRevokeDevice); }}
                    >
                        确认解除
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    </>;
}
