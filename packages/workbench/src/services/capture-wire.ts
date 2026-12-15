import { aesGcmDecrypt, aesGcmEncrypt, fromHex, fromBase64Url, toBase64Url } from "./cloud-crypto";
import { cloudServerAddress } from "./cloud-runtime";
import { captureCall, getLanSyncStatus } from "./storage/lan-sync";
import { storage } from "./storage/runtime";
import { directLinks } from "./capture-direct";
import type { CaptureResult, CaptureTarget, CaptureTransfer } from "@infinite-canvas/shared/capture";

export type CloudPeer = { room: string; id: string; account: string; address: string; token: string };
export type CapturePacket = { path: string; data?: CaptureTransfer; session?: string; offset?: number; part?: string; mime?: string; last?: boolean; answer?: string };
export type Envelope = { id: string; device: string; payload: string };
export type Answer = { error?: string; value?: unknown; target?: CaptureTarget; part?: string; mime?: string; last?: boolean };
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

async function exchange(peer: CloudPeer, packet: CapturePacket, signal?: AbortSignal) {
    const link = directLinks.get(peer.id);
    if (link?.open && packet.path !== "pair") return link.exchange(packet, signal);
    check(peer);
    const id = crypto.randomUUID();
    const context = peer.room + ":" + peer.id + ":" + id;
    const payload = await seal(peer.token, context, packet);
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

export async function cloudCaptureRequest(peer: CloudPeer, path: string, data?: object, photo?: { key: string; mime: string }, session?: string, signal?: AbortSignal) {
    if (photo) {
        const blob = await storage.images.getItem<Blob>(photo.key);
        if (!blob?.size) throw new Error("待发送图片已失效");
        for (let offset = 0; offset < blob.size; offset += partBytes) {
            const part = toBase64Url(await blob.slice(offset, offset + partBytes).arrayBuffer());
            const last = offset + partBytes >= blob.size;
            const answer = await exchange(peer, { path, session, offset, part, mime: photo.mime, last }, signal);
            if (last) return Response.json(answer.value);
        }
    }
    if (path.startsWith("results/")) {
        const parts: Uint8Array<ArrayBuffer>[] = [];
        for (let offset = 0; ; offset += partBytes) {
            const answer = await exchange(peer, { path, offset }, signal);
            if (!answer.part) throw new Error("原件已失效");
            parts.push(fromBase64Url(answer.part));
            if (answer.last) return new Response(new Blob(parts, { type: answer.mime }));
        }
    }
    const answer = await exchange(peer, { path, data: data as CaptureTransfer }, signal);
    return Response.json(answer.value ?? null);
}

export async function watchCaptureResults(peer: CloudPeer, signal: AbortSignal, update: (rows: CaptureResult[], target: CaptureTarget) => void) {
    while (!signal.aborted) {
        const link = directLinks.get(peer.id);
        const direct = link?.open;
        const reply = await exchange(peer, { path: "results" }, signal);
        signal.throwIfAborted();
        if (!reply.target || !Array.isArray(reply.value)) throw new Error("请刷新接收画布");
        update(reply.value, reply.target);
        if (direct) await link.wait(reply.version, signal);
        else await captureCall(peer.room, "wait/" + reply.version, undefined, signal);
    }
}
