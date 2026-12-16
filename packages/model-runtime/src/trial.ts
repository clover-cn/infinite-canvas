import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { trialImagePath } from "@infinite-canvas/shared/trial";
import { builtinCallScripts } from "./call-scripts/builtin.js";
import type { ScriptHost } from "./script.js";

export function trialHost(host: ScriptHost, call: { groupId?: string; scriptId: string; script: string },
    send: (path: string, init: RequestInit) => Promise<Response>): ScriptHost {
    const builtin = builtinCallScripts.find(item => item.id === "openai-image")!;
    const group = call.groupId;
    if (!group || call.scriptId !== builtin.id || call.script !== builtin.source) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    const id = crypto.randomUUID();
    return {
        ...host,
        mapUrl: url => url,
        proxied: () => false,
        request(url, { method, body, signal }) {
            if (method !== "POST") throw new ModelExecutionError("MODEL_CONFIG_MISSING");
            // 登录凭据仅在宿主发往云服务时注入，不进入脚本、代理或调用日志。
            const headers = new Headers({ "X-Canvas-Request-Id": id });
            if (typeof body === "string") headers.set("Content-Type", "application/json");
            return send(trialImagePath(group, url), { method, body, headers, signal, credentials: "omit", redirect: "error" });
        },
    };
}
