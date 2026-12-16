import { randomUUID } from "node:crypto";

const workspaceActions = new Set(["records", "assets", "events", "peers", "uploads", "invites", "members", "clear", "leave"]);
const syncAreas = new Set(["auth", "availability", "invites", "objects"]);

export function cloudLog(level, event, fields = {}) {
    console[level === "info" ? "log" : level](JSON.stringify({ time: new Date().toISOString(), level, event, ...fields }));
}

/** 只记录错误类型和代码，避免上游错误正文携带连接串或签名地址。 */
export function cloudErrorFields(error) {
    const label = (value) => typeof value === "string" && /^[a-z0-9_.-]{1,40}$/i.test(value) ? value : undefined;
    return {
        errorType: label(error?.constructor?.name),
        errorCode: label(error?.code) ?? label(error?.type),
        causeCode: label(error?.cause?.code),
    };
}

export function logCloudSyncRequest(req, res, next) {
    const started = performance.now();
    const requestId = randomUUID();
    const [, area, item, action] = req.path.toLowerCase().split("/");
    let endpoint = "/v1/sync";
    // 限流和跨域检查早于路由匹配，只使用已知路径段标记请求。
    if (area === "workspaces") {
        endpoint += "/workspaces";
        if (item) endpoint += "/:workspaceId";
        if (workspaceActions.has(action)) endpoint += `/${action}`;
    } else if (syncAreas.has(area)) {
        endpoint += `/${area}`;
    }
    res.locals.cloudRequestId = requestId;
    res.setHeader("X-Request-Id", requestId);

    res.once("close", () => {
        if (res.locals.cloudEventStream) return;
        const status = res.headersSent ? res.statusCode : undefined;
        const completed = res.writableFinished;
        if (completed && status < 400 && (area === "availability" || req.method === "OPTIONS")) return;
        const route = typeof req.route?.path === "string" ? req.route.path : endpoint;
        const level = !completed || status >= 400 ? "warn" : "info";
        const peer = action === "peers" && area === "workspaces";
        cloudLog(status >= 500 ? "error" : level, peer ? "[P2P][云同步] 设备或信令请求" : "云端同步请求", {
            ...(peer && { pid: process.pid }),
            requestId,
            method: req.method,
            route: route.startsWith("/v1/sync") ? route : `/v1/sync${route}`,
            status,
            completed,
            ...(!completed && { requestComplete: req.complete, responseEnded: res.writableEnded }),
            durationMs: Math.round(performance.now() - started),
            ...res.locals.cloudRequestDetails,
        });
    });
    next();
}
