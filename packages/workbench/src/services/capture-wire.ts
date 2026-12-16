import { aesGcmDecrypt, aesGcmEncrypt, fromHex, fromBase64Url, toBase64Url } from "./cloud-crypto";
import { cloudServerAddress } from "./cloud-runtime";
import { captureCall, getLanSyncStatus } from "./storage/lan-sync";
import { storage } from "./storage/runtime";
import { CaptureDirect, captureRouteChanges, directLinks } from "./capture-direct";
import { peerFailure, type PeerCapability, type TransferRoute } from "@infinite-canvas/shared/peer";
import type { CaptureResult, CaptureTarget, CaptureTransfer } from "@infinite-canvas/shared/capture";

export type CloudPeer = { room: string; id: string; account: string; address: string; token: string };
export type CapturePacket = { path: string; data?: CaptureTransfer; session?: string; offset?: number; part?: string; mime?: string; last?: boolean; answer?: string; offer?: string };
export type Envelope = { id: string; device: string; payload: string; login?: string };
export type Answer = { error?: string; direct?: PeerCapability; value?: unknown; target?: CaptureTarget; part?: string; mime?: string; last?: boolean };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// 为两层编码及信封留出空间，沿用云端 JSON 通道分片传输。
export const partBytes = 128 * 1024;

export function seal(token: string, context: string, value: unknown) {
    return aesGcmEncrypt(fromHex(token), encoder.encode(JSON.stringify(value)), context);
}

export async function unseal<T>(token: string, context: string, payload: string): Promise<T> {
    return JSON.parse(decoder.decode(await aesGcmDecrypt(fromHex(token), payload, context)));
}

function check(peer: CloudPeer) {
    if (!peer.address || !peer.account || peer.address !== cloudServerAddress() || peer.account !== getLanSyncStatus().cloudAccount?.id) throw new Error("请在两端登录同一云服务的同一账号。");
}

async function exchange(peer: CloudPeer, packet: CapturePacket, signal?: AbortSignal, via?: (route: TransferRoute) => void) {
    const link = directLinks.get(peer.id);
    if (peer.token) check(peer);
    if (link?.open && packet.path !== "pair" && packet.path !== "direct") {
        via?.(link.route === "lan" ? "lan" : "direct");
        try { return await link.exchange(packet, signal); }
        catch (error) {
            signal?.throwIfAborted();
            // 仅连接中断时沿用原分片/投送 ID 重发；业务拒绝不降级。
            if (!peer.token || link.open) throw error;
            console.warn("[P2P][手机采集] 直连中断，本次请求回退云端");
        }
    }
    check(peer);
    const id = crypto.randomUUID();
    const context = peer.room + ":" + peer.id + ":" + id;
    const payload = await seal(peer.token, context, packet);
    via?.("cloud");
    const response = await captureCall<{ payload: string; version: number }>(peer.room, "send", { id, device: peer.id, payload }, signal);
    check(peer);
    const answer = await unseal<Answer>(peer.token, context + ":reply", response.payload);
    if (answer.error) throw new Error(answer.error);
    return { ...answer, version: response.version };
}

export async function pairCloudCapture(raw: string, answerSdp?: string) {
    const { type, room, id, account, address, code } = JSON.parse(raw);
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    if (type !== "web-capture" || ![room, id].every(v => typeof v === "string" && uuid.test(v)) ||
        typeof code !== "string" || !/^[a-f0-9]{64}$/.test(code)) throw new Error("采集码无效");
    const peer: CloudPeer = { room, id, account, address, token: code };
    const answer = await exchange(peer, { path: "pair", answer: answerSdp });
    if (typeof answer.value !== "string" || !/^[a-f0-9]{64}$/.test(answer.value)) throw new Error("请重新扫码");
    return { ...peer, token: answer.value, fingerprint: room };
}

export async function cloudCaptureRequest(peer: CloudPeer, path: string, data?: object, photo?: { key: string; mime: string },
    session?: string, signal?: AbortSignal, via?: (route: TransferRoute) => void) {
    if (photo) {
        const blob = await storage.images.getItem<Blob>(photo.key);
        if (!blob?.size) throw new Error("待发送图片已失效");
        for (let offset = 0; offset < blob.size; offset += partBytes) {
            const part = toBase64Url(await blob.slice(offset, offset + partBytes).arrayBuffer());
            const last = offset + partBytes >= blob.size;
            const answer = await exchange(peer, { path, session, offset, part, mime: photo.mime, last }, signal, via);
            if (last) return Response.json(answer.value);
        }
    }
    if (path.startsWith("results/")) {
        let offset = 0;
        const first = await exchange(peer, { path, offset }, signal, via);
        if (!first.part) throw new Error("原件已失效");
        const mime = first.mime ?? "application/octet-stream";
        return new Response(new ReadableStream<Uint8Array<ArrayBuffer>>({
            async pull(out) {
                const answer = offset === 0 ? first : await exchange(peer, { path, offset }, signal, via);
                if (!answer.part) throw new Error("原件已失效");
                const bytes = fromBase64Url(answer.part);
                offset += bytes.byteLength;
                out.enqueue(bytes);
                if (answer.last) out.close();
            },
        }), { headers: { "Content-Type": mime } });
    }
    const answer = await exchange(peer, { path, data: data as CaptureTransfer }, signal, via);
    return Response.json(answer.value ?? null);
}

function negotiate(peer: CloudPeer, capability: PeerCapability, signal: AbortSignal) {
    if (typeof RTCPeerConnection === "undefined" || directLinks.has(peer.id) || signal.aborted) return;
    const changed = () => captureRouteChanges.dispatchEvent(new Event("change"));
    const link = new CaptureDirect(peer.id, open => {
        if (!open && directLinks.get(peer.id) === link) directLinks.delete(peer.id);
    }, undefined, capability, changed);
    directLinks.set(peer.id, link);
    changed();
    void link.describe().then(async offer => {
        if (directLinks.get(peer.id) !== link) return;
        console.info("[P2P][手机采集] 发送加密 offer");
        const reply = await exchange(peer, { path: "direct", session: capability.id, offer }, signal);
        if (typeof reply.value !== "string" || signal.aborted) throw new Error();
        await link.accept(reply.value);
    }).catch(error => {
        if (!signal.aborted) console.warn("[P2P][手机采集] 发起协商失败", peerFailure(error));
        link.close();
    });
}

export async function watchCaptureResults(peer: CloudPeer, signal: AbortSignal, update: (rows: CaptureResult[], target: CaptureTarget) => void) {
    const stopDirect = () => { if (peer.token) directLinks.get(peer.id)?.close(); };
    let checked = false;
    signal.addEventListener("abort", stopDirect, { once: true });
    try {
        while (!signal.aborted) {
            const link = directLinks.get(peer.id);
            const direct = link?.open;
            const reply = await exchange(peer, { path: "results" }, signal);
            signal.throwIfAborted();
            if (!reply.target || !Array.isArray(reply.value)) throw new Error("请刷新接收画布");
            update(reply.value, reply.target);
            if (peer.token && !checked) {
                checked = true;
                if (typeof RTCPeerConnection === "undefined") console.warn("[P2P][手机采集] 发送端不支持 WebRTC");
                else if (reply.direct?.protocol !== "canvas-peer-v1") console.warn("[P2P][手机采集] 接收端未提供匹配的直连协议");
            }
            if (peer.token && reply.direct?.protocol === "canvas-peer-v1") {
                try { negotiate(peer, reply.direct, signal); }
                catch (error) { console.warn("[P2P][手机采集] 创建连接失败", peerFailure(error)); }
            }
            if (!peer.token) {
                if (!link?.open) throw new Error("局域网已断开");
                await link.wait(reply.version, signal);
            } else if (direct && link.open) {
                // 保留已鉴权的等待请求，服务端沿用原心跳复查登录状态；不经过云端发送素材。
                const stop = new AbortController();
                const wait = AbortSignal.any([signal, stop.signal]);
                try {
                    await Promise.race([link.wait(reply.version, wait), captureCall(peer.room, "wait/live", undefined, wait)]);
                } finally { stop.abort(); }
            } else await captureCall(peer.room, "wait/" + reply.version, undefined, signal);
        }
    } finally {
        signal.removeEventListener("abort", stopDirect);
        if (!signal.aborted) stopDirect();
    }
}
