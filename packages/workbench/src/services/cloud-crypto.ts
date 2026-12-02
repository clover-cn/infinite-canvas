import * as opaqueModule from "@serenity-kit/opaque";

const opaque = (opaqueModule as unknown as { default?: typeof opaqueModule }).default ?? opaqueModule;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function ensureOpaqueReady() {
    await opaque.ready;
    return opaque;
}

export function toHex(data: ArrayBuffer | Uint8Array): string {
    const view = data instanceof Uint8Array ? data : new Uint8Array(data);
    return Array.from(view, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function fromHex(value: string): Uint8Array<ArrayBuffer> {
    const clean = value.trim().toLowerCase();
    const out = new Uint8Array(new ArrayBuffer(clean.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
}

export function toBase64Url(data: ArrayBuffer | Uint8Array): string {
    const view = data instanceof Uint8Array ? data : new Uint8Array(data);
    const chunks: string[] = [];
    for (let offset = 0; offset < view.length; offset += 8192) {
        chunks.push(String.fromCharCode(...view.subarray(offset, offset + 8192)));
    }
    return btoa(chunks.join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

export function randomBytesWeb(length: number): Uint8Array<ArrayBuffer> {
    return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(length)));
}

export function normalizeRecoveryKey(input: string): string {
    const clean = input.replace(/[\s-]+/g, "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(clean)) throw new Error("请输入完整的 64 位紧急恢复密钥。");
    return clean;
}

export function formatRecoveryKey(hex64: string): string {
    return hex64.match(/.{1,8}/g)?.join("-") ?? hex64;
}

async function sha256Hex(text: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
    return toHex(digest);
}

export async function hkdf32(ikm: Uint8Array<ArrayBuffer>, salt: string, info: string): Promise<Uint8Array<ArrayBuffer>> {
    const base = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: encoder.encode(salt), info: encoder.encode(info) },
        base,
        256,
    );
    const out = new Uint8Array(new ArrayBuffer(bits.byteLength));
    out.set(new Uint8Array(bits));
    return out;
}

export async function aesGcmEncrypt(keyBytes: Uint8Array<ArrayBuffer>, plaintext: Uint8Array<ArrayBuffer>, aad: string): Promise<string> {
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const iv = randomBytesWeb(12);
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad) }, key, plaintext);
    const payload = new Uint8Array(new ArrayBuffer(iv.byteLength + encrypted.byteLength));
    payload.set(iv);
    payload.set(new Uint8Array(encrypted), iv.byteLength);
    return toBase64Url(payload);
}

export async function aesGcmDecrypt(keyBytes: Uint8Array<ArrayBuffer>, encoded: string, aad: string): Promise<Uint8Array<ArrayBuffer>> {
    const raw = fromBase64Url(encoded);
    if (raw.byteLength < 28) throw new Error("密文格式无效。");
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: encoder.encode(aad) },
        key,
        raw.subarray(12),
    );
    const out = new Uint8Array(new ArrayBuffer(plain.byteLength));
    out.set(new Uint8Array(plain));
    return out;
}

export async function computeRecoveryVerifier(recoveryKeyHex: string): Promise<string> {
    return sha256Hex(`infinite-canvas:recovery-verifier:v1:${normalizeRecoveryKey(recoveryKeyHex)}`);
}

async function wrapAccountKeyWithExportKey(exportKey: string, accountKey: Uint8Array<ArrayBuffer>) {
    const encoded = encoder.encode(exportKey);
    const ikm = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    ikm.set(encoded);
    const wrapKey = await hkdf32(ikm, "infinite-canvas:export-key:v1", "account-key-wrap");
    return aesGcmEncrypt(wrapKey, accountKey, "account-key:password");
}

export async function unwrapAccountKeyWithExportKey(exportKey: string, encryptedAccountKey: string): Promise<Uint8Array<ArrayBuffer>> {
    const encoded = encoder.encode(exportKey);
    const ikm = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    ikm.set(encoded);
    const wrapKey = await hkdf32(ikm, "infinite-canvas:export-key:v1", "account-key-wrap");
    return aesGcmDecrypt(wrapKey, encryptedAccountKey, "account-key:password");
}

async function wrapAccountKeyWithRecovery(recoveryKeyHex: string, accountKey: Uint8Array<ArrayBuffer>) {
    const wrapKey = await hkdf32(fromHex(normalizeRecoveryKey(recoveryKeyHex)), "infinite-canvas:recovery-wrap:v1", "account-key-wrap");
    return aesGcmEncrypt(wrapKey, accountKey, "account-key:recovery");
}

export async function unwrapAccountKeyWithRecovery(recoveryKeyHex: string, encryptedAccountKey: string): Promise<Uint8Array<ArrayBuffer>> {
    const wrapKey = await hkdf32(fromHex(normalizeRecoveryKey(recoveryKeyHex)), "infinite-canvas:recovery-wrap:v1", "account-key-wrap");
    return aesGcmDecrypt(wrapKey, encryptedAccountKey, "account-key:recovery");
}

/** 为新注册账号生成账户主密钥、紧急恢复密钥与 ECDH P-256 密钥对并完成封套。 */
export async function generateAccountKeyMaterial(exportKey: string) {
    const accountKey = randomBytesWeb(32);
    const recoveryKeyHex = toHex(randomBytesWeb(32));
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const pkcs8Raw = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const pkcs8 = new Uint8Array(new ArrayBuffer(pkcs8Raw.byteLength));
    pkcs8.set(pkcs8Raw);
    const [encryptedAccountKey, recoveryEncryptedAccountKey, recoveryVerifier, encryptedPrivateKey] = await Promise.all([
        wrapAccountKeyWithExportKey(exportKey, accountKey),
        wrapAccountKeyWithRecovery(recoveryKeyHex, accountKey),
        computeRecoveryVerifier(recoveryKeyHex),
        aesGcmEncrypt(accountKey, pkcs8, "account-private-key:v1"),
    ]);
    return {
        accountKeyHex: toHex(accountKey),
        recoveryKey: formatRecoveryKey(recoveryKeyHex),
        publicKey: toBase64Url(spki),
        privateKeyPkcs8B64: toBase64Url(pkcs8),
        encryptedAccountKey,
        recoveryEncryptedAccountKey,
        recoveryVerifier,
        encryptedPrivateKey,
    };
}

/** 密码恢复时保留原 accountKey，用新密码的 exportKey 和新恢复密钥重新封套。 */
export async function rewrapAccountKeyForRecovery(exportKey: string, accountKey: Uint8Array<ArrayBuffer>) {
    const nextRecoveryHex = toHex(randomBytesWeb(32));
    const [encryptedAccountKey, recoveryEncryptedAccountKey, recoveryVerifier] = await Promise.all([
        wrapAccountKeyWithExportKey(exportKey, accountKey),
        wrapAccountKeyWithRecovery(nextRecoveryHex, accountKey),
        computeRecoveryVerifier(nextRecoveryHex),
    ]);
    return {
        recoveryKey: formatRecoveryKey(nextRecoveryHex),
        encryptedAccountKey,
        recoveryEncryptedAccountKey,
        recoveryVerifier,
    };
}

export async function decryptAccountPrivateKey(accountKey: Uint8Array<ArrayBuffer>, encryptedPrivateKey: string): Promise<string> {
    const pkcs8 = await aesGcmDecrypt(accountKey, encryptedPrivateKey, "account-private-key:v1");
    return toBase64Url(pkcs8);
}

export async function importAccountPrivateKey(privateKeyPkcs8B64: string): Promise<CryptoKey> {
    return crypto.subtle.importKey("pkcs8", fromBase64Url(privateKeyPkcs8B64), { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
}

/** 使用成员公钥（ECDH P-256 + HKDF + AES-256-GCM）封套 32 字节工作区密钥。 */
export async function wrapWorkspaceKeyForMember(recipientPublicKeyB64: string, workspaceKey: Uint8Array<ArrayBuffer>, epoch: number): Promise<string> {
    const recipient = await crypto.subtle.importKey("spki", fromBase64Url(recipientPublicKeyB64), { name: "ECDH", namedCurve: "P-256" }, false, []);
    const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const epk = new Uint8Array(await crypto.subtle.exportKey("spki", ephemeral.publicKey));
    const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: recipient }, ephemeral.privateKey, 256);
    const sharedBytes = new Uint8Array(new ArrayBuffer(shared.byteLength));
    sharedBytes.set(new Uint8Array(shared));
    const wrapKey = await hkdf32(sharedBytes, "infinite-canvas:workspace-wrap:v1", `epoch:${epoch}`);
    const aesKey = await crypto.subtle.importKey("raw", wrapKey, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const iv = randomBytesWeb(12);
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(`workspace-key:v1:${epoch}`) }, aesKey, workspaceKey));
    const out = new Uint8Array(new ArrayBuffer(2 + epk.byteLength + iv.byteLength + cipher.byteLength));
    new DataView(out.buffer).setUint16(0, epk.byteLength, false);
    out.set(epk, 2);
    out.set(iv, 2 + epk.byteLength);
    out.set(cipher, 2 + epk.byteLength + iv.byteLength);
    return toBase64Url(out);
}

/** 使用账号私钥解开工作区某代际的密钥封套。 */
export async function unwrapWorkspaceKey(privateKey: CryptoKey, wrappedKeyB64: string, epoch: number): Promise<Uint8Array<ArrayBuffer>> {
    const raw = fromBase64Url(wrappedKeyB64);
    if (raw.byteLength < 32) throw new Error("工作区密钥封套格式无效。");
    const epkLen = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint16(0, false);
    if (raw.byteLength < 2 + epkLen + 28) throw new Error("工作区密钥封套长度无效。");
    const epk = await crypto.subtle.importKey("spki", raw.subarray(2, 2 + epkLen), { name: "ECDH", namedCurve: "P-256" }, false, []);
    const iv = raw.subarray(2 + epkLen, 2 + epkLen + 12);
    const cipher = raw.subarray(2 + epkLen + 12);
    const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: epk }, privateKey, 256);
    const sharedBytes = new Uint8Array(new ArrayBuffer(shared.byteLength));
    sharedBytes.set(new Uint8Array(shared));
    const wrapKey = await hkdf32(sharedBytes, "infinite-canvas:workspace-wrap:v1", `epoch:${epoch}`);
    const aesKey = await crypto.subtle.importKey("raw", wrapKey, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(`workspace-key:v1:${epoch}`) }, aesKey, cipher);
    const out = new Uint8Array(new ArrayBuffer(plain.byteLength));
    out.set(new Uint8Array(plain));
    return out;
}

/** 使用仅在客户端保存的 inviteSecret 加密协作区各代际密钥集合。 */
export async function encryptInviteBundle(inviteSecret: string, epochKeys: Map<number, Uint8Array<ArrayBuffer>>): Promise<string> {
    const keys: Record<string, string> = {};
    for (const [epoch, key] of epochKeys) keys[String(epoch)] = toHex(key);
    const wrapKey = await hkdf32(fromBase64Url(inviteSecret), "infinite-canvas:invite-bundle:v1", "workspace-keys");
    const plainBytes = encoder.encode(JSON.stringify({ keys }));
    const plain = new Uint8Array(new ArrayBuffer(plainBytes.byteLength));
    plain.set(plainBytes);
    return aesGcmEncrypt(wrapKey, plain, "invite-bundle:v1");
}

export async function decryptInviteBundle(inviteSecret: string, encryptedBundle: string): Promise<Map<number, Uint8Array<ArrayBuffer>>> {
    const wrapKey = await hkdf32(fromBase64Url(inviteSecret), "infinite-canvas:invite-bundle:v1", "workspace-keys");
    const plain = await aesGcmDecrypt(wrapKey, encryptedBundle, "invite-bundle:v1");
    const parsed = JSON.parse(decoder.decode(plain)) as { keys?: Record<string, string> };
    if (!parsed?.keys || typeof parsed.keys !== "object") throw new Error("协同码密钥包损坏。");
    const result = new Map<number, Uint8Array<ArrayBuffer>>();
    for (const [epochText, hexKey] of Object.entries(parsed.keys)) {
        const epoch = Number(epochText);
        if (!Number.isSafeInteger(epoch) || epoch < 1 || !/^[0-9a-f]{64}$/.test(hexKey)) throw new Error("协同码密钥包内容无效。");
        result.set(epoch, fromHex(hexKey));
    }
    if (!result.size) throw new Error("协同码密钥包为空。");
    return result;
}

export async function deriveWorkspaceSlotKey(workspaceId: string, epoch1Key: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    return hkdf32(epoch1Key, `${workspaceId}:slots`, "infinite-canvas:slots:v1");
}

export async function deriveEpochDataKeys(workspaceId: string, epoch: number, epochKey: Uint8Array<ArrayBuffer>) {
    const [recordKey, mediaKey] = await Promise.all([
        hkdf32(epochKey, `${workspaceId}:${epoch}`, "infinite-canvas:records:v1"),
        hkdf32(epochKey, `${workspaceId}:${epoch}`, "infinite-canvas:assets:v1"),
    ]);
    return { recordKey, mediaKey };
}
