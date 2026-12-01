import type { LanSyncMedia, LanSyncRow } from "@infinite-canvas/shared/lan-sync";
import { lanSyncCollectionSchema } from "@infinite-canvas/shared/lan-sync";
import { cloudCipherBytes } from "@infinite-canvas/shared/cloud-sync";
import type { StorageCollection } from "@infinite-canvas/shared/storage";
import { cloudServerAddress } from "./cloud-runtime";
import { downloadCloudFile, uploadCloudFile } from "./cloud-stream";
import { network } from "./network/runtime";
import { nativeMediaInfo } from "./storage/mobile-media";
import { isNativeWorkbench } from "./workbench-device";

export type CloudConnection = { kind: "cloud"; address: string; workspace: string; token: string; id: string; epoch: number; code: string };
export type CloudStatus = { workspace: string; epoch: number; expiresAt: string; expired: boolean; device: string; devices: { id: string; created_at: string }[] };
export type CloudLimits = { workspaceBytes: number; assetBytes: number; devices: number; linkSeconds: number };
export type CloudAvailability = { enabled: boolean; limits?: CloudLimits };
type Entry = Pick<LanSyncRow, "collection" | "key" | "value">;
type Manifest = { slot: string; revision: string }[];
const hexPattern = /^[a-f0-9]{64}$/;
const encode = (value: string) => new TextEncoder().encode(value);
const hex = (data: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(data), (byte) => byte.toString(16).padStart(2, "0")).join("");
const bytes = (value: string) => Uint8Array.from(value.match(/../g) ?? [], (part) => Number.parseInt(part, 16));
function toBase64(data: Uint8Array) {
    const chunks: string[] = [];
    for (let offset = 0; offset < data.length; offset += 8192) chunks.push(String.fromCharCode(...data.subarray(offset, offset + 8192)));
    return btoa(chunks.join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export class CloudSyncError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}

async function call<T>(address: string, path: string, method: "GET" | "POST" | "PUT", input: unknown, signal?: AbortSignal,
    connection?: CloudConnection): Promise<T> {
    const headers = new Headers();
    if (connection) {
        headers.set("Authorization", `Bearer ${connection.token}`);
        headers.set("X-Canvas-Epoch", String(connection.epoch));
    }
    const body = input === undefined ? undefined : JSON.stringify(input);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const url = `${address}/v1/sync${path}`;
    const init = { method, headers, body, signal, credentials: "omit" as const, redirect: "error" as const };
    const response = isNativeWorkbench() && network.request ? await network.request(url, init, "cloud-sync") : await fetch(url, init);
    if (!response.ok) {
        const detail = await response.json().catch(() => null) as { error?: string } | null;
        throw new CloudSyncError(response.status, detail?.error || (response.status === 404 ? "云服务未开启协同。" : `云端协同请求失败（${response.status}）。`));
    }
    return response.json();
}

export async function pairCloud(create: boolean, input = "") {
    const address = cloudServerAddress();
    if (!address) throw new Error("此版本未配置云服务地址。");
    const code = create ? hex(crypto.getRandomValues(new Uint8Array(32))) : input.trim().toLowerCase();
    if (!hexPattern.test(code)) throw new Error("请输入完整的工作区恢复码。");
    const recovery = hex(await crypto.subtle.digest("SHA-256", encode(`infinite-canvas:recovery:v1:${code}`)));
    const result = await call<Pick<CloudConnection, "workspace" | "token" | "id" | "epoch">>(address,
        create ? "/workspaces" : "/devices", "POST", { recovery });
    return { ...result, kind: "cloud", code, address } satisfies CloudConnection;
}

export async function readCloudAvailability(signal?: AbortSignal): Promise<CloudAvailability> {
    const address = cloudServerAddress();
    if (!address) return { enabled: false };
    return call<CloudAvailability>(address, "/availability", "GET", undefined, signal);
}

export async function checkCloudAvailability(signal?: AbortSignal) {
    return (await readCloudAvailability(signal)).enabled;
}

export async function createCloudClient(connection: CloudConnection) {
    const { address, workspace, epoch } = connection;
    const raw = await crypto.subtle.importKey("raw", bytes(connection.code), "HKDF", false, ["deriveBits", "deriveKey"]);
    const options = (context: string) => ({ name: "HKDF", hash: "SHA-256", salt: encode(`${workspace}:${epoch}`), info: encode(`infinite-canvas:${context}:v1`) });
    const [record, index, mediaBits] = await Promise.all([
        crypto.subtle.deriveKey(options("records"), raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
        crypto.subtle.deriveKey(options("slots"), raw, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]),
        crypto.subtle.deriveBits(options("assets"), raw, 256),
    ]);
    const mediaKey = new Uint8Array(mediaBits);
    const mediaSecret = hex(mediaKey);
    const at = <T>(path: string, method: "GET" | "POST" | "PUT", input: unknown, signal?: AbortSignal) => call<T>(address, path, method, input, signal, connection);
    const slotFor = async (domain: string, collection: string, key: string) =>
        hex(await crypto.subtle.sign("HMAC", index, encode(JSON.stringify([domain, collection, key]))));
    const recordSlot = (collection: string, key: string) => slotFor("record", collection, key);

    async function getRecord(slot: string, signal: AbortSignal): Promise<LanSyncRow> {
        const result = await at<{ revision: string; cipher: string }>(`/records/${slot}`, "GET", undefined, signal);
        const cipher = Uint8Array.from(atob(result.cipher.replace(/-/g, "+").replace(/_/g, "/")), (byte) => byte.charCodeAt(0));
        const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: cipher.slice(0, 12), additionalData: encode(slot) }, record, cipher.slice(12));
        const value = JSON.parse(new TextDecoder().decode(plaintext)) as Entry;
        if (!lanSyncCollectionSchema.safeParse(value.collection).success || typeof value.key !== "string" ||
            await recordSlot(value.collection, value.key) !== slot) throw new Error("云端记录完整性验证失败。");
        return { ...value, revision: result.revision };
    }

    async function putRecord(slot: string, entry: Entry, revision: string | null, signal: AbortSignal) {
        const nonce = crypto.getRandomValues(new Uint8Array(12));
        const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: encode(slot) }, record, encode(JSON.stringify(entry)));
        const payload = new Uint8Array(nonce.length + cipher.byteLength);
        payload.set(nonce);
        payload.set(new Uint8Array(cipher), nonce.length);
        const next = await at<{ revision: string }>(`/records/${slot}`, "PUT", { revision, cipher: toBase64(payload) }, signal);
        return { ...entry, revision: next.revision };
    }

    async function asset(storage: StorageCollection, target: LanSyncMedia, direction: "push" | "pull", signal: AbortSignal) {
        const native = isNativeWorkbench();
        const context = await slotFor("asset", target.collection, target.key);
        const path = `/assets/${context}`;
        const existing = native ? await nativeMediaInfo(target.collection, target.key, signal) : null;
        const local = native ? null : await storage.getItem<Blob>(target.key);
        if (direction === "pull") {
            if (existing || local) return;
            const remote = await at<{ url: string; bytes: number; mime: string }>(path, "GET", undefined, signal);
            if (native && network.request) {
                const response = await network.request(remote.url, { signal }, "cloud-asset", {
                    destination: target, cloudCipher: { secret: mediaSecret, context, bytes: remote.bytes, mime: remote.mime },
                });
                await response.body?.cancel();
                if (!response.ok || response.headers.get("x-canvas-native-stored") !== "1") throw new Error("云素材未通过校验或未写入本机。");
            } else await downloadCloudFile(remote.url, remote.bytes, remote.mime, mediaKey, context, signal, (blob) => storage.setItem(target.key, blob));
            return;
        }
        if (!existing && !local) {
            await at(path, "GET", undefined, signal);
            return;
        }
        const size = existing?.bytes ?? local!.size;
        const mime = (existing?.mimeType || local?.type || "application/octet-stream").split(";")[0].trim().toLowerCase();
        const lease = await at<{ ready?: boolean; id: string; url: string }>(path, "POST", { bytes: cloudCipherBytes(size), plaintextBytes: size, mime }, signal);
        if (lease.ready) return;
        if (native && network.request) {
            const response = await network.request(lease.url, { method: "PUT", signal }, "cloud-asset", {
                parts: [{ file: target }], cloudCipher: { secret: mediaSecret, context, bytes: size, mime },
            });
            await response.body?.cancel();
            if (!response.ok && response.status !== 412) throw new Error("云素材上传失败。");
        } else if (local) await uploadCloudFile(lease.url, local, mediaKey, context, signal);
        else throw new Error("本机找不到云端协同所需的原始素材。");
        await at(`/uploads/${lease.id}/commit`, "POST", undefined, signal);
    }

    function openEvents(signal: AbortSignal) {
        const headers = new Headers({
            Authorization: `Bearer ${connection.token}`,
            "X-Canvas-Epoch": String(connection.epoch),
        });
        const url = `${address}/v1/sync/events`;
        const init = { method: "GET", headers, signal, credentials: "omit" as const, redirect: "error" as const };
        return isNativeWorkbench() && network.request ? network.request(url, init, "cloud-sync") : fetch(url, init);
    }

    return { recordSlot, getRecord, putRecord, asset, openEvents,
        manifest: (signal: AbortSignal) => at<Manifest>("/records", "GET", undefined, signal),
        status: (signal?: AbortSignal) => at<CloudStatus>("/status", "GET", undefined, signal),
        restore: () => at<CloudStatus>("/restore", "POST", undefined),
        revoke: (id: string) => at(`/devices/${id}/revoke`, "POST", undefined),
    };
}
