import { BrowserCapture, type CaptureTraffic } from "@workbench/services/browser-capture";
import { TransferPath } from "../transfer-path";
import { CloudSyncError } from "@workbench/services/cloud-collaboration";
import { captureAddress, getLanSyncStatus, subscribeLanSyncStatus, waitForReconnect } from "@workbench/services/storage/lan-sync";
import { storage } from "@workbench/services/storage/runtime";
import { isNativeWorkbench } from "@workbench/services/workbench-device";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AlertCircle, Check, Cloud, MonitorDown, ScanLine, Loader2, Pause, Play, Power, QrCode, RefreshCw, Smartphone, Trash2, Unlink, Wifi } from "lucide-react";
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
type DeliveryMode = "cloud" | "lan";

export function CaptureReceiver({ session, view, title }: { session: CanvasSession; view: CanvasViewController; title: string }) {
    const account = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus).cloudAccount;
    const desktop = storage.kind === "server";
    const tablet = isNativeWorkbench();
    const platform = tablet ? "平板" : desktop ? "桌面" : "网页";
    const canSwitchMode = desktop || tablet;
    const directSupported = typeof RTCPeerConnection !== "undefined";
    const cloudAddress = captureAddress();
    const receiver = useMemo(() => new BrowserCapture(account?.id ?? "", session.projectId), [account?.id, session, cloudAddress]);
    const [failure, setFailure] = useState("");
    const [selectedMode, setSelectedMode] = useState<DeliveryMode | null>(null);
    const cloudUnavailable = !cloudAddress ? "未配置云服务" : !account ? "登录同一云账号后可用" : !window.isSecureContext ? "请使用 HTTPS 或 localhost" : "";
    // 桌面和平板未手动指定时优先使用局域网投送；不支持直连的旧平板再回落云端。
    const mode: DeliveryMode = !canSwitchMode ? "cloud" : (selectedMode ?? (desktop || directSupported ? "lan" : "cloud"));
    const [cloud, setCloud] = useState<"idle" | "connecting" | "ready" | "failed">("idle");
    const [lanReady, setLanReady] = useState(false);
    const [lanEnabled, setLanEnabled] = useState(false);
    const [lanServiceActive, setLanServiceActive] = useState(false);
    const [lanLoaded, setLanLoaded] = useState(false);
    const [cloudDevices, setCloudDevices] = useState<CaptureDevice[]>([]);
    const [directDevices, setDirectDevices] = useState<CaptureDevice[]>([]);
    const [lanDevices, setLanDevices] = useState<CaptureDevice[]>([]);
    const [traffic, setTraffic] = useState<Record<string, CaptureTraffic>>({});
    const [open, setOpen] = useState(false);
    const [address, setAddress] = useState("");
    const [addresses, setAddresses] = useState<string[]>([]);
    const [qr, setQr] = useState("");
    const [directStep, setDirectStep] = useState<"qr" | "scan" | "connecting">("qr");
    const pairing = useRef(0);
    const [id, setId] = useState("");
    const lanUnavailable = mode === "lan"
        ? (desktop ? (lanLoaded && !address ? "未检测到局域网 IP" : "") : (!directSupported ? "当前系统不支持局域网直连，请更新系统网页组件或切换云端投送" : ""))
        : "";
    const modeIssue = mode === "cloud" ? cloudUnavailable : lanUnavailable;
    const ready = Boolean(id && (mode === "cloud" ? cloud === "ready" : desktop ? lanReady : directSupported));
    const devices = mode === "cloud" ? cloudDevices : desktop ? lanDevices : directDevices;
    const scanner = (window as Window & { CanvasLanScan?: { scan?: () => void; postMessage?: (cmd: string) => void; onmessage?: (e: MessageEvent<string>) => void } }).CanvasLanScan;
    const openScanner = () => {
        if (scanner?.scan) scanner.scan();
        else scanner?.postMessage?.("scan");
    };
    useEffect(() => {
        if (!tablet || mode !== "lan" || !open || !qr || !scanner) return;
        const accept = (raw: string) => {
            setDirectStep("connecting");
            void receiver.acceptAnswer(raw).catch(() => {
                setDirectStep("scan");
                toast.error("请扫描手机上的直连回执码");
            });
        };
        const scan = (event: Event) => accept((event as CustomEvent<string>).detail);
        if (scanner.postMessage) scanner.onmessage = event => accept(event.data);
        window.addEventListener("canvas-lan-scan", scan);
        return () => {
            if (scanner.postMessage) scanner.onmessage = undefined;
            window.removeEventListener("canvas-lan-scan", scan);
        };
    }, [tablet, mode, open, qr, scanner, receiver]);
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
        setDirectDevices([]);
        setLanDevices([]);
        setAuthorized([]);
        setLanEnabled(false);
        setQr("");
        setDirectStep("qr");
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
                    if (mode === "lan" && desktop) {
                        const local = lanDevices.filter(d => authorized.includes(d.id)).map(d => d.id);
                        if (local.length && lanReady) await admin("/results", "POST", { captureSessionId: id, devices: local, result });
                        return;
                    }
                    const current = mode === "cloud" ? cloudDevices : directDevices;
                    const remote = current.filter(d => authorized.includes(d.id)).map(d => d.id);
                    if (remote.length) await receiver.publish({ devices: remote, result });
                }).catch(failed);
            }
        };
        publish();
        const stop = session.subscribe(publish);
        return () => { active = false; stop(); };
    }, [ready, id, session, authorized, title, receiver, mode, desktop, lanReady, lanDevices, cloudDevices, directDevices]);
    async function refreshLan() {
        const state = await admin<{ addresses: string[]; capturing: boolean }>("");
        setLanLoaded(true);
        setAddresses(state.addresses);
        setAddress(prev => prev && state.addresses.includes(prev) ? prev : (state.addresses[0] ?? ""));
        setLanServiceActive(state.capturing);
        if (state.capturing) {
            const list = await admin<CaptureDevice[]>("/devices");
            setLanDevices(list);
            return list;
        }
        setLanDevices([]);
        return [];
    }
    async function refresh() {
        setRefreshing(true);
        try {
            if (!cloudUnavailable) {
                const peers = await receiver.prepare(false);
                setCloudDevices(peers);
            } else {
                setCloudDevices([]);
            }
            setDirectDevices(receiver.devices("direct"));
            if (desktop) await refreshLan();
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
            if (desktop && id && lanEnabled) void admin("/pairing", "DELETE", { id }).catch(() => {});
        };
    }, [open, id, lanEnabled, receiver]);
    async function pair() {
        autoPairPending.current = false;
        const version = ++pairing.current;
        setPairingBusy(true);
        setFailure("");
        try {
            const image = mode === "lan" && desktop
                ? (await admin<{ qr: string }>("/pairing", "POST", { id })).qr
                : await receiver.pairing({ direct: mode === "lan" && tablet, platform });
            if (version === pairing.current) {
                setDirectStep("qr");
                setQr(image);
            }
        } catch (error) {
            if (version === pairing.current) throw error;
        } finally {
            if (version === pairing.current) setPairingBusy(false);
        }
    }
    useEffect(() => {
        if (!id) return;
        if (mode === "cloud" && cloudUnavailable) return;
        if (mode === "lan" && !desktop && !(tablet && directSupported)) return;
        const target = { clientId: workspaceClientId, projectId: session.projectId, captureSessionId: id, title };
        const controller = new AbortController();
        const stream = mode === "lan" && desktop && lanEnabled ? new EventSource(root + "/listen?" + new URLSearchParams(target)) : null;
        const inactive = () => controller.signal.aborted || session.signal.aborted;
        // 路径变化不应刷新设备列表或重启生成结果的订阅。
        function recordTraffic(device: string, next: CaptureTraffic) {
            if (inactive()) return;
            setTraffic(previous => {
                const last = previous[device];
                if (last?.route === next.route && last.direction === next.direction) return previous;
                return { ...previous, [device]: next };
            });
        }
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
                if (local) {
                    await admin("/receipt", "POST", { ...receipt, nodeIds });
                    const device = message.key.slice(0, -(message.transferId.length + 1));
                    recordTraffic(device, { direction: "receive", route: "lan" });
                }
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
                setDirectStep("qr");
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
            ready: () => {
                if (inactive()) return;
                setFailure("");
                setCloud("ready");
            },
            receive,
            traffic: recordTraffic,
            paired: () => handle({ type: "paired" }),
            changed: () => {
                setCloudDevices(receiver.devices("cloud"));
                setDirectDevices(receiver.devices("direct"));
            },
            select: (nodeId: string, image: CaptureResult["images"][number]) => handle({ type: "selection", nodeId, image }),
        };
        if (mode === "cloud") {
            receiver.bind(target, hooks, controller.signal);
            setCloud("connecting");
            const disconnected = (reason?: unknown) => {
                if (inactive()) return;
                setCloud("failed");
                setQr("");
                setId("");
                setFailure(reason instanceof Error ? reason.message : "云端接收已断开，请重新开启接收。");
            };
            // 与手机端的重连规则一致；不为已失效的会话或不支持的云端重复开流。
            void (async () => {
                while (!inactive()) {
                    let delay: number | undefined;
                    try {
                        await receiver.listen(target, hooks, controller.signal);
                    } catch (reason) {
                        if (reason instanceof CloudSyncError) {
                            if ([401, 403, 404, 409, 501].includes(reason.status)) return disconnected(reason);
                            if (reason.status === 429) delay = reason.retryAfterMs;
                        } else if (!(reason instanceof TypeError)) {
                            return disconnected(reason);
                        }
                    }
                    if (inactive()) return;
                    setCloud("connecting");
                    setQr("");
                    receiver.cancel();
                    await waitForReconnect(controller.signal, delay, delay === undefined);
                }
            })().catch(disconnected);
        } else if (tablet) {
            receiver.bind(target, hooks, controller.signal);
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
            setTraffic({});
            window.removeEventListener("pointermove", move);
            window.removeEventListener("blur", clearCursor);
            document.documentElement.removeEventListener("pointerleave", clearCursor);
            setLanReady(false);
            setCloud("idle");
        };
    }, [session, view, id, title, receiver, mode, cloudUnavailable, lanEnabled, desktop, tablet, directSupported]);
    // 首次开启接收且当前通道尚无已配对设备时自动展开配对码，减少一次多余点击。
    useEffect(() => {
        if (!open || !ready || !autoPairPending.current) return;
        autoPairPending.current = false;
        if (devices.length === 0 && !qr) void pair().catch(failed);
    }, [open, ready, devices.length, qr]);
    async function start(targetMode: DeliveryMode = mode) {
        setFailure("");
        setStarting(true);
        try {
            if (targetMode === "cloud") {
                const peers = await receiver.prepare(false);
                setCloudDevices(peers);
                setLanEnabled(false);
                setCloud("connecting");
                autoPairPending.current = peers.length === 0;
                setId(crypto.randomUUID());
                return;
            }
            if (desktop) {
                let nextAddress = address;
                if (!nextAddress) {
                    const state = await admin<{ addresses: string[] }>("");
                    setLanLoaded(true);
                    setAddresses(state.addresses);
                    nextAddress = state.addresses[0] ?? "";
                    setAddress(nextAddress);
                }
                if (!nextAddress) throw new Error("未检测到局域网 IP");
                await admin("", "PUT", { address: nextAddress });
                const local = await refreshLan();
                setCloud("idle");
                setLanEnabled(true);
                autoPairPending.current = local.length === 0;
                setId(crypto.randomUUID());
                return;
            }
            if (!directSupported) throw new Error("当前系统不支持局域网直连，请更新系统网页组件或切换云端投送。");
            const direct = await receiver.prepare(true);
            setDirectDevices(direct);
            setCloud("idle");
            setLanEnabled(false);
            autoPairPending.current = direct.length === 0;
            setId(crypto.randomUUID());
        } finally {
            setStarting(false);
        }
    }
    function switchMode(next: DeliveryMode) {
        if (next === mode || starting) return;
        const wasReceiving = Boolean(id);
        const currentId = id;
        pairing.current++;
        setPairingBusy(false);
        receiver.cancel();
        if (desktop && currentId && lanEnabled) void admin("/pairing", "DELETE", { id: currentId }).catch(() => {});
        setSelectedMode(next);
        setFailure("");
        setQr("");
        setDirectStep("qr");
        setId("");
        setLanEnabled(false);
        if (!wasReceiving) return;
        if (next === "cloud" && cloudUnavailable) return;
        if (next === "lan" && !desktop && !directSupported) return;
        void start(next).catch(failed);
    }
    function pauseReceiving() {
        const currentId = id;
        setId("");
        setQr("");
        setDirectStep("qr");
        autoPairPending.current = false;
        setLanEnabled(false);
        if (desktop && mode === "lan" && currentId) void admin("/pairing", "DELETE", { id: currentId }).catch(failed);
    }
    async function handleAddressChange(nextAddress: string) {
        setAddress(nextAddress);
        if (!id || mode !== "lan") return;
        // 接收中切换网卡时重新绑定监听地址，确保手机访问的是新地址。
        setFailure("");
        setQr("");
        setStarting(true);
        try {
            await admin("", "PUT", { address: nextAddress });
            setLanEnabled(true);
            setId(crypto.randomUUID());
            await refreshLan();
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
            setAuthorized(prev => prev.filter(v => v !== device.id));
            if (mode === "lan" && desktop) {
                setLanDevices(await admin<CaptureDevice[]>("/devices/" + device.id, "DELETE"));
            } else if (mode === "lan" && tablet) {
                setDirectDevices(await receiver.revoke(device.id, "direct"));
            } else {
                setCloudDevices(await receiver.revoke(device.id, "cloud"));
            }
            setTraffic(previous => {
                const next = { ...previous };
                delete next[device.id];
                return next;
            });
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
            if (mode === "lan" && desktop) await admin("/results", "DELETE");
            else await receiver.publish();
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
            setLanServiceActive(false);
            setLanEnabled(false);
            setId("");
            setQr("");
            setLanDevices([]);
            setAuthorized([]);
            toast.info("已关闭局域网采集服务");
        } catch (error) {
            failed(error);
        }
    }

    const connecting = Boolean(id && !ready);
    const paused = !id && desktop && mode === "lan" && lanServiceActive;
    const statusLabel = ready ? "正在接收" : connecting ? "正在连接" : paused ? "已暂停接收" : "未开启";
    const showFooter = Boolean(id) || paused;
    const buttonLabel = ready ? `手机采集 · ${mode === "cloud" ? "云端接收中" : "局域网接收中"}（${title}）` : "手机采集";

    return <>
        <button
            type="button"
            className="relative inline-flex size-9 items-center justify-center rounded-lg transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            title={buttonLabel}
            aria-label={buttonLabel}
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
            width={480}
            title="手机采集"
            description={canSwitchMode
                ? "接收已配对手机发送的图片和文字，无需开启工作区同步。"
                : "手机投送优先直连，无法直连时由云端加密中转。无需开启工作区同步。"}
            onClose={() => { setOpen(false); setQr(""); setDirectStep("qr"); }}
        >
            <div className="mt-4 space-y-4 text-sm">
                {/* 投送方式切换：局域网投送优先，与云端投送互斥 */}
                {canSwitchMode && (
                    <div role="tablist" aria-label="投送方式" className="grid grid-cols-2 gap-1 rounded-xl border border-border/70 bg-muted/50 p-1">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={mode === "lan"}
                            disabled={starting}
                            onClick={() => switchMode("lan")}
                            className={cn(
                                "flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition-all disabled:pointer-events-none disabled:opacity-50",
                                mode === "lan"
                                    ? "bg-background text-foreground shadow-xs"
                                    : "text-muted-foreground hover:text-foreground",
                            )}
                        >
                            <Wifi className="size-3.5" />
                            <span>局域网投送</span>
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={mode === "cloud"}
                            disabled={starting}
                            onClick={() => switchMode("cloud")}
                            className={cn(
                                "flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition-all disabled:pointer-events-none disabled:opacity-50",
                                mode === "cloud"
                                    ? "bg-background text-foreground shadow-xs"
                                    : "text-muted-foreground hover:text-foreground",
                            )}
                        >
                            <Cloud className="size-3.5" />
                            <span>云端投送</span>
                        </button>
                    </div>
                )}

                {/* 错误与不可用提示 */}
                {(modeIssue || failure) && (
                    <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2.5 text-xs leading-relaxed text-destructive">
                        <AlertCircle className="mt-0.5 size-4 shrink-0" />
                        <span>{modeIssue || failure}</span>
                    </div>
                )}

                {/* 主状态卡片 + 当前通道详情 */}
                <div className="rounded-xl border border-border/80 bg-muted/35 p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-2">
                                <span className={cn(
                                    "inline-block size-1.5 shrink-0 rounded-full",
                                    ready ? "bg-emerald-500 motion-safe:animate-pulse" : connecting ? "bg-amber-500 motion-safe:animate-pulse" : "bg-muted-foreground/40",
                                )} />
                                <span className="font-medium text-foreground">{statusLabel}</span>
                                <Badge variant={ready ? "default" : "secondary"} className="max-w-[160px] truncate font-normal">
                                    {title}
                                </Badge>
                            </div>
                            <p className="truncate text-xs text-muted-foreground">
                                {ready
                                    ? "手机发送的图片与文字将直接落入当前画布"
                                    : connecting
                                        ? (mode === "cloud" ? "正在连接云端投送通道…" : "正在启动局域网接收…")
                                        : mode === "cloud"
                                            ? (account?.username ? "跨网络加密投送，手机需登录同一云账号" : "请先登录云账号后开启云端投送")
                                            : (tablet ? "同一局域网下双向扫码直连，无需登录云账号" : "同一局域网下本地直连接收，无需登录云账号")}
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
                                disabled={starting || Boolean(modeIssue) || (mode === "lan" && desktop && !address)}
                                onClick={() => void start().catch(failed)}
                            >
                                {starting ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                                {starting ? "正在开启…" : "在此画布接收"}
                            </Button>
                        )}
                    </div>

                    {/* 仅展示当前选中模式的通道信息 */}
                    <div className="mt-3 flex min-h-8 items-center justify-between gap-3 border-t border-border/70 pt-3 text-xs text-muted-foreground">
                        {mode === "cloud" ? (
                            <>
                                <span className="flex items-center gap-1.5">
                                    <Cloud className="size-3.5 shrink-0" />
                                    <span>云端配对</span>
                                </span>
                                {cloudUnavailable ? (
                                    <span className="truncate text-destructive">{cloudUnavailable}</span>
                                ) : cloud === "ready" ? (
                                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                                        <span className="size-1.5 rounded-full bg-emerald-500" />
                                        已连接 · {account?.username}
                                    </span>
                                ) : cloud === "connecting" ? (
                                    <span>连接中…</span>
                                ) : cloud === "failed" ? (
                                    <span className="text-destructive">连接失败</span>
                                ) : (
                                    <span>{account?.username} · 待开启</span>
                                )}
                            </>
                        ) : desktop ? (
                            <>
                                <span className="flex items-center gap-1.5">
                                    <Wifi className="size-3.5 shrink-0" />
                                    <span>局域网{lanReady ? " · 已连接" : "地址"}</span>
                                </span>
                                {addresses.length > 0 ? (
                                    <Select value={address} onValueChange={(val) => void handleAddressChange(val)} disabled={starting}>
                                        <SelectTrigger size="sm" className="h-7 w-[172px] font-mono text-xs">
                                            <SelectValue placeholder="选择本机 IP" />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {addresses.map(a => (
                                                <SelectItem key={a} value={a} className="font-mono text-xs">{a}</SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                ) : (
                                    <span>{lanLoaded ? "未检测到局域网 IP" : "检测中…"}</span>
                                )}
                            </>
                        ) : (
                            <>
                                <span className="flex items-center gap-1.5">
                                    <Wifi className="size-3.5 shrink-0" />
                                    <span>局域网直连</span>
                                </span>
                                {!directSupported ? (
                                    <span className="text-destructive">当前系统不支持</span>
                                ) : ready ? (
                                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                                        <span className="size-1.5 rounded-full bg-emerald-500" />
                                        可离线配对
                                    </span>
                                ) : (
                                    <span>待开启 · 无需云账号</span>
                                )}
                            </>
                        )}
                    </div>
                </div>

                {/* 配对二维码区域 */}
                {ready && (
                    <div className="rounded-xl border border-border/80 bg-card/40 p-3.5">
                        <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                                <QrCode className="size-4 text-muted-foreground" />
                                <span className="font-medium">扫码配对新手机</span>
                                <Badge variant="secondary" className="h-5 px-1.5 text-[11px] font-normal">
                                    {mode === "cloud" ? "云端" : "局域网"}
                                </Badge>
                            </div>
                            <div className="flex items-center gap-1.5">
                                {qr && (
                                    <Button type="button" variant="ghost" size="xs" onClick={() => {
                                        receiver.cancel();
                                        if (mode === "lan" && desktop && lanReady) void admin("/pairing", "DELETE", { id }).catch(failed);
                                        setQr("");
                                        setDirectStep("qr");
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
                            <div className="mt-3 flex flex-col items-center gap-3 border-t border-border/60 pt-3.5">
                                {mode === "lan" && tablet ? (
                                    <>
                                        {/* 平板离线直连两步引导 */}
                                        <div className="flex w-full items-center justify-center gap-2 text-xs">
                                            <div className={cn(
                                                "inline-flex items-center gap-1.5 font-medium",
                                                directStep === "qr" ? "text-foreground" : "text-emerald-600 dark:text-emerald-400",
                                            )}>
                                                <span className={cn(
                                                    "grid size-5 place-items-center rounded-full text-[11px]",
                                                    directStep === "qr" ? "bg-foreground text-background" : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
                                                )}>
                                                    {directStep === "qr" ? "1" : <Check className="size-3" />}
                                                </span>
                                                <span>{directStep === "qr" ? "手机扫配对码" : "手机已扫码"}</span>
                                            </div>
                                            <div className={cn("h-px w-8", directStep === "qr" ? "bg-border" : "bg-emerald-500/40")} />
                                            <div className={cn(
                                                "inline-flex items-center gap-1.5 font-medium",
                                                directStep === "qr" ? "text-muted-foreground" : "text-foreground",
                                            )}>
                                                <span className={cn(
                                                    "grid size-5 place-items-center rounded-full text-[11px]",
                                                    directStep === "qr" ? "bg-muted text-muted-foreground" : "bg-foreground text-background",
                                                )}>
                                                    {directStep === "connecting" ? <Loader2 className="size-3 animate-spin" /> : "2"}
                                                </span>
                                                <span>{directStep === "connecting" ? "正在建立直连" : "平板扫回执码"}</span>
                                            </div>
                                        </div>

                                        {directStep === "qr" && (
                                            <>
                                                {/* 固定白底安全区，保证深色主题下二维码也能高对比度识别 */}
                                                <div className="rounded-xl border border-black/10 bg-white p-2.5 shadow-xs">
                                                    <img src={qr} className="w-60 max-w-full select-none" alt="手机采集配对码" />
                                                </div>
                                                <p className="text-center text-xs text-muted-foreground">
                                                    第 1 步：用手机「灵感采集 → 扫码配对」扫描上方二维码
                                                </p>
                                                {scanner && (
                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        onClick={() => { setDirectStep("scan"); openScanner(); }}
                                                    >
                                                        <ScanLine className="size-4" />
                                                        手机已扫码，扫描回执码
                                                    </Button>
                                                )}
                                            </>
                                        )}

                                        {directStep === "scan" && (
                                            <div className="flex w-full flex-col items-center gap-2.5 rounded-xl border border-emerald-500/25 bg-emerald-500/5 px-4 py-5 text-center">
                                                <div className="grid size-10 place-items-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                                                    <Check className="size-5" />
                                                </div>
                                                <div className="space-y-1">
                                                    <p className="text-sm font-medium text-foreground">第 1 步已完成，等待扫描手机回执码</p>
                                                    <p className="text-xs leading-relaxed text-muted-foreground">
                                                        请扫描手机屏幕上显示的回执二维码，完成后自动建立局域网直连。
                                                    </p>
                                                </div>
                                                <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                                                    {scanner && (
                                                        <Button type="button" size="sm" onClick={openScanner}>
                                                            <ScanLine className="size-4" />
                                                            扫描手机回执码
                                                        </Button>
                                                    )}
                                                    <Button type="button" variant="ghost" size="sm" onClick={() => setDirectStep("qr")}>
                                                        返回查看配对码
                                                    </Button>
                                                </div>
                                            </div>
                                        )}

                                        {directStep === "connecting" && (
                                            <div className="flex w-full flex-col items-center gap-2.5 rounded-xl border border-border/80 bg-muted/30 px-4 py-6 text-center">
                                                <Loader2 className="size-6 animate-spin text-muted-foreground" />
                                                <div className="space-y-1">
                                                    <p className="text-sm font-medium text-foreground">已扫描回执码，正在建立局域网直连…</p>
                                                    <p className="text-xs leading-relaxed text-muted-foreground">
                                                        请保持手机停留在回执码页面；若长时间未连上，请确认双方在同一局域网后刷新配对码。
                                                    </p>
                                                </div>
                                            </div>
                                        )}
                                    </>
                                ) : (
                                    <>
                                        {/* 固定白底安全区，保证深色主题下二维码也能高对比度识别 */}
                                        <div className="rounded-xl border border-black/10 bg-white p-2.5 shadow-xs">
                                            <img src={qr} className="w-56 max-w-full select-none" alt="手机采集配对码" />
                                        </div>
                                        <p className="text-center text-xs text-muted-foreground">
                                            打开手机端「灵感采集 → 扫码配对」，此码仅单次有效
                                        </p>
                                    </>
                                )}
                            </div>
                        ) : (
                            <p className="mt-1.5 text-xs text-muted-foreground">
                                配对码仅用于建立独立素材投送通道，不共享你的模型密钥与工作区数据。
                            </p>
                        )}
                    </div>
                )}

                {/* 已配对设备列表：无设备时不占弹窗空间 */}
                {devices.length > 0 && (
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

                        <div className="space-y-2">
                            {devices.map(d => {
                                const pushed = authorized.includes(d.id);
                                const recent = traffic[d.id];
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
                                        {ready && (
                                            <div role="status" className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
                                                <TransferPath label="当前通道" route={mode === "cloud" ? receiver.route(d.id) : "lan"} />
                                                {recent && <TransferPath label={recent.direction === "receive" ? "最近接收" : "最近回传"} route={recent.route} />}
                                            </div>
                                        )}
                                        <label className="mt-2.5 flex cursor-pointer items-center justify-between gap-3 border-t border-border/50 pt-2.5 text-xs text-muted-foreground">
                                            <span>同步推送本画布生成结果与参数（用于手机预览挑图）</span>
                                            <Switch
                                                size="sm"
                                                checked={pushed}
                                                onCheckedChange={checked => setAuthorized(prev => checked ? (prev.includes(d.id) ? prev : [...prev, d.id]) : prev.filter(v => v !== d.id))}
                                            />
                                        </label>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}

                {/* 底部管理操作栏 */}
                {showFooter && (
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
                        {desktop && mode === "lan" && (lanServiceActive || Boolean(id)) && (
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
                        解除后「{confirmRevokeDevice?.name}」将立即断开连接，无法再向当前设备投送素材或查看生成结果。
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
