import { lookup } from "node:dns";
import https from "node:https";
import ipaddr from "ipaddr.js";

export class PromptError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

export function publicPromptUrl(value) {
    let url;
    try { url = new URL(value); } catch { throw new PromptError("请输入有效的公开 HTTPS 地址。"); }
    if (url.protocol !== "https:" || url.username || url.password || url.port || ipaddr.isValid(url.hostname.replace(/^\[|\]$/g, ""))) {
        throw new PromptError("请输入使用标准端口的公开 HTTPS 域名地址。");
    }
    url.hash = "";
    return url;
}

const globalIpv6 = ipaddr.parseCIDR("2000::/3");

function lookupPublic(hostname, options, done) {
    lookup(hostname, { all: true, family: options.family }, (error, addresses) => {
        if (error) return done(error);
        const publicAddresses = addresses.filter(({ address }) => {
            const ip = ipaddr.parse(address);
            return ip.range() === "unicast" && (ip.kind() === "ipv4" || ip.match(globalIpv6));
        });
        if (!publicAddresses.length || publicAddresses.length !== addresses.length) return done(new PromptError("上游地址解析到非公网地址。"));
        if (options.all) return done(null, publicAddresses);
        const [address] = publicAddresses;
        done(null, address.address, address.family);
    });
}

export async function downloadPromptResource(address, maxBytes, image = false, cancellation) {
    let url = publicPromptUrl(address);
    if (image && url.hostname === "github.com" && /^\/[^/]+\/[^/]+\/blob\//.test(url.pathname)) url.searchParams.set("raw", "true");
    const timeout = AbortSignal.timeout(60_000);
    const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
    const visited = new Set();
    try {
        for (;;) {
            if (visited.has(url.href)) throw new PromptError("上游地址循环重定向。");
            visited.add(url.href);
            // 使用本次检查过的解析结果建立 TLS 连接，每次重定向重新检查。
            const response = await new Promise((resolve, reject) => {
                const request = https.get(url, { agent: false, lookup: lookupPublic, signal }, resolve);
                request.once("error", reject);
            });
            const { statusCode, headers } = response;
            if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
                response.destroy();
                url = publicPromptUrl(new URL(headers.location, url));
                continue;
            }
            if (statusCode !== 200) {
                response.destroy();
                throw new PromptError(`上游返回 HTTP ${statusCode}。`);
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of response) {
                size += chunk.length;
                if (size > maxBytes) throw new PromptError(`文件超过 ${maxBytes / 1024 ** 2} MiB。`, 413);
                chunks.push(chunk);
            }
            return { bytes: Buffer.concat(chunks, size), url: url.href };
        }
    } catch (error) {
        if (error instanceof PromptError) throw error;
        throw new PromptError(timeout.aborted ? "上游请求超过 60 秒。" : "无法下载上游内容，请检查地址和网络。");
    }
}
