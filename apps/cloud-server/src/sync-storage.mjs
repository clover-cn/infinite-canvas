import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { AwsClient } from "aws4fetch";
import { cloudErrorFields, cloudLog } from "./logger.mjs";

const serverRoot = fileURLToPath(new URL("../", import.meta.url));
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const epochPattern = /^[1-9]\d*$/;
const signaturePattern = /^[0-9a-f]{64}$/;

function resolvePublicOrigin(env, req) {
    if (env.CLOUD_PUBLIC_URL) {
        const url = new URL(env.CLOUD_PUBLIC_URL);
        if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) {
            throw new Error("CLOUD_PUBLIC_URL 格式无效。");
        }
        return url.href.replace(/\/+$/, "");
    }
    const host = req?.get("host");
    if (!host) throw new Error("无法确定云服务对外访问地址，请配置 CLOUD_PUBLIC_URL。");
    return `${req.protocol}://${host}`;
}

function signObjectUrl(secret, method, key, exp, size) {
    const payload = `${method}\n${key}\n${exp}\n${size ?? ""}`;
    return createHmac("sha256", secret).update(`cloud-sync-object:${payload}`).digest("hex");
}

function verifyObjectSignature(secret, method, key, exp, size, sig) {
    if (!signaturePattern.test(sig)) return false;
    const expected = Buffer.from(signObjectUrl(secret, method, key, exp, size), "hex");
    const actual = Buffer.from(sig, "hex");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** 创建云端协同素材存储后端：未配置 S3 时默认使用云端本地磁盘存储与自签限时链接。 */
export function createSyncStorage(env, secret) {
    if (env.CLOUD_SYNC_S3_URL) {
        const endpoint = new URL(env.CLOUD_SYNC_S3_URL);
        if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
            !env.CLOUD_SYNC_S3_REGION || !env.CLOUD_SYNC_S3_ACCESS_KEY || !env.CLOUD_SYNC_S3_SECRET_KEY) {
            throw new Error("请配置完整的云端协同 S3 HTTPS 地址、区域和凭据，或留空以使用本地磁盘存储。");
        }
        const prefix = endpoint.href.replace(/\/+$/, "") + "/infinite-canvas-sync/";
        const client = new AwsClient({
            service: "s3",
            region: env.CLOUD_SYNC_S3_REGION,
            accessKeyId: env.CLOUD_SYNC_S3_ACCESS_KEY,
            secretAccessKey: env.CLOUD_SYNC_S3_SECRET_KEY,
        });
        const target = (key) => prefix + key;
        return {
            type: "s3",
            location: endpoint.origin + endpoint.pathname.replace(/\/+$/, ""),
            async initialize() {},
            mountRoutes() {},
            async link(key, method, seconds, size) {
                const url = new URL(target(key));
                url.searchParams.set("X-Amz-Expires", String(seconds));
                const headers = method === "PUT" ? { "content-length": String(size), "if-none-match": "*" } : undefined;
                const signed = await client.sign(url, { method, headers, aws: { signQuery: true, allHeaders: true } });
                return signed.url;
            },
            async size(key) {
                const response = await client.fetch(target(key), { method: "HEAD", redirect: "error" });
                if (response.status === 404) return null;
                if (!response.ok) throw new Error("无法核对对象存储文件。");
                return response.headers.get("content-length");
            },
            async remove(key) {
                // 零字节标记挡住在限时链接到期前已开始、尚未完成的条件上传。
                const response = await client.fetch(target(key), {
                    method: "PUT",
                    body: "",
                    redirect: "error",
                    headers: { "content-length": "0", "x-amz-tagging": "canvas-expired=true" },
                });
                await response.body?.cancel();
                if (!response.ok) throw new Error("无法清空对象存储文件。");
            },
        };
    }

    const baseDir = path.resolve(serverRoot, env.CLOUD_SYNC_STORAGE_DIR || "data/sync");
    const objectFile = (key) => {
        const [workspace, epoch, id, extra] = key.split("/");
        if (extra !== undefined || !uuidPattern.test(workspace) || !epochPattern.test(epoch) || !uuidPattern.test(id)) {
            throw new Error("非法的素材对象路径。");
        }
        return path.join(baseDir, workspace, epoch, id);
    };

    return {
        type: "local",
        location: baseDir,
        async initialize() {
            await mkdir(baseDir, { recursive: true, mode: 0o700 });
        },
        async link(key, method, seconds, size, req) {
            const origin = resolvePublicOrigin(env, req);
            const exp = Math.floor(Date.now() / 1000) + seconds;
            const sig = signObjectUrl(secret, method, key, exp, size);
            const url = new URL(`${origin}/v1/sync/objects/${key}`);
            url.searchParams.set("exp", String(exp));
            if (method === "PUT") url.searchParams.set("size", String(size));
            url.searchParams.set("sig", sig);
            return url.href;
        },
        async size(key) {
            try {
                const info = await stat(objectFile(key));
                return info.isFile() ? String(info.size) : null;
            } catch (error) {
                if (error?.code === "ENOENT") return null;
                throw error;
            }
        },
        async remove(key) {
            const target = objectFile(key);
            await rm(target, { force: true });
            // 清理已清空的代际与工作区目录，不阻塞主流程。
            await rm(path.dirname(target), { recursive: false }).catch(() => {});
            await rm(path.dirname(path.dirname(target)), { recursive: false }).catch(() => {});
        },
        mountRoutes(app, { pool, settings, transact }) {
            let activeTransfers = 0;
            const transfersByObject = new Map();

            function trackTransfer(res, key, expectedBytes, readBytes) {
                if (res.destroyed) return;
                const objectTransfersAtStart = (transfersByObject.get(key) ?? 0) + 1;
                transfersByObject.set(key, objectTransfersAtStart);
                const activeTransfersAtStart = ++activeTransfers;
                const objectTraceId = createHmac("sha256", secret).update(`cloud-sync-log:${key}`).digest("hex").slice(0, 24);
                // 请求日志在响应关闭时读取字节数，包含未写完响应时读到的进度。
                res.locals.cloudRequestDetails = {
                    objectTraceId,
                    expectedBytes,
                    get sourceBytesRead() { return readBytes(); },
                    activeTransfersAtStart,
                    objectTransfersAtStart,
                    get activeTransfersAtClose() { return activeTransfers; },
                    get objectTransfersAtClose() { return transfersByObject.get(key); },
                };
                res.once("close", () => {
                    activeTransfers--;
                    const remaining = transfersByObject.get(key) - 1;
                    if (remaining) transfersByObject.set(key, remaining);
                    else transfersByObject.delete(key);
                });
            }

            const parseParams = (req) => {
                const { workspace, epoch, id } = req.params;
                if (!uuidPattern.test(workspace) || !epochPattern.test(epoch) || !uuidPattern.test(id)) return null;
                const exp = Number(req.query.exp);
                const sig = typeof req.query.sig === "string" ? req.query.sig : "";
                if (!Number.isSafeInteger(exp) || exp < 1) return null;
                return { workspace, epoch: Number(epoch), id, key: `${workspace}/${epoch}/${id}`, exp, sig };
            };

            app.get("/v1/sync/objects/:workspace/:epoch/:id", async (req, res) => {
                if (!settings.get().enabled) return void res.status(503).json({ error: "云端协同已暂停，修改已保存到本机。" });
                const parsed = parseParams(req);
                if (!parsed || !verifyObjectSignature(secret, "GET", parsed.key, parsed.exp, undefined, parsed.sig)) {
                    return void res.status(403).json({ error: "素材下载链接无效。" });
                }
                if (parsed.exp < Math.floor(Date.now() / 1000)) {
                    return void res.status(403).json({ error: "素材下载链接已过期，请重试。" });
                }
                const { rows } = await pool.query(
                    `SELECT a.id FROM cloud_workspace_assets a
                     JOIN cloud_workspaces w ON w.id = a.workspace_id
                     WHERE a.id = $1 AND a.storage_workspace_id = $2 AND a.epoch = $3
                       AND a.ready AND NOT a.obsolete`,
                    [parsed.id, parsed.workspace, parsed.epoch],
                );
                if (!rows.length) return void res.status(404).json({ error: "云端素材不存在或已被清理。" });
                const file = objectFile(parsed.key);
                let info;
                try { info = await stat(file); }
                catch (error) {
                    if (error?.code === "ENOENT") return void res.status(404).json({ error: "云端素材不存在。" });
                    throw error;
                }
                res.set({
                    "Content-Type": "application/octet-stream",
                    "Content-Length": String(info.size),
                    "Cache-Control": "private, no-store",
                    "X-Content-Type-Options": "nosniff",
                });
                res.append("Access-Control-Expose-Headers", "X-Request-Id");
                const source = createReadStream(file);
                trackTransfer(res, parsed.key, info.size, () => source.bytesRead);
                try {
                    await pipeline(source, res);
                } catch (error) {
                    cloudLog("warn", "云端素材传输异常", {
                        requestId: res.locals.cloudRequestId,
                        method: "GET",
                        ...cloudErrorFields(error),
                    });
                    if (!res.destroyed && !res.writableEnded) throw error;
                }
            });

            app.put("/v1/sync/objects/:workspace/:epoch/:id", async (req, res) => {
                if (!settings.get().enabled) return void res.status(503).json({ error: "云端协同已暂停，修改已保存到本机。" });
                const parsed = parseParams(req);
                const expectedSize = Number(req.query.size);
                if (!parsed || !Number.isSafeInteger(expectedSize) || expectedSize < 1 ||
                    !verifyObjectSignature(secret, "PUT", parsed.key, parsed.exp, expectedSize, parsed.sig)) {
                    return void res.status(403).json({ error: "素材上传链接无效。" });
                }
                if (parsed.exp < Math.floor(Date.now() / 1000)) {
                    return void res.status(403).json({ error: "素材上传链接已过期，请重试。" });
                }
                const declared = req.get("content-length");
                if (declared !== undefined && Number(declared) !== expectedSize) {
                    return void res.status(400).json({ error: "上传素材大小与签名不符。" });
                }
                const activeAsset = async (db) => {
                    const { rows } = await (db ?? pool).query(
                        `SELECT a.ready FROM cloud_workspace_assets a
                         JOIN cloud_workspaces w ON w.id = a.workspace_id
                         WHERE a.id = $1 AND a.storage_workspace_id = $2 AND a.epoch = $3
                           AND NOT a.obsolete AND a.lease_until > clock_timestamp()
                         ${db ? "FOR UPDATE OF a" : ""}`,
                        [parsed.id, parsed.workspace, parsed.epoch],
                    );
                    return rows[0] ?? null;
                };
                const before = await activeAsset();
                if (!before) return void res.status(410).json({ error: "素材上传凭证已失效。" });
                const target = objectFile(parsed.key);
                const targetExists = () => stat(target).then(() => true, (error) => {
                    if (error.code === "ENOENT") return false;
                    throw error;
                });
                if (before.ready || await targetExists()) return void res.sendStatus(412);

                await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
                const temp = `${target}.${randomUUID()}.tmp`;
                let received = 0;
                const limiter = new Transform({
                    transform(chunk, _encoding, callback) {
                        received += chunk.byteLength;
                        if (received > expectedSize) {
                            callback(Object.assign(new Error("上传素材超出预期大小。"), { status: 413 }));
                            return;
                        }
                        callback(null, chunk);
                    },
                });
                trackTransfer(res, parsed.key, expectedSize, () => received);
                try {
                    await pipeline(req, limiter, createWriteStream(temp, { mode: 0o600 }));
                    if (received !== expectedSize) {
                        await rm(temp, { force: true });
                        return void res.status(400).json({ error: "上传素材不完整。" });
                    }
                    // 仅在发布时锁定这份租约，避免并发上传相互覆盖，也让清理与落盘互斥。
                    const status = await transact(pool, async (db) => {
                        const after = await activeAsset(db);
                        if (!after) return 410;
                        if (after.ready || await targetExists()) return 412;
                        await rename(temp, target);
                        return 200;
                    });
                    if (status !== 200) await rm(temp, { force: true });
                    if (status === 410) return void res.status(410).json({ error: "素材上传凭证已失效。" });
                    res.sendStatus(status);
                } catch (error) {
                    cloudLog("warn", "云端素材传输异常", {
                        requestId: res.locals.cloudRequestId,
                        method: "PUT",
                        ...cloudErrorFields(error),
                    });
                    await rm(temp, { force: true }).catch(() => {});
                    if (error?.status === 413) return void res.status(413).json({ error: error.message });
                    if (req.aborted || res.destroyed) return;
                    throw error;
                }
            });
        },
    };
}
