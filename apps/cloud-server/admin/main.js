const $ = (id) => document.getElementById(id);
const platformNames = { web: "Web", android: "Android", harmony: "鸿蒙" };
const channelNames = { stable: "正式", preview: "预览" };
const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const numbers = new Intl.NumberFormat("zh-CN");
const dates = $("date-form").elements;
const releaseForm = $("release-form");
const releaseFields = releaseForm.elements;
const syncForm = $("sync-form");
const syncFields = syncForm.elements;
const MiB = 1024 * 1024;
const GiB = 1024 * 1024 * 1024;
let session;
let usageRequest;
let syncRequest;

function status(target, text, error = false) {
    $(target).textContent = text;
    $(target).toggleAttribute("data-error", error);
}

function element(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
}

function screen(name) {
    for (const item of document.querySelectorAll("[data-screen]")) {
        $(item.dataset.screen).hidden = item.dataset.screen !== name;
        if (item.dataset.screen === name) item.setAttribute("aria-current", "page");
        else item.removeAttribute("aria-current");
    }
    $(`${name}-title`).focus();
}

function logout(message = "") {
    session?.controller.abort();
    session = undefined;
    $("workspace").hidden = true;
    $("platforms").replaceChildren();
    $("usage-rows").replaceChildren();
    $("release-list").replaceChildren();
    $("sync-summary").replaceChildren();
    $("sync-storage-info").textContent = "";
    releaseForm.reset();
    syncForm.reset();
    status("usage-message", "");
    status("release-message", "");
    status("sync-message", "");
    $("login").hidden = false;
    status("login-error", message, true);
    $("token").focus();
}

async function request(path, options = {}, active = session) {
    const response = await fetch(`/v1/admin/${path}`, {
        ...options, cache: "no-store", credentials: "omit", redirect: "error",
        headers: { ...options.headers, Authorization: `Bearer ${active.token}` },
        signal: active.controller.signal,
    });
    if (response.status === 401) {
        if (active === session) logout("管理令牌不正确或已失效。");
        throw new Error("管理令牌不正确或已失效。");
    }
    if (!response.ok) {
        const body = await response.json().catch(() => undefined);
        throw new Error(body?.error ?? `请求失败（${response.status}），请重试。`);
    }
    return response.json();
}

function renderUsage(rows, days) {
    const totals = Object.fromEntries(Object.keys(platformNames).map((name) => [name, 0n]));
    for (const row of rows) totals[row.platform] += BigInt(row.installs);
    $("platforms").replaceChildren(...Object.entries(platformNames).map(([platform, name]) => {
        const card = document.createElement("article");
        card.append(element("h2", name), element("strong", numbers.format(totals[platform])), element("small", days === 1 ? "当日活跃安装" : "每日活跃安装数之和"));
        return card;
    }));
    const body = document.createDocumentFragment();
    for (const row of rows) {
        const line = document.createElement("tr");
        const values = [row.day, platformNames[row.platform], row.version, row.cloudEnabled ? "已启用" : "未启用", numbers.format(BigInt(row.installs))];
        line.append(...values.map((value) => element("td", value)));
        body.append(line);
    }
    $("usage-rows").replaceChildren(body);
    status("usage-message", rows.length ? "" : "所选日期暂无使用记录。");
}

async function loadUsage() {
    const active = session;
    const current = usageRequest = Symbol();
    const { from, through } = Object.fromEntries(new FormData($("date-form")));
    if (from > through) {
        status("usage-message", "结束日期不能早于开始日期。", true);
        return;
    }
    status("usage-message", "正在查询…");
    try {
        const rows = await request(`usage?${new URLSearchParams({ from, through })}`);
        if (session === active && usageRequest === current) renderUsage(rows, from === through ? 1 : 2);
    } catch (error) {
        if (session === active && usageRequest === current) status("usage-message", error.message, true);
    }
}

function updateReleaseFields() {
    const platform = releaseFields.platform.value;
    for (const label of releaseForm.querySelectorAll("[data-platform]")) {
        label.hidden = !label.dataset.platform.split(" ").includes(platform);
        label.querySelector("input").disabled = label.hidden;
    }
    $("release-hint").textContent = {
        web: "先部署新的网站构建，再发布对应的构建标识。",
        android: "使用已签名的 APK。上传后填入直接下载地址与文件 SHA-256。",
        harmony: "先在华为应用市场发布，随后在此更新版本信息。",
    }[platform];
}

function renderReleases(releases) {
    const items = releases.sort((a, b) => Object.keys(platformNames).indexOf(a.platform) - Object.keys(platformNames).indexOf(b.platform) || a.channel.localeCompare(b.channel));
    $("release-list").replaceChildren(...items.map((release) => {
        const button = document.createElement("button");
        button.type = "button";
        const name = document.createElement("span");
        name.append(element("strong", platformNames[release.platform]), element("small", channelNames[release.channel]));
        button.append(name, element("span", `v${release.version}`));
        button.addEventListener("click", () => {
            releaseForm.reset();
            for (const [key, value] of Object.entries(release)) releaseFields.namedItem(key).value = value;
            updateReleaseFields();
            status("release-message", "");
            releaseFields.version.focus();
        });
        return button;
    }));
    if (!items.length) $("release-list").append(element("p", "暂无发布。"));
}

function formatBytes(bytes) {
    if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)} GiB`;
    if (bytes >= MiB) return `${(bytes / MiB).toFixed(1)} MiB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${bytes} B`;
}

function renderSync(data) {
    const { config, storage, usage } = data;
    const cards = [
        ["服务状态", config.enabled ? "已开启" : "已关闭", storage.type === "local" ? "云端本地磁盘存储" : "私有 S3 对象存储"],
        ["全站占用", formatBytes(usage.totalBytes), `上限 ${formatBytes(config.totalBytes)} · 素材 ${numbers.format(usage.assets)} 个`],
        ["活跃工作区", numbers.format(usage.activeWorkspaces), `设备 ${numbers.format(usage.devices)} 台 · 在线 SSE ${numbers.format(usage.sseConnections)}`],
    ];
    $("sync-summary").replaceChildren(...cards.map(([title, value, note]) => {
        const card = document.createElement("article");
        card.append(element("h2", title), element("strong", value), element("small", note));
        return card;
    }));
    $("sync-storage-info").textContent = storage.type === "local"
        ? `当前素材目录：${storage.location}（下载与上传通过云服务自签限时链接传输，受工作区到期时间约束）`
        : `当前 S3 存储位置：${storage.location}`;
    syncFields.enabled.checked = Boolean(config.enabled);
    syncFields.workspaceMiB.value = Math.max(1, Math.round(config.workspaceBytes / MiB));
    syncFields.totalGiB.value = Math.max(1, Math.round(config.totalBytes / GiB));
    syncFields.assetMiB.value = Math.max(1, Math.round(config.assetBytes / MiB));
    syncFields.recordMiB.value = Math.max(1, Math.round(config.recordBytes / MiB));
    syncFields.devices.value = config.devices;
    syncFields.linkMinutes.value = Math.max(1, Math.round(config.linkSeconds / 60));
    syncFields.requestsPerMinute.value = config.requestsPerMinute;
    syncFields.sweepSeconds.value = config.sweepSeconds;
}

async function loadSync() {
    const active = session;
    const current = syncRequest = Symbol();
    try {
        const data = await request("sync", {}, active);
        if (session === active && syncRequest === current) renderSync(data);
    } catch (error) {
        if (session === active && syncRequest === current) status("sync-message", error.message, true);
    }
}

dates.from.value = dates.through.value = day;
updateReleaseFields();
$("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const token = $("token").value.trim();
    if (!token) return;
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    const active = { token, controller: new AbortController() };
    try {
        const releases = await request("releases", {}, active);
        session = active;
        $("token").value = "";
        status("login-error", "");
        $("login").hidden = true;
        $("workspace").hidden = false;
        renderReleases(releases);
        updateReleaseFields();
        screen("usage");
        await Promise.all([loadUsage(), loadSync()]);
    } catch (error) {
        status("login-error", error.message, true);
    } finally {
        button.disabled = false;
    }
});
$("logout").addEventListener("click", () => logout());
for (const button of document.querySelectorAll("[data-screen]")) button.addEventListener("click", () => {
    screen(button.dataset.screen);
    if (button.dataset.screen === "sync" && session) void loadSync();
});
$("sync-refresh").addEventListener("click", () => {
    status("sync-message", "");
    void loadSync();
});
syncForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const payload = {
        enabled: syncFields.enabled.checked,
        workspaceBytes: Number(syncFields.workspaceMiB.value) * MiB,
        totalBytes: Number(syncFields.totalGiB.value) * GiB,
        assetBytes: Number(syncFields.assetMiB.value) * MiB,
        recordBytes: Number(syncFields.recordMiB.value) * MiB,
        devices: Number(syncFields.devices.value),
        linkSeconds: Number(syncFields.linkMinutes.value) * 60,
        requestsPerMinute: Number(syncFields.requestsPerMinute.value),
        sweepSeconds: Number(syncFields.sweepSeconds.value),
    };
    const button = syncForm.querySelector("button[type=submit]");
    const active = session;
    button.disabled = true;
    status("sync-message", "正在保存…");
    try {
        const updated = await request("sync", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        }, active);
        if (session !== active) return;
        renderSync(updated);
        status("sync-message", "配置已保存并立即生效。");
    } catch (error) {
        if (session === active) status("sync-message", error.message, true);
    } finally {
        button.disabled = false;
    }
});
$("date-form").addEventListener("submit", (event) => { event.preventDefault(); void loadUsage(); });
releaseFields.platform.addEventListener("change", updateReleaseFields);
releaseForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const release = Object.fromEntries(new FormData(releaseForm));
    if (release.versionCode) release.versionCode = Number(release.versionCode);
    if (release.sha256) release.sha256 = release.sha256.toLowerCase();
    const button = releaseForm.querySelector("button[type=submit]");
    const active = session;
    button.disabled = true;
    status("release-message", "正在发布…");
    try {
        await request("releases", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(release) }, active);
        if (session !== active) return;
        status("release-message", "已发布。客户端下次检查更新时可读取此版本。");
        const releases = await request("releases", {}, active);
        if (session === active) renderReleases(releases);
    } catch (error) {
        if (session === active) status("release-message", error.message, true);
    } finally {
        button.disabled = false;
    }
});
