import { setupAnnouncementAdmin } from "./announcement.js";
import { setupCallScriptsAdmin } from "./call-scripts.js";
import { setupFeedbackAdmin } from "./feedback.js";
import { setupPromptAdmin } from "./prompts.js";
import { setupUsersAdmin } from "./users.js";
import { setupPools } from "./pools.js";

const $ = (id) => document.getElementById(id);
const platformNames = { web: "Web", android: "Android", harmony: "鸿蒙", cli: "CLI", desktop: "桌面版" };
const channelNames = { stable: "正式", preview: "预览" };
const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const numbers = new Intl.NumberFormat("zh-CN");
const dates = $("date-form").elements;
const releaseForm = $("release-form");
const releaseFields = releaseForm.elements;
const syncForm = $("sync-form");
const syncFields = syncForm.elements;
const pluginUpload = $("plugin-upload");
const MiB = 1024 * 1024;
const GiB = 1024 * 1024 * 1024;
let session;
let usageRequest;
let releaseRequest;
let syncRequest;
let pluginRequest;
let currentReleases = [];
let observedBuilds = [];
const pendingPluginVisibility = new Set();
const pendingPluginVersion = new Set();
const announcementAdmin = setupAnnouncementAdmin(request, () => session);
const callScriptsAdmin = setupCallScriptsAdmin(request, () => session);
const feedbackAdmin = setupFeedbackAdmin(request, () => session);
const promptAdmin = setupPromptAdmin(request, () => session);
const usersAdmin = setupUsersAdmin(request, () => session);
const poolsAdmin = setupPools(request, () => session);

function status(target, text, error = false) {
    $(target).textContent = text;
    $(target).toggleAttribute("data-error", error);
}

function element(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
}

const navToggle = $("admin-nav-toggle");
const sidebar = navToggle.closest(".sidebar");
const compactNav = window.matchMedia("(max-width: 760px)");
function setNavOpen(open) {
    sidebar.toggleAttribute("data-open", open);
    navToggle.setAttribute("aria-expanded", String(open));
}
navToggle.addEventListener("click", () => setNavOpen(!sidebar.hasAttribute("data-open")));
sidebar.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && compactNav.matches && sidebar.hasAttribute("data-open")) {
        setNavOpen(false);
        navToggle.focus();
    }
});
compactNav.addEventListener("change", () => {
    if (compactNav.matches && sidebar.contains(document.activeElement)) navToggle.focus();
    else if (!compactNav.matches && document.activeElement === navToggle) sidebar.querySelector('[aria-current="page"]')?.focus();
    setNavOpen(false);
});

function screen(name) {
    setNavOpen(false);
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
    announcementAdmin.reset();
    callScriptsAdmin.reset();
    feedbackAdmin.reset();
    promptAdmin.reset();
    usersAdmin.reset();
    poolsAdmin.reset();
    $("workspace").hidden = true;
    $("platforms").replaceChildren();
    $("usage-rows").replaceChildren();
    $("release-list").replaceChildren();
    $("observed-build-list").replaceChildren();
    $("release-reference").replaceChildren();
    currentReleases = [];
    observedBuilds = [];
    $("sync-summary").replaceChildren();
    $("sync-storage-info").textContent = "";
    releaseForm.reset();
    syncForm.reset();
    pluginUpload.reset();
    $("plugin-rows").replaceChildren();
    $("plugin-index-url").value = "";
    status("plugins-status", "");
    status("plugin-list-message", "");
    status("plugin-visibility-message", "");
    status("plugin-upload-message", "");
    status("usage-message", "");
    status("release-message", "");
    status("sync-message", "");
    $("login").hidden = false;
    status("login-error", message, true);
    $("token").focus();
}

async function request(path, options = {}, active = session, responseType = "json") {
    const response = await fetch(`/v1/admin/${path}`, {
        ...options, cache: "no-store", credentials: "omit", redirect: "error",
        headers: { ...options.headers, Authorization: `Bearer ${active.token}` },
        signal: options.signal ? AbortSignal.any([options.signal, active.controller.signal]) : active.controller.signal,
    });
    if (response.status === 401) {
        if (active === session) logout("管理令牌不正确或已失效。");
        throw new Error("管理令牌不正确或已失效。");
    }
    if (!response.ok) {
        const body = await response.json().catch(() => undefined);
        throw new Error(body?.error ?? `请求失败（${response.status}），请重试。`);
    }
    return responseType === "blob" ? response.blob() : response.json();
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

function releaseIdentifierText(item) {
    if (item.platform === "web") return item.buildId ? `构建标识：${item.buildId}` : "构建标识：未上报";
    if (item.platform === "android" || item.platform === "harmony") return item.versionCode ? `版本代码：${item.versionCode}` : "版本代码：未上报";
    if (item.downloadUrl) return "已设下载链接";
    return "";
}

function findCurrentRelease(platform, channel) {
    return currentReleases.find((item) => item.platform === platform && item.channel === channel);
}

function findLatestObservedBuild(platform, channel) {
    return observedBuilds.find((item) => item.platform === platform && item.channel === channel)
        ?? observedBuilds.find((item) => item.platform === platform && !item.channel);
}

function fillReleaseForm(release) {
    releaseForm.reset();
    for (const [key, value] of Object.entries(release)) {
        const field = releaseFields.namedItem(key);
        if (field && value !== undefined && value !== null) field.value = value;
    }
    updateReleaseFields();
}

function applyObservedBuild(item) {
    const channel = item.channel || releaseFields.channel.value || "stable";
    const existing = findCurrentRelease(item.platform, channel);
    if (existing) fillReleaseForm(existing);
    else {
        releaseForm.reset();
        releaseFields.platform.value = item.platform;
        releaseFields.channel.value = channel;
        updateReleaseFields();
    }
    releaseFields.version.value = item.version;
    if (item.platform === "web" && item.buildId) releaseFields.buildId.value = item.buildId;
    if ((item.platform === "android" || item.platform === "harmony") && item.versionCode) releaseFields.versionCode.value = item.versionCode;
    updateReleaseReference();
    status("release-message", "已填入线上实测版本与标识，请核对更新说明后发布。");
    (item.platform === "web" ? releaseFields.buildId : item.platform === "android" || item.platform === "harmony" ? releaseFields.versionCode : releaseFields.version).focus();
}

function updateReleaseReference() {
    const container = $("release-reference");
    if (!container) return;
    const platform = releaseFields.platform.value;
    const channel = releaseFields.channel.value;
    const published = findCurrentRelease(platform, channel);
    const observed = findLatestObservedBuild(platform, channel);
    $("release-withdraw").hidden = !published;

    const rows = [];
    const publishedRow = document.createElement("div");
    publishedRow.className = "release-reference-row";
    if (published) {
        const ident = releaseIdentifierText(published);
        publishedRow.append(element("span", `当前已发布：v${published.version}${ident ? ` · ${ident}` : ""}`));
    } else {
        publishedRow.append(element("span", `当前已发布：${platformNames[platform]}（${channelNames[channel]}）尚未发布`));
    }
    rows.push(publishedRow);

    if (observed) {
        const observedRow = document.createElement("div");
        observedRow.className = "release-reference-row";
        const ident = releaseIdentifierText(observed);
        const seenAt = observed.lastSeenAt ? new Date(observed.lastSeenAt).toLocaleString("zh-CN") : "";
        const mismatch = Boolean(
            published && (
                (platform === "web" && observed.buildId && published.buildId !== observed.buildId)
                || ((platform === "android" || platform === "harmony") && observed.versionCode && published.versionCode !== observed.versionCode)
            ),
        );
        const summary = element(
            "span",
            `线上实测运行：v${observed.version}${ident ? ` · ${ident}` : ""}${seenAt ? `（${seenAt}）` : ""}${mismatch ? " · 与当前发布不一致" : ""}`,
        );
        if (mismatch) summary.dataset.mismatch = "true";
        const apply = element("button", "填入线上标识");
        apply.type = "button";
        apply.className = "secondary release-reference-btn";
        apply.addEventListener("click", () => applyObservedBuild({ ...observed, channel: observed.channel || channel }));
        observedRow.append(summary, apply);
        rows.push(observedRow);
    }

    container.replaceChildren(...rows);
}

function updateReleaseFields() {
    const platform = releaseFields.platform.value;
    for (const label of releaseForm.querySelectorAll("[data-platform]")) {
        label.hidden = !label.dataset.platform.split(" ").includes(platform);
        label.querySelector("input").disabled = label.hidden;
    }
    $("release-hint").textContent = {
        web: "先部署新的网站构建，再发布对应的构建标识（须与线上 VITE_CLOUD_WEB_BUILD_ID 一致，否则页面会一直提示刷新）。",
        android: "使用已签名的 APK。上传后填入直接下载地址、文件 SHA-256 及高于当前发布的版本代码。",
        harmony: "先在华为应用市场发布，随后在此更新版本号与对应版本代码。",
        cli: "发布新版 CLI 后填写版本号与更新说明，可选填发布页或升级文档链接。",
        desktop: "发布桌面版安装包后填写版本号与更新说明，可选填 HTTPS 下载地址或发布页。",
    }[platform];
    updateReleaseReference();
}

function renderReleases(releases) {
    currentReleases = [...releases].sort((a, b) => Object.keys(platformNames).indexOf(a.platform) - Object.keys(platformNames).indexOf(b.platform) || a.channel.localeCompare(b.channel));
    $("release-list").replaceChildren(...currentReleases.map((release) => {
        const button = document.createElement("button");
        button.type = "button";
        const name = document.createElement("span");
        name.append(element("strong", platformNames[release.platform]), element("small", channelNames[release.channel]));
        const versionBox = document.createElement("span");
        versionBox.className = "release-version-meta";
        versionBox.append(element("strong", `v${release.version}`));
        const ident = releaseIdentifierText(release);
        if (ident) versionBox.append(element("small", ident));
        button.append(name, versionBox);
        button.addEventListener("click", () => {
            fillReleaseForm(release);
            status("release-message", "");
            releaseFields.version.focus();
        });
        return button;
    }));
    if (!currentReleases.length) $("release-list").append(element("p", "暂无发布。"));
    updateReleaseReference();
}

function renderObservedBuilds(builds) {
    observedBuilds = Array.isArray(builds) ? builds : [];
    const container = $("observed-build-list");
    if (!observedBuilds.length) {
        container.replaceChildren(element("p", "暂无客户端上报的实测构建记录，等待客户端连接此云服务后自动展示。"));
        updateReleaseReference();
        return;
    }
    container.replaceChildren(...observedBuilds.map((item) => {
        const row = document.createElement("div");
        row.className = "observed-build-row";
        const info = document.createElement("div");
        info.className = "observed-build-info";
        const channelText = item.channel ? ` · ${channelNames[item.channel] ?? item.channel}` : "";
        info.append(element("strong", `${platformNames[item.platform] ?? item.platform}${channelText} · v${item.version}`));
        const details = [releaseIdentifierText(item), item.lastSeenAt ? new Date(item.lastSeenAt).toLocaleString("zh-CN") : ""].filter(Boolean).join(" · ");
        if (details) info.append(element("small", details));
        const button = element("button", "填入");
        button.type = "button";
        button.className = "secondary";
        button.addEventListener("click", () => applyObservedBuild(item));
        row.append(info, button);
        return row;
    }));
    updateReleaseReference();
}

async function loadReleases() {
    const active = session;
    if (!active) return;
    const current = releaseRequest = Symbol();
    try {
        const [releases, builds] = await Promise.all([
            request("releases", {}, active),
            request("observed-builds", {}, active),
        ]);
        if (session === active && releaseRequest === current) {
            renderReleases(releases);
            renderObservedBuilds(builds);
        }
    } catch (error) {
        if (session === active && releaseRequest === current) status("release-message", error.message, true);
    }
}

function formatBytes(bytes) {
    if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)} GB`;
    if (bytes >= MiB) return `${(bytes / MiB).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${bytes} B`;
}

function renderSync(data) {
    const { config, storage, usage } = data;
    const cards = [
        ["服务状态", config.enabled ? "已开启" : "已关闭", `注册${config.registrationEnabled ? "已开放" : "已关闭"} · ${storage.type === "local" ? "本地磁盘" : "私有 S3"}`],
        ["全站占用", formatBytes(usage.totalBytes), `上限 ${formatBytes(config.totalBytes)} · 素材 ${numbers.format(usage.assets)} 个`],
        ["账号与工作区", `${numbers.format(usage.accounts)} 账号`, `工作区 ${numbers.format(usage.workspaces)}（协作 ${numbers.format(usage.sharedWorkspaces)}）· 成员 ${numbers.format(usage.members)} · SSE ${numbers.format(usage.sseConnections)}`],
    ];
    $("sync-summary").replaceChildren(...cards.map(([title, value, note]) => {
        const card = document.createElement("article");
        card.append(element("h2", title), element("strong", value), element("small", note));
        return card;
    }));
    $("sync-storage-info").textContent = storage.type === "local"
        ? `当前素材目录：${storage.location}（下载与上传通过云服务自签限时链接传输，账号工作区长期保留直至所有者主动清理）`
        : `当前 S3 存储位置：${storage.location}`;
    syncFields.enabled.checked = Boolean(config.enabled);
    syncFields.workspaceMiB.value = Math.max(1, Math.round(config.workspaceBytes / MiB));
    syncFields.totalGiB.value = Math.max(1, Math.round(config.totalBytes / GiB));
    syncFields.assetMiB.value = Math.max(1, Math.round(config.assetBytes / MiB));
    syncFields.recordMiB.value = Math.max(1, Math.round(config.recordBytes / MiB));
    syncFields.members.value = config.members;
    syncFields.sharedWorkspaces.value = config.sharedWorkspaces;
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

function pluginClientsCell(plugin, labels) {
    const cell = document.createElement("td");
    const picker = document.createElement("div");
    picker.className = "plugin-clients";
    picker.setAttribute("role", "group");
    picker.setAttribute("aria-label", `${plugin.title}支持的客户端`);
    const save = element("button", "保存");
    save.type = "button";
    save.className = "secondary";
    save.disabled = true;
    const inputs = Object.entries(labels).map(([client, title]) => {
        const label = document.createElement("label");
        label.className = "toggle";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = client;
        input.checked = plugin.supportedClients.includes(client);
        label.append(input, title);
        picker.append(label);
        return input;
    });
    picker.addEventListener("change", () => {
        save.disabled = inputs.every((input) => input.checked === plugin.supportedClients.includes(input.value));
    });
    save.addEventListener("click", async () => {
        const supportedClients = inputs.filter((input) => input.checked).map((input) => input.value);
        if (!supportedClients.length) {
            status("plugin-visibility-message", "请至少选择一种客户端。暂停分发可关闭客户端可见。", true);
            inputs[0].focus();
            return;
        }
        const active = session;
        save.disabled = true;
        inputs.forEach((input) => input.disabled = true);
        try {
            await request("plugins/clients", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: plugin.name, supportedClients }),
            }, active);
            plugin.supportedClients = supportedClients;
            if (session === active) status("plugin-visibility-message", `已保存「${plugin.title}」支持的客户端。`);
        } catch (error) {
            save.disabled = false;
            if (session === active) status("plugin-visibility-message", error.message, true);
        } finally {
            inputs.forEach((input) => input.disabled = false);
            if (document.activeElement === document.body) inputs[0].focus();
        }
    });
    picker.append(save);
    cell.append(picker);
    return cell;
}

function renderPlugins(data) {
    $("plugin-index-url").value = new URL(data.indexPath, location.href).href;
    const lastSync = data.lastSync ? new Date(data.lastSync).toLocaleString("zh-CN") : "";
    const message = data.syncing ? "正在从 GitHub 同步…"
        : data.syncError ? `同步失败：${data.syncError}`
        : lastSync ? `最近同步成功：${lastSync}` : "尚未完成首次同步。";
    status("plugins-status", message, !data.syncing && Boolean(data.syncError));
    const list = Array.isArray(data.plugins) ? data.plugins : [];
    status("plugin-list-message", list.length ? "" : "暂无已发布插件。");
    const focusedPlugin = document.activeElement?.dataset.pluginVisibility;
    let focusTarget;
    const rows = list.map((plugin) => {
        const row = document.createElement("tr");

        const nameCell = element("td", plugin.title);
        nameCell.append(document.createElement("br"), element("small", plugin.name));

        const currentCell = document.createElement("td");
        const currentWrap = document.createElement("div");
        currentWrap.className = "plugin-current-version";
        const versionBadge = element("span", `v${plugin.activeVersion}`);
        versionBadge.className = "badge badge-ok";
        currentWrap.append(versionBadge, element("small", `API ${plugin.pluginApi}`));
        currentCell.append(currentWrap);

        const switchCell = document.createElement("td");
        if (plugin.versions.length <= 1) {
            const single = element("span", "仅 1 个版本");
            single.className = "hint";
            switchCell.append(single);
        } else {
            const picker = document.createElement("div");
            picker.className = "plugin-version-picker";
            const select = document.createElement("select");
            select.setAttribute("aria-label", `选择 ${plugin.title} 的生效版本`);
            for (const item of plugin.versions) {
                const option = document.createElement("option");
                option.value = item.version;
                option.selected = item.active;
                const tag = item.active ? "（当前）" : "";
                option.textContent = `v${item.version}${tag}`;
                select.append(option);
            }
            const applyButton = element("button", "切换版本");
            applyButton.type = "button";
            applyButton.className = "secondary";
            const syncButtonState = () => {
                const unchanged = select.value === plugin.activeVersion;
                const busy = pendingPluginVersion.has(plugin.name);
                applyButton.disabled = unchanged || busy;
                applyButton.textContent = busy ? "切换中…" : unchanged ? "当前版本" : "切换版本";
            };
            select.addEventListener("change", syncButtonState);
            applyButton.addEventListener("click", () => void switchPluginVersion(plugin, select.value, applyButton));
            syncButtonState();
            picker.append(select, applyButton);
            switchCell.append(picker);
        }

        const sourceCell = element("td", plugin.source === "upload" ? "手动上传" : "GitHub");

        const visibilityCell = document.createElement("td");
        const toggleButton = element("button", plugin.enabled ? "已启用" : "已禁用");
        toggleButton.type = "button";
        toggleButton.className = "secondary";
        toggleButton.dataset.pluginVisibility = plugin.name;
        toggleButton.setAttribute("role", "switch");
        toggleButton.setAttribute("aria-label", `${plugin.title}在客户端可见`);
        toggleButton.setAttribute("aria-checked", String(plugin.enabled));
        if (pendingPluginVisibility.has(plugin.name)) toggleButton.setAttribute("aria-disabled", "true");
        toggleButton.addEventListener("click", () => void setPluginVisibility(plugin, toggleButton));
        if (focusedPlugin === plugin.name) focusTarget = toggleButton;
        visibilityCell.append(toggleButton);

        row.append(nameCell, currentCell, switchCell, sourceCell, pluginClientsCell(plugin, data.clientLabels), visibilityCell);
        return row;
    });
    $("plugin-rows").replaceChildren(...rows);
    focusTarget?.focus();
}

async function switchPluginVersion(plugin, version, button) {
    const active = session;
    if (!version || version === plugin.activeVersion || pendingPluginVersion.has(plugin.name)) return;
    pendingPluginVersion.add(plugin.name);
    button.disabled = true;
    button.textContent = "切换中…";
    status("plugin-visibility-message", `正在将「${plugin.title}」切换为 v${version}…`);
    try {
        const data = await request("plugins/version", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: plugin.name, version }),
        }, active);
        if (session === active) {
            status("plugin-visibility-message", `「${plugin.title}」已切换为 v${version}，客户端将自动同步该版本。`);
            renderPlugins(data);
        }
    } catch (error) {
        if (session === active) status("plugin-visibility-message", error.message, true);
    } finally {
        pendingPluginVersion.delete(plugin.name);
        if (session === active) await loadPlugins();
    }
}

async function setPluginVisibility(release, button) {
    const active = session;
    if (pendingPluginVisibility.has(release.name)) return;
    const enabled = !release.enabled;
    pendingPluginVisibility.add(release.name);
    button.setAttribute("aria-disabled", "true");
    status("plugin-visibility-message", "正在保存插件状态…");
    try {
        await request("plugins/visibility", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: release.name, enabled }),
        }, active);
        if (session === active) status("plugin-visibility-message", `${release.title}已${enabled ? "启用" : "禁用"}。`);
    } catch (error) {
        if (session === active) status("plugin-visibility-message", error.message, true);
    } finally {
        if (session === active) await loadPlugins();
        pendingPluginVisibility.delete(release.name);
        for (const control of $("plugin-rows").querySelectorAll("[data-plugin-visibility]")) {
            if (control.dataset.pluginVisibility === release.name) control.removeAttribute("aria-disabled");
        }
    }
}

async function loadPlugins(manual = false) {
    const active = session;
    const current = pluginRequest = Symbol();
    const button = $("plugins-sync");
    if (manual) button.disabled = true;
    try {
        const data = await request(manual ? "plugins/sync" : "plugins", manual ? { method: "POST" } : {}, active);
        if (session === active && pluginRequest === current) renderPlugins(data);
    } catch (error) {
        if (session === active && pluginRequest === current) status("plugins-status", error.message, true);
    } finally {
        if (manual) button.disabled = false;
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
        await Promise.all([loadUsage(), loadSync(), loadReleases()]);
    } catch (error) {
        status("login-error", error.message, true);
    } finally {
        button.disabled = false;
    }
});
$("logout").addEventListener("click", () => logout());
for (const button of document.querySelectorAll("[data-screen]")) button.addEventListener("click", () => {
    screen(button.dataset.screen);
    if (button.dataset.screen === "releases" && session) void loadReleases();
    if (button.dataset.screen === "announcement" && session) announcementAdmin.open();
    if (button.dataset.screen === "sync" && session) void loadSync();
    if (button.dataset.screen === "users" && session) usersAdmin.open();
    if (button.dataset.screen === "pools" && session) poolsAdmin.open();
    if (button.dataset.screen === "feedback" && session) feedbackAdmin.open();
    if (button.dataset.screen === "plugins" && session) void loadPlugins();
    if (button.dataset.screen === "scripts" && session) callScriptsAdmin.open();
    if (button.dataset.screen === "prompts" && session) promptAdmin.open();
});
$("plugins-sync").addEventListener("click", () => void loadPlugins(true));
$("plugins-refresh").addEventListener("click", () => void loadPlugins());
pluginUpload.addEventListener("submit", async (event) => {
    event.preventDefault();
    const active = session;
    const { package: file } = Object.fromEntries(new FormData(pluginUpload));
    const button = pluginUpload.querySelector("button[type=submit]");
    button.disabled = true;
    status("plugin-upload-message", "正在上传并校验插件包…");
    try {
        await request("plugins", {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: file,
        }, active);
        if (session !== active) return;
        pluginUpload.reset();
        status("plugin-upload-message", "插件已发布。");
        await loadPlugins();
    } catch (error) {
        if (session === active) status("plugin-upload-message", error.message, true);
    } finally {
        button.disabled = false;
    }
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
        members: Number(syncFields.members.value),
        sharedWorkspaces: Number(syncFields.sharedWorkspaces.value),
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
$("releases-refresh").addEventListener("click", () => {
    status("release-message", "");
    void loadReleases();
});
releaseFields.platform.addEventListener("change", updateReleaseFields);
releaseFields.channel.addEventListener("change", updateReleaseReference);
$("release-withdraw").addEventListener("click", async () => {
    const active = session;
    if (!active) return;
    const platform = releaseFields.platform.value;
    const channel = releaseFields.channel.value;
    const published = findCurrentRelease(platform, channel);
    if (!published) return;
    const ident = releaseIdentifierText(published);
    const label = `${platformNames[platform]}（${channelNames[channel]}）v${published.version}${ident ? ` · ${ident}` : ""}`;
    if (!window.confirm(`确认撤回「${label}」的线上发布？\n撤回后客户端将不再提示此更新，且可重新发布更低版本代码。`)) return;
    const withdrawButton = $("release-withdraw");
    const submitButton = releaseForm.querySelector("button[type=submit]");
    withdrawButton.disabled = true;
    submitButton.disabled = true;
    status("release-message", "正在撤回发布…");
    try {
        const result = await request(`releases/${encodeURIComponent(platform)}/${encodeURIComponent(channel)}`, { method: "DELETE" }, active);
        if (session !== active) return;
        releaseForm.reset();
        releaseFields.platform.value = platform;
        releaseFields.channel.value = channel;
        updateReleaseFields();
        await loadReleases();
        status("release-message", result.fallback ? "已撤回后台发布，当前已回退到默认清单版本。" : "已撤回发布，客户端将不再提示此更新。");
    } catch (error) {
        if (session === active) status("release-message", error.message, true);
    } finally {
        withdrawButton.disabled = false;
        submitButton.disabled = false;
    }
});
releaseForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const release = Object.fromEntries(new FormData(releaseForm));
    if (release.versionCode) release.versionCode = Number(release.versionCode);
    if (release.sha256) release.sha256 = release.sha256.toLowerCase();
    if ("downloadUrl" in release && !String(release.downloadUrl).trim()) delete release.downloadUrl;
    const button = releaseForm.querySelector("button[type=submit]");
    const active = session;
    button.disabled = true;
    status("release-message", "正在发布…");
    try {
        await request("releases", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(release) }, active);
        if (session !== active) return;
        status("release-message", "已发布。客户端下次检查更新时可读取此版本。");
        await loadReleases();
    } catch (error) {
        if (session === active) status("release-message", error.message, true);
    } finally {
        button.disabled = false;
    }
});
