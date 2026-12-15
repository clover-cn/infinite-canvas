import "reflect-metadata";
import { createHash, randomBytes, randomUUID, webcrypto, X509Certificate } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import type { RequestHandler, Response } from "express";
import { ExtendedKeyUsageExtension, ExtendedKeyUsage, SubjectAlternativeNameExtension, X509CertificateGenerator } from "@peculiar/x509";
import QRCode from "qrcode";
import type { FsStorage } from "../storage/fs-storage.js";

type PairedDevice = { id: string; name: string; origin?: string };
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

// 基于全平台通用的虚拟网卡 MAC（全零 TUN 与常见虚拟机 IEEE OUI）及系统虚拟网卡前缀排序，不依赖个人软件名，也不删除候选项。
const virtualMacPattern = /^(?:00:00:00:00:00:00|00:15:5d:|00:50:56:|00:0c:29:|00:05:69:|08:00:27:|0a:00:27:|52:54:00:)/i;
const systemVirtualNamePattern = /^(?:vethernet\b|docker\d*$|veth|br-[0-9a-f]+$|vmnet\d*$|vboxnet\d*$|utun\d*$|tun\d*$|tap\d*$)/i;

function isLikelyVirtual(name: string, mac?: string) {
    return Boolean(mac && virtualMacPattern.test(mac)) || systemVirtualNamePattern.test(name.trim());
}

function lanAddressRank(address: string, virtual: boolean) {
    const subnet = address.startsWith("192.168.") ? 0 : address.startsWith("10.") ? 1 : 2;
    const hostGatewayPenalty = address.endsWith(".1") ? 1 : 0;
    return (virtual ? 10 : 0) + subnet * 2 + hostGatewayPenalty;
}

/** 返回所有私网 IPv4 网卡并按物理局域网优先排序（192.168 > 10 > 172，虚拟/TUN 网卡靠后）。 */
export function lanInterfaces() {
    const seen = new Set<string>();
    const entries = Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
        (addresses ?? [])
            .filter(({ address, family, internal }) => !internal && family === "IPv4" && /^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(address))
            .map(({ address, mac }) => ({ address, name, rank: lanAddressRank(address, isLikelyVirtual(name, mac)) })),
    );
    return entries
        .sort((a, b) => a.rank - b.rank)
        .filter(({ address }) => {
            if (seen.has(address)) return false;
            seen.add(address);
            return true;
        })
        .map(({ address, name }) => ({ address, name }));
}

export function lanAddresses() {
    return lanInterfaces().map(({ address }) => address);
}

export async function lanCertificate(directory: string, address: string) {
    const target = path.join(directory, "private", "lan", address + ".json");
    try {
        const saved = JSON.parse(await readFile(target, "utf8")) as { cert: string; key: string };
        const certificate = new X509Certificate(saved.cert);
        if (certificate.checkIP(address) && Date.parse(certificate.validTo) > Date.now()) return saved;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
    const keys = await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
    const certificate = await X509CertificateGenerator.createSelfSigned({
        name: "CN=" + address,
        keys,
        signingAlgorithm: algorithm,
        extensions: [new SubjectAlternativeNameExtension([{ type: "ip", value: address }]), new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth])],
    }, webcrypto as unknown as Crypto);
    const keyBytes = await webcrypto.subtle.exportKey("pkcs8", keys.privateKey);
    const pair = { cert: certificate.toString("pem"), key: "-----BEGIN PRIVATE KEY-----\n" + Buffer.from(keyBytes).toString("base64") + "\n-----END PRIVATE KEY-----\n" };
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, JSON.stringify(pair), { mode: 0o600 });
    return pair;
}

export class LanAccess {
    private code = "";
    private captureId?: string;
    private devices = new Map<string, PairedDevice & { streams: Set<Response> }>();
    readonly fingerprint: string;

    constructor(readonly origin: string, cert: string, private storage: FsStorage, private purpose: "sync" | "capture" = "sync") {
        this.fingerprint = createHash("sha256").update(new X509Certificate(cert).raw).digest("hex");
    }

    private get deviceKey() { return "lan-" + this.purpose + "-" + this.fingerprint; }

    async restoreDevices() {
        const saved = (await this.storage.read<[string, PairedDevice][]>("privateConfig", this.deviceKey))?.value ?? [];
        this.devices = new Map(saved.map(([hash, device]) => [hash, { ...device, streams: new Set() }]));
    }

    private saveDevices() {
        return this.storage.save("privateConfig", this.deviceKey, [...this.devices].map(([hash, { id, name, origin }]) => [hash, { id, name, origin }]), "lan");
    }

    cancelPairing() { this.code = ""; this.captureId = undefined; }

    async pairing() {
        const info = { ...(this.purpose === "capture" ? { type: "capture" } : {}), address: this.origin, code: this.code = randomBytes(16).toString("hex"), fingerprint: this.fingerprint };
        // 同一次扫码的云端和局域网授权共用设备标识，凭据仍分别生成。
        if (this.purpose === "capture") this.captureId = randomUUID();
        return { ...info, captureId: this.captureId, qr: await QRCode.toDataURL(JSON.stringify(info)) };
    }

    list() {
        return [...this.devices.values()].map(({ id, name }) => ({ id, name }));
    }

    async revoke(id: string) {
        for (const [hash, device] of this.devices) {
            if (device.id !== id) continue;
            this.devices.delete(hash);
            for (const stream of device.streams) stream.end();
            await this.saveDevices();
            return;
        }
    }

    close() {
        for (const device of this.devices.values()) for (const stream of device.streams) stream.end();
        this.code = "";
    }

    syncDevice(req: IncomingMessage) {
        const token = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
        const device = token && this.devices.get(digest(token));
        return device && device.origin === req.headers.origin ? device : undefined;
    }

    syncPair: RequestHandler = async (req, res) => {
        const { code, name } = req.body ?? {};
        if (!this.code || code !== this.code) return void res.sendStatus(403);
        const id = this.captureId?.replaceAll("-", "") ?? randomBytes(16).toString("hex");
        this.cancelPairing();
        const token = randomBytes(32).toString("hex");
        this.devices.set(digest(token), { id, name: typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : "工作台", origin: req.headers.origin, streams: new Set() });
        await this.saveDevices();
        res.json({ id, token, workspace: this.fingerprint });
    };

    guard: RequestHandler = (req, res, next) => {
        res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "frame-ancestors 'none'; object-src 'none'; base-uri 'none'" });
        if (req.headers.host !== new URL(this.origin).host) return void res.sendStatus(403);
        const root = "/api/lan/" + this.purpose;
        if (req.path.startsWith(root + "/")) {
            const origin = req.headers.origin;
            if (origin) {
                const validOrigin = /^https:\/\/[^\s/]+$/.test(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
                if (!validOrigin) return void res.sendStatus(403);
                res.vary("Origin");
                res.set({ "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET,HEAD,PUT,POST,OPTIONS",
                    "Access-Control-Allow-Headers": "authorization,content-type,x-canvas-client-id",
                    "Access-Control-Allow-Private-Network": "true" });
                if (req.method === "OPTIONS") return void res.sendStatus(204);
            }
            if (req.path === root + "/pair" && req.method === "POST" || this.syncDevice(req)) return next();
            return void res.sendStatus(401);
        }
        if (req.path === "/" && (req.method === "GET" || req.method === "HEAD")) {
            return void res.type("text").send("局域网同步服务已启用。请在设备上的工作台打开「局域网同步」完成配对。");
        }
        res.sendStatus(404);
    };
}
