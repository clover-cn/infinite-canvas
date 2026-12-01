import { AwsClient } from "aws4fetch";

function positive(env, name, fallback) {
    const value = Number(env[name] || fallback);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`请为 ${name} 配置正整数。`);
    return value;
}

export function syncConfig(env) {
    if (env.CLOUD_SYNC_ENABLED !== "true") return null;
    const endpoint = new URL(env.CLOUD_SYNC_S3_URL ?? "");
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        !env.CLOUD_SYNC_S3_REGION || !env.CLOUD_SYNC_S3_ACCESS_KEY || !env.CLOUD_SYNC_S3_SECRET_KEY) {
        throw new Error("请配置云端协同的 S3 HTTPS 地址、区域和凭据。");
    }
    const prefix = endpoint.href.replace(/\/+$/, "") + "/infinite-canvas-sync/";
    const client = new AwsClient({ service: "s3", region: env.CLOUD_SYNC_S3_REGION,
        accessKeyId: env.CLOUD_SYNC_S3_ACCESS_KEY, secretAccessKey: env.CLOUD_SYNC_S3_SECRET_KEY });
    const linkSeconds = positive(env, "CLOUD_SYNC_LINK_SECONDS");
    if (linkSeconds > 604800) throw new Error("S3 限时链接最多有效 604800 秒。");
    const target = (key) => prefix + key;
    return {
        workspaceBytes: positive(env, "CLOUD_SYNC_WORKSPACE_BYTES", 1073741824),
        totalBytes: positive(env, "CLOUD_SYNC_TOTAL_BYTES"),
        assetBytes: positive(env, "CLOUD_SYNC_ASSET_BYTES", 209715200),
        devices: positive(env, "CLOUD_SYNC_DEVICES", 5),
        requests: positive(env, "CLOUD_SYNC_REQUESTS_PER_MINUTE"),
        recordBytes: positive(env, "CLOUD_SYNC_RECORD_BYTES"),
        linkSeconds,
        sweepSeconds: positive(env, "CLOUD_SYNC_SWEEP_SECONDS"),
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
            const response = await client.fetch(target(key), { method: "PUT", body: "", redirect: "error",
                headers: { "content-length": "0", "x-amz-tagging": "canvas-expired=true" } });
            await response.body?.cancel();
            if (!response.ok) throw new Error("无法清空对象存储文件。");
        },
    };
}
