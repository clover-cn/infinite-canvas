import { setupAnnouncementAdmin } from "./announcement.js";
import { setupCallScriptsAdmin } from "./call-scripts.js";
import { setupFeedbackAdmin } from "./feedback.js";
import { setupPromptAdmin } from "./prompts.js";
import { setupUsersAdmin } from "./users.js";
import { setupPools } from "./pools.js";
import { bindDialogDismiss, closeDialog, copyText, createMeter, openDialog, setBreadcrumb, setupThemeToggle, showToast } from "./ui.js";

const $ = (id) => document.getElementById(id);
const platformNames = { web: "Web", desktop: "桌面版", android: "Android", harmony: "鸿蒙", cli: "CLI" };
const platformColors = { web: "#5b53eb", desktop: "#0ea5e9", android: "#10b981", harmony: "#f43f5e", cli: "#f59e0b" };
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
let lastUsageRows = [];
let lastUsageSummary = [];
let lastUsageDays = 1;
let usagePlatformFilter = "all";
let lastSyncLocation = "";
let activeReleaseChannel = "stable";
let lastPluginsData = null;
let pluginFilter = "all";
let pluginPollTimer;
let pluginWasSyncing = false;
const releaseDrawer = $("release-drawer");
const pendingPluginVisibility = new Set();
const pendingPluginVersion = new Set();
const announcementAdmin = setupAnnouncementAdmin(request, () => session);
const callScriptsAdmin = setupCallScriptsAdmin(request, () => session);
const feedbackAdmin = setupFeedbackAdmin(request, () => session);
const promptAdmin = setupPromptAdmin(request, () => session);
const usersAdmin = setupUsersAdmin(request, () => session);
const poolsAdmin = setupPools(request, () => session);

function status(target, text, error = false, toast = false) {
    const node = $(target);
    if (node) {
        node.textContent = text;
        node.toggleAttribute("data-error", error);
    }
    if (toast && text) showToast(text, error ? "error" : "ok");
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

function stopPluginPoll() {
    if (pluginPollTimer) {
        clearTimeout(pluginPollTimer);
        pluginPollTimer = undefined;
    }
}

function screen(name) {
    setNavOpen(false);
    if (name !== "plugins") stopPluginPoll();
    for (const item of document.querySelectorAll("[data-screen]")) {
        $(item.dataset.screen).hidden = item.dataset.screen !== name;
        if (item.dataset.screen === name) {
            item.setAttribute("aria-current", "page");
            setBreadcrumb(item.dataset.group || "控制台", item.textContent.trim());
        } else {
            item.removeAttribute("aria-current");
        }
    }
    const heading = $(`${name}-title`);
    // 切换页面时保持无障碍焦点，避免程序性聚焦触发标题外框。
    try {
        heading.focus({ focusVisible: false });
    } catch {
        heading.focus();
    }
}

function logout(message = "") {
    stopPluginPoll();
    pluginWasSyncing = false;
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
    lastUsageRows = [];
    lastUsageSummary = [];
    lastSyncLocation = "";
    activeReleaseChannel = "stable";
    closeDialog(releaseDrawer);
    $("usage-trend-chart").replaceChildren();
    $("usage-platform-ranks").replaceChildren();
    $("usage-row-count").textContent = "0 条";
    $("sync-summary").replaceChildren();
    $("sync-storage-info").textContent = "";
    $("usage-version-filter").value = "";
    releaseForm.reset();
    syncForm.reset();
    pluginUpload.reset();
    $("plugin-rows").replaceChildren();
    $("plugins-summary")?.replaceChildren();
    $("plugin-count-badge").textContent = "0 个";
    $("plugin-search-input").value = "";
    lastPluginsData = null;
    pluginFilter = "all";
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

function formatDayOffset(offsetDays) {
    const target = new Date(Date.now() + offsetDays * 86400000);
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(target);
}

const SVG_NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
}

function setUsagePlatformFilter(next) {
    usagePlatformFilter = next;
    for (const chip of document.querySelectorAll("[data-usage-platform]")) {
        chip.setAttribute("aria-pressed", String(chip.dataset.usagePlatform === next));
    }
    for (const row of $("usage-platform-ranks").querySelectorAll(".usage-rank-row")) {
        row.setAttribute("aria-pressed", String(row.dataset.rankPlatform === next));
    }
    renderUsageTable();
}

function renderUsageTable() {
    const total = lastUsageRows.reduce((sum, row) => sum + BigInt(row.installs), 0n);
    const keyword = $("usage-version-filter").value.trim().toLowerCase();
    const filtered = lastUsageRows.filter((row) => {
        if (usagePlatformFilter !== "all" && row.platform !== usagePlatformFilter) return false;
        if (keyword && !String(row.version).toLowerCase().includes(keyword)) return false;
        return true;
    });
    $("usage-row-count").textContent = `${filtered.length} 条`;

    const body = document.createDocumentFragment();
    for (const row of filtered) {
        const line = document.createElement("tr");
        const count = BigInt(row.installs);
        const pct = total > 0n ? Number((count * 1000n) / total) / 10 : 0;

        const dayCell = element("td", row.day);
        dayCell.className = "cell-mono";

        const platformCell = document.createElement("td");
        const platformTag = document.createElement("span");
        platformTag.className = "plat-tag";
        const dot = document.createElement("span");
        dot.className = `plat-dot plat-dot-${row.platform}`;
        platformTag.append(dot, platformNames[row.platform] ?? row.platform);
        platformCell.append(platformTag);

        const versionCell = element("td", row.version);
        versionCell.className = "cell-mono";

        const syncCell = document.createElement("td");
        const syncBadge = element("span", row.cloudEnabled ? "已启用" : "未启用");
        syncBadge.className = row.cloudEnabled ? "badge badge-ok" : "badge badge-muted";
        syncCell.append(syncBadge);

        const shareCell = document.createElement("td");
        const shareWrap = document.createElement("div");
        shareWrap.className = "quota-meter-wrap";
        shareWrap.append(element("small", `${pct.toFixed(1)}%`), createMeter(pct, 100, row.platform));
        shareCell.append(shareWrap);

        const installsCell = element("td", numbers.format(count));
        installsCell.className = "cell-num";
        line.append(dayCell, platformCell, versionCell, syncCell, shareCell, installsCell);
        body.append(line);
    }
    $("usage-rows").replaceChildren(body);
    if (!lastUsageRows.length) status("usage-message", "所选日期暂无使用记录。");
    else if (!filtered.length) status("usage-message", "没有符合筛选条件的版本明细。");
    else status("usage-message", "");
}

function renderUsageChart(rows, totals, days) {
    const stage = $("usage-trend-chart");
    const dayMap = new Map();
    for (const row of rows) {
        dayMap.set(row.day, (dayMap.get(row.day) ?? 0) + Number(row.installs));
    }
    const dayEntries = [...dayMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const useDaily = days > 1 && dayEntries.length > 1;

    let series;
    if (useDaily) {
        series = dayEntries.map(([dayStr, val]) => ({
            label: dayStr.slice(5),
            full: dayStr,
            value: val,
            color: "#5b53eb",
        }));
        const sum = series.reduce((s, item) => s + item.value, 0);
        const peak = series.reduce((best, item) => (item.value > best.value ? item : best), series[0]);
        $("usage-chart-title").textContent = "每日活跃趋势";
        $("usage-chart-subtitle").textContent = `日均 ${numbers.format(Math.round(sum / series.length))} 人次 · 峰值 ${peak.full}（${numbers.format(peak.value)}）`;
        $("usage-chart-badge").textContent = `${series.length} 天`;
    } else {
        series = Object.entries(platformNames).map(([platform, name]) => ({
            label: name,
            full: name,
            value: Number(totals[platform] ?? 0n),
            color: platformColors[platform],
        }));
        $("usage-chart-title").textContent = "各平台活跃对比";
        $("usage-chart-subtitle").textContent = "单日视图自动切换为五端对比";
        $("usage-chart-badge").textContent = "按平台";
    }

    const maxVal = Math.max(1, ...series.map((s) => s.value));
    if (maxVal === 1 && series.every((s) => s.value === 0)) {
        stage.replaceChildren(element("p", "所选区间暂无可绘制的数据。"));
        stage.firstChild.className = "hint";
        return;
    }

    const w = 640;
    const h = 236;
    const padL = 36;
    const padR = 16;
    const padT = 24;
    const padB = 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const svg = svgEl("svg", { viewBox: `0 0 ${w} ${h}`, class: "usage-bar-svg" });

    // 横向参考线与刻度
    for (let i = 0; i <= 4; i++) {
        const y = padT + (plotH * i) / 4;
        const tick = Math.round(maxVal * (1 - i / 4));
        svg.append(svgEl("line", { x1: padL, y1: y, x2: w - padR, y2: y, class: "usage-grid-line" }));
        const label = svgEl("text", { x: padL - 8, y: y + 4, "text-anchor": "end", class: "usage-axis-label" });
        label.textContent = String(tick);
        svg.append(label);
    }

    const slot = plotW / series.length;
    const barW = Math.min(48, Math.max(12, slot * 0.56));
    const showAllLabels = series.length <= 10;

    series.forEach((item, index) => {
        const cx = padL + slot * index + slot / 2;
        const barH = item.value > 0 ? Math.max(4, (item.value / maxVal) * plotH) : 0;
        const x = cx - barW / 2;
        const y = padT + plotH - barH;
        const g = svgEl("g", { class: "usage-bar-group" });
        const tip = svgEl("title");
        tip.textContent = `${item.full}：${numbers.format(item.value)} 人次`;
        g.append(tip);

        if (barH > 0) {
            g.append(svgEl("rect", {
                x, y, width: barW, height: barH, rx: 5,
                fill: item.color, class: "usage-bar-rect",
            }));
        }
        if (showAllLabels || item.value === maxVal || index === 0 || index === series.length - 1) {
            const valText = svgEl("text", { x: cx, y: Math.max(14, y - 6), "text-anchor": "middle", class: "usage-bar-value" });
            valText.textContent = numbers.format(item.value);
            g.append(valText);
        }
        if (showAllLabels || index % Math.ceil(series.length / 8) === 0 || index === series.length - 1) {
            const xText = svgEl("text", { x: cx, y: h - 10, "text-anchor": "middle", class: "usage-axis-label" });
            xText.textContent = item.label;
            g.append(xText);
        }
        svg.append(g);
    });

    stage.replaceChildren(svg);
}

function renderUsage(rows, days, summaryRows = lastUsageSummary) {
    lastUsageRows = rows;
    lastUsageDays = days;
    lastUsageSummary = Array.isArray(summaryRows) ? summaryRows : [];

    const totals = Object.fromEntries(Object.keys(platformNames).map((name) => [name, 0n]));
    const lifetime = Object.fromEntries(Object.keys(platformNames).map((name) => [name, 0n]));
    let grandTotal = 0n;
    let cloudOn = 0n;
    let cloudOff = 0n;

    for (const row of rows) {
        const value = BigInt(row.installs);
        if (row.platform in totals) totals[row.platform] += value;
        grandTotal += value;
        if (row.cloudEnabled) cloudOn += value;
        else cloudOff += value;
    }

    let grandLifetime = 0n;
    for (const item of lastUsageSummary) {
        const total = BigInt(item.total ?? 0);
        if (item.platform in lifetime) lifetime[item.platform] += total;
        grandLifetime += total;
    }
    if (grandLifetime === 0n && grandTotal > 0n) {
        grandLifetime = grandTotal;
        for (const p of Object.keys(platformNames)) lifetime[p] = totals[p];
    }

    // 1. 主 KPI 英雄卡：全站区间活跃 + 全设备历史累计人次
    const heroCard = document.createElement("article");
    heroCard.className = "usage-hero-card";
    const heroTop = document.createElement("div");
    heroTop.className = "usage-hero-top";
    heroTop.append(element("h2", days === 1 ? "当日全平台活跃" : "区间全平台活跃"), element("span", days === 1 ? "今日" : "累计"));
    heroTop.lastChild.className = "usage-hero-pill";
    const heroVal = element("strong", numbers.format(grandTotal));
    heroVal.className = "usage-hero-value";
    const heroFoot = document.createElement("div");
    heroFoot.className = "usage-hero-foot";
    const lifeSpan = document.createElement("span");
    lifeSpan.append("全部设备历史累计 ", element("b", `${numbers.format(grandLifetime)} 人次`));
    heroFoot.append(lifeSpan, element("span", "按日去重累加"));
    heroCard.append(heroTop, heroVal, heroFoot);

    // 2. 云同步启用率环形图卡片
    const syncRate = grandTotal > 0n ? Number((cloudOn * 1000n) / grandTotal) / 10 : 0;
    const radius = 34;
    const circumference = 2 * Math.PI * radius;
    const dash = (circumference * syncRate) / 100;
    const donutSvg = svgEl("svg", { viewBox: "0 0 84 84", class: "usage-donut-svg" });
    donutSvg.append(svgEl("circle", { cx: 42, cy: 42, r: radius, "stroke-width": 9, class: "usage-donut-track" }));
    donutSvg.append(svgEl("circle", {
        cx: 42, cy: 42, r: radius, "stroke-width": 9,
        "stroke-dasharray": `${dash.toFixed(2)} ${circumference.toFixed(2)}`,
        class: "usage-donut-fill",
    }));
    const donutWrap = document.createElement("div");
    donutWrap.className = "usage-donut-wrap";
    const donutLabel = element("span", `${Math.round(syncRate)}%`);
    donutLabel.className = "usage-donut-label";
    donutWrap.append(donutSvg, donutLabel);

    const syncStats = document.createElement("div");
    syncStats.className = "usage-sync-stats";
    for (const [dotClass, label, count] of [["plat-dot-ok", "已启用云同步", cloudOn], ["plat-dot-muted", "未启用云同步", cloudOff]]) {
        const line = document.createElement("div");
        line.className = "usage-legend-line";
        const key = document.createElement("span");
        key.className = "usage-legend-key";
        const dot = document.createElement("span");
        dot.className = `plat-dot ${dotClass}`;
        key.append(dot, label);
        line.append(key, element("b", numbers.format(count)));
        syncStats.append(line);
    }
    const syncBody = document.createElement("div");
    syncBody.className = "usage-sync-body";
    syncBody.append(donutWrap, syncStats);
    const syncCard = document.createElement("article");
    syncCard.className = "usage-kpi-card";
    syncCard.append(element("h2", "云同步启用率"), syncBody);

    // 3. 平台分布堆叠条总览卡片
    const distCard = document.createElement("article");
    distCard.className = "usage-kpi-card";
    const distHead = document.createElement("div");
    distHead.className = "kpi-top";
    const distLife = element("span", `总累计 ${numbers.format(grandLifetime)}`);
    distLife.className = "hint";
    distHead.append(element("h2", "平台分布总览"), distLife);

    const stackSvg = svgEl("svg", { viewBox: "0 0 300 14", preserveAspectRatio: "none", class: "usage-stacked-svg" });
    let offset = 0;
    const legend = document.createElement("div");
    legend.className = "usage-legend-grid";
    for (const [platform, name] of Object.entries(platformNames)) {
        const val = totals[platform];
        const pct = grandTotal > 0n ? Number((val * 1000n) / grandTotal) / 10 : 0;
        const segW = (pct / 100) * 300;
        if (segW > 0) {
            stackSvg.append(svgEl("rect", { x: offset, y: 0, width: segW, height: 14, fill: platformColors[platform] }));
            offset += segW;
        }
        const line = document.createElement("div");
        line.className = "usage-legend-line";
        const key = document.createElement("span");
        key.className = "usage-legend-key";
        const dot = document.createElement("span");
        dot.className = `plat-dot plat-dot-${platform}`;
        key.append(dot, name);
        line.append(key, element("b", `${pct.toFixed(0)}%`));
        legend.append(line);
    }
    distCard.append(distHead, stackSvg, legend);

    $("platforms").replaceChildren(heroCard, syncCard, distCard);

    // 4. 趋势 / 对比柱状图
    renderUsageChart(rows, totals, days);

    // 5. 各端活跃 + 历史累计交互排行列表
    const rankEntries = Object.entries(platformNames).sort((a, b) => Number(totals[b[0]] - totals[a[0]]) || Number(lifetime[b[0]] - lifetime[a[0]]));
    $("usage-platform-ranks").replaceChildren(...rankEntries.map(([platform, name]) => {
        const count = totals[platform];
        const totalAll = lifetime[platform];
        const pct = grandTotal > 0n ? Number((count * 1000n) / grandTotal) / 10 : 0;
        const row = document.createElement("button");
        row.type = "button";
        row.className = "usage-rank-row";
        row.dataset.rankPlatform = platform;
        row.setAttribute("aria-pressed", String(usagePlatformFilter === platform));
        row.addEventListener("click", () => {
            setUsagePlatformFilter(usagePlatformFilter === platform ? "all" : platform);
        });
        const head = document.createElement("div");
        head.className = "usage-rank-head";
        const nameWrap = document.createElement("span");
        nameWrap.className = "usage-rank-name";
        const dot = document.createElement("span");
        dot.className = `plat-dot plat-dot-${platform}`;
        nameWrap.append(dot, name);

        const nums = document.createElement("span");
        nums.className = "usage-rank-nums";
        nums.append(element("strong", numbers.format(count)), element("small", `累计 ${numbers.format(totalAll)}`));
        head.append(nameWrap, nums);
        row.append(head, createMeter(pct, 100, platform));
        return row;
    }));

    renderUsageTable();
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
        const [rows, summaryRows] = await Promise.all([
            request(`usage?${new URLSearchParams({ from, through })}`),
            request("usage/summary").catch(() => lastUsageSummary),
        ]);
        if (session === active && usageRequest === current) renderUsage(rows, from === through ? 1 : 2, summaryRows);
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

function isBuildMismatch(platform, published, observed) {
    if (!published || !observed) return false;
    return Boolean(
        (platform === "web" && observed.buildId && published.buildId !== observed.buildId)
        || ((platform === "android" || platform === "harmony") && observed.versionCode && published.versionCode !== observed.versionCode),
    );
}

function openReleaseDrawer({ platform = "web", channel = activeReleaseChannel, release, observed, mode = "new" } = {}) {
    if (release) {
        fillReleaseForm(release);
    } else {
        releaseForm.reset();
        releaseFields.platform.value = platform;
        releaseFields.channel.value = channel;
        updateReleaseFields();
    }
    if (observed) {
        releaseFields.version.value = observed.version;
        if (platform === "web" && observed.buildId) releaseFields.buildId.value = observed.buildId;
        if ((platform === "android" || platform === "harmony") && observed.versionCode) releaseFields.versionCode.value = observed.versionCode;
        status("release-message", "已带入线上实测版本与标识，请核对更新说明后发布。");
    } else {
        status("release-message", "");
    }
    const titleEl = $("release-drawer-title");
    if (titleEl) {
        titleEl.textContent = mode === "edit" ? `更新 ${platformNames[platform]} 版本`
            : mode === "sync" ? `同步线上 ${platformNames[platform]} 标识`
            : "发布新版本";
    }
    updateReleaseReference();
    openDialog(releaseDrawer);
    (observed
        ? (platform === "web" ? releaseFields.buildId : platform === "android" || platform === "harmony" ? releaseFields.versionCode : releaseFields.version)
        : releaseFields.version).focus();
}

function applyObservedBuild(item) {
    const channel = item.channel || activeReleaseChannel || "stable";
    const existing = findCurrentRelease(item.platform, channel);
    openReleaseDrawer({ platform: item.platform, channel, release: existing, observed: item, mode: "sync" });
}

function updateReleaseReference() {
    const container = $("release-reference");
    if (!container) return;
    const platform = releaseFields.platform.value;
    const channel = releaseFields.channel.value;
    const badge = $("release-drawer-badge");
    if (badge) badge.textContent = `${platformNames[platform]} · ${channelNames[channel]}`;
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
        const mismatch = isBuildMismatch(platform, published, observed);
        const summary = element(
            "span",
            `线上实测运行：v${observed.version}${ident ? ` · ${ident}` : ""}${seenAt ? `（${seenAt}）` : ""}${mismatch ? " · 与当前发布不一致" : ""}`,
        );
        if (mismatch) summary.dataset.mismatch = "true";
        const apply = element("button", "填入线上标识");
        apply.type = "button";
        apply.className = "secondary release-reference-btn";
        apply.addEventListener("click", () => {
            releaseFields.version.value = observed.version;
            if (platform === "web" && observed.buildId) releaseFields.buildId.value = observed.buildId;
            if ((platform === "android" || platform === "harmony") && observed.versionCode) releaseFields.versionCode.value = observed.versionCode;
            updateReleaseReference();
            status("release-message", "已填入线上实测标识，请核对更新说明后发布。");
        });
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

async function withdrawRelease(platform, channel) {
    const active = session;
    if (!active) return;
    const published = findCurrentRelease(platform, channel);
    if (!published) return;
    const ident = releaseIdentifierText(published);
    const label = `${platformNames[platform]}（${channelNames[channel]}）v${published.version}${ident ? ` · ${ident}` : ""}`;
    if (!window.confirm(`确认撤回「${label}」的线上发布？\n撤回后客户端将不再提示此更新，且可重新发布更低版本代码。`)) return;
    const withdrawButton = $("release-withdraw");
    const submitButton = document.querySelector('button[form="release-form"][type="submit"]');
    withdrawButton.disabled = true;
    if (submitButton) submitButton.disabled = true;
    status("release-message", "正在撤回发布…");
    try {
        const result = await request(`releases/${encodeURIComponent(platform)}/${encodeURIComponent(channel)}`, { method: "DELETE" }, active);
        if (session !== active) return;
        closeDialog(releaseDrawer);
        await loadReleases();
        showToast(result.fallback ? "已撤回后台发布，当前已回退到默认清单版本。" : "已撤回发布，客户端将不再提示此更新。", "ok");
    } catch (error) {
        if (session === active) status("release-message", error.message, true, true);
    } finally {
        withdrawButton.disabled = false;
        if (submitButton) submitButton.disabled = false;
    }
}

function renderReleaseCards() {
    const container = $("release-list");
    const stats = $("release-overview-stats");
    const platforms = Object.keys(platformNames);
    let publishedCount = 0;
    let mismatchCount = 0;

    const cards = platforms.map((platform) => {
        const release = findCurrentRelease(platform, activeReleaseChannel);
        const observed = findLatestObservedBuild(platform, activeReleaseChannel);
        const mismatch = isBuildMismatch(platform, release, observed);
        if (release) publishedCount += 1;
        if (mismatch) mismatchCount += 1;

        const card = document.createElement("article");
        card.className = mismatch ? "release-card release-card-warn" : "release-card";

        const head = document.createElement("div");
        head.className = "release-card-head";
        const title = document.createElement("span");
        title.className = "release-card-title";
        const dot = document.createElement("span");
        dot.className = `plat-dot plat-dot-${platform}`;
        title.append(dot, platformNames[platform]);

        const badge = document.createElement("span");
        if (!release) {
            badge.className = "badge badge-muted";
            badge.textContent = "未发布";
        } else if (mismatch) {
            badge.className = "badge badge-warn";
            badge.textContent = "标识不一致";
        } else if (observed) {
            badge.className = "badge badge-ok";
            badge.textContent = "与线上一致";
        } else {
            badge.className = "badge badge-accent";
            badge.textContent = "已发布";
        }
        head.append(title, badge);

        const ver = element("div", release ? `v${release.version}` : "暂未发布");
        ver.className = release ? "release-card-version" : "release-card-version is-empty";

        const meta = document.createElement("div");
        meta.className = "release-card-meta";
        if (release) {
            const ident = releaseIdentifierText(release);
            meta.append(element("span", ident || `${channelNames[activeReleaseChannel]}渠道`));
        } else {
            meta.append(element("span", `${channelNames[activeReleaseChannel]}渠道尚未发布版本`));
        }

        const changelog = element("p", release?.changelog || (observed ? `线上已检测到实测版本 v${observed.version}，可直接点击下方发布。` : "暂无更新说明。"));
        changelog.className = "release-card-changelog";

        const foot = document.createElement("div");
        foot.className = "release-card-foot";
        const leftActions = document.createElement("div");
        leftActions.className = "inline-toolbar";

        const primaryBtn = document.createElement("button");
        primaryBtn.type = "button";
        primaryBtn.className = release ? "secondary btn-sm" : "primary btn-sm";
        primaryBtn.textContent = release ? "更新版本" : "立即发布";
        primaryBtn.addEventListener("click", () => {
            openReleaseDrawer({ platform, channel: activeReleaseChannel, release, mode: release ? "edit" : "new" });
        });
        leftActions.append(primaryBtn);

        if (mismatch && observed) {
            const syncBtn = document.createElement("button");
            syncBtn.type = "button";
            syncBtn.className = "secondary btn-sm";
            syncBtn.textContent = "同步线上标识";
            syncBtn.addEventListener("click", () => applyObservedBuild({ ...observed, channel: activeReleaseChannel }));
            leftActions.append(syncBtn);
        }

        foot.append(leftActions);
        if (release) {
            const withdrawBtn = document.createElement("button");
            withdrawBtn.type = "button";
            withdrawBtn.className = "secondary btn-sm danger";
            withdrawBtn.textContent = "撤回";
            withdrawBtn.addEventListener("click", () => void withdrawRelease(platform, activeReleaseChannel));
            foot.append(withdrawBtn);
        }

        card.append(head, ver, meta);
        if (mismatch && observed) {
            const warn = element("div", `线上实测：v${observed.version} · ${releaseIdentifierText(observed)}`);
            warn.className = "release-card-mismatch";
            card.append(warn);
        }
        card.append(changelog, foot);
        return card;
    });

    container.replaceChildren(...cards);
    if (stats) {
        const pubTag = element("span", `已发布 ${publishedCount} / ${platforms.length}`);
        pubTag.className = "tag";
        const items = [pubTag];
        if (mismatchCount > 0) {
            const warnTag = element("span", `${mismatchCount} 端标识不一致`);
            warnTag.className = "badge badge-warn";
            items.push(warnTag);
        }
        stats.replaceChildren(...items);
    }
}

function renderReleases(releases) {
    currentReleases = [...releases].sort((a, b) => Object.keys(platformNames).indexOf(a.platform) - Object.keys(platformNames).indexOf(b.platform) || a.channel.localeCompare(b.channel));
    renderReleaseCards();
    renderObservedBuilds(observedBuilds);
    updateReleaseReference();
}

function renderObservedBuilds(builds) {
    observedBuilds = Array.isArray(builds) ? builds : [];
    const tbody = $("observed-build-list");
    const countBadge = $("observed-count-badge");
    if (countBadge) countBadge.textContent = `${observedBuilds.length} 条`;

    if (!observedBuilds.length) {
        const tr = document.createElement("tr");
        const td = element("td", "暂无客户端上报的实测构建记录，等待客户端连接此云服务后自动展示。");
        td.colSpan = 7;
        td.className = "hint";
        tr.append(td);
        tbody.replaceChildren(tr);
        updateReleaseReference();
        return;
    }

    tbody.replaceChildren(...observedBuilds.map((item) => {
        const tr = document.createElement("tr");
        const channel = item.channel || activeReleaseChannel;
        const published = findCurrentRelease(item.platform, channel);
        const mismatch = isBuildMismatch(item.platform, published, item);

        const platCell = document.createElement("td");
        const platTag = document.createElement("span");
        platTag.className = "plat-tag";
        const dot = document.createElement("span");
        dot.className = `plat-dot plat-dot-${item.platform}`;
        platTag.append(dot, platformNames[item.platform] ?? item.platform);
        platCell.append(platTag);

        const chCell = element("td", channelNames[channel] ?? channel);
        const verCell = element("td", `v${item.version}`);
        verCell.className = "cell-mono";
        const identCell = element("td", releaseIdentifierText(item) || "—");
        identCell.className = "cell-mono";
        const timeCell = element("td", item.lastSeenAt ? new Date(item.lastSeenAt).toLocaleString("zh-CN") : "—");
        timeCell.className = "cell-mono";

        const statusCell = document.createElement("td");
        const badge = document.createElement("span");
        if (!published) {
            badge.className = "badge badge-muted";
            badge.textContent = "尚未发布";
        } else if (mismatch) {
            badge.className = "badge badge-warn";
            badge.textContent = "与发布不一致";
        } else {
            badge.className = "badge badge-ok";
            badge.textContent = "与发布一致";
        }
        statusCell.append(badge);

        const actionCell = document.createElement("td");
        const button = document.createElement("button");
        button.type = "button";
        button.className = mismatch || !published ? "primary btn-sm" : "secondary btn-sm";
        button.textContent = published ? "发布此版本" : "立即发布";
        button.addEventListener("click", () => applyObservedBuild(item));
        actionCell.append(button);

        tr.append(platCell, chCell, verCell, identCell, timeCell, statusCell, actionCell);
        return tr;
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
    lastSyncLocation = storage.location || "";
    const ratio = config.totalBytes > 0 ? Math.min(100, (usage.totalBytes / config.totalBytes) * 100) : 0;
    const tone = ratio >= 90 ? "danger" : ratio >= 75 ? "warn" : "ok";

    const statusCard = document.createElement("article");
    statusCard.className = "panel sync-status-card";
    const statusHead = document.createElement("div");
    statusHead.className = "kpi-top";
    const stateBadge = element("span", config.enabled ? "运行中" : "已暂停");
    stateBadge.className = config.enabled ? "badge badge-ok" : "badge badge-muted";
    statusHead.append(element("h2", "协同服务状态"), stateBadge);
    const statusNote = element("p", `存储后端：${storage.type === "local" ? "本地磁盘（自签限时链接）" : "私有 S3 对象存储"} · 公开注册${config.registrationEnabled ? "已开放" : "已关闭"}`);
    statusNote.className = "hint";
    const liveStats = document.createElement("div");
    liveStats.className = "sync-stats-row";
    for (const [label, val] of [["账号", usage.accounts], ["工作区", usage.workspaces], ["协作区", usage.sharedWorkspaces], ["成员", usage.members], ["在线 SSE", usage.sseConnections]]) {
        const span = document.createElement("span");
        span.append(`${label} `, element("b", numbers.format(val)));
        liveStats.append(span);
    }
    statusCard.append(statusHead, statusNote, liveStats);

    const capCard = document.createElement("article");
    capCard.className = "panel sync-capacity-card";
    const capHead = document.createElement("div");
    capHead.className = "sync-capacity-head";
    const capTitle = document.createElement("div");
    capTitle.append(element("h2", "全站存储容量"), element("strong", formatBytes(usage.totalBytes)));
    const capPct = element("span", `${ratio.toFixed(1)}%`);
    capPct.className = `badge badge-${tone}`;
    capHead.append(capTitle, capPct);
    const capMeta = document.createElement("div");
    capMeta.className = "sync-stats-row";
    const limitSpan = document.createElement("span");
    limitSpan.append("总上限 ", element("b", formatBytes(config.totalBytes)));
    const assetSpan = document.createElement("span");
    assetSpan.append("已存储素材 ", element("b", `${numbers.format(usage.assets)} 个`));
    capMeta.append(limitSpan, assetSpan);
    capCard.append(capHead, createMeter(ratio, 100, tone), capMeta);

    $("sync-summary").replaceChildren(statusCard, capCard);
    $("sync-storage-info").textContent = storage.type === "local"
        ? `素材目录：${storage.location}`
        : `S3 存储位置：${storage.location}`;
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
        const unchanged = inputs.every((input) => input.checked === plugin.supportedClients.includes(input.value));
        save.disabled = unchanged;
        save.classList.toggle("is-dirty", !unchanged);
    });
    save.addEventListener("click", async () => {
        const supportedClients = inputs.filter((input) => input.checked).map((input) => input.value);
        if (!supportedClients.length) {
            status("plugin-visibility-message", "请至少选择一种客户端。暂停分发可关闭客户端可见。", true, true);
            inputs[0].focus();
            return;
        }
        const active = session;
        save.disabled = true;
        save.classList.remove("is-dirty");
        inputs.forEach((input) => input.disabled = true);
        try {
            await request("plugins/clients", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: plugin.name, supportedClients }),
            }, active);
            plugin.supportedClients = supportedClients;
            if (session === active) status("plugin-visibility-message", `已保存「${plugin.title}」支持的客户端。`, false, true);
        } catch (error) {
            save.disabled = false;
            save.classList.add("is-dirty");
            if (session === active) status("plugin-visibility-message", error.message, true, true);
        } finally {
            inputs.forEach((input) => input.disabled = false);
            if (document.activeElement === document.body) inputs[0].focus();
        }
    });
    picker.append(save);
    cell.append(picker);
    return cell;
}

function renderPluginRows() {
    if (!lastPluginsData) return;
    const list = Array.isArray(lastPluginsData.plugins) ? lastPluginsData.plugins : [];
    const keyword = $("plugin-search-input").value.trim().toLowerCase();
    const visible = list.filter((plugin) => {
        if (pluginFilter === "enabled" && !plugin.enabled) return false;
        if (pluginFilter === "disabled" && plugin.enabled) return false;
        if (pluginFilter === "upload" && plugin.source !== "upload") return false;
        if (pluginFilter === "github" && plugin.source === "upload") return false;
        if (keyword && !`${plugin.title} ${plugin.name}`.toLowerCase().includes(keyword)) return false;
        return true;
    });
    $("plugin-count-badge").textContent = `${visible.length} / ${list.length} 个`;
    status("plugin-list-message", visible.length ? "" : list.length ? "没有匹配的插件。" : "暂无已发布插件。");

    const focusedPlugin = document.activeElement?.dataset.pluginVisibility;
    let focusTarget;
    const rows = visible.map((plugin) => {
        const row = document.createElement("tr");
        if (!plugin.enabled) row.className = "is-hidden";

        const nameCell = document.createElement("td");
        const identity = document.createElement("div");
        identity.className = "plugin-identity";
        const icon = element("span", (plugin.title || plugin.name || "P").slice(0, 1).toUpperCase());
        icon.className = plugin.source === "upload" ? "plugin-icon-badge" : "plugin-icon-badge is-github";
        const nameWrap = document.createElement("div");
        nameWrap.className = "cell-stack";
        nameWrap.append(element("strong", plugin.title), element("small", plugin.name));
        identity.append(icon, nameWrap);
        nameCell.append(identity);

        const currentCell = document.createElement("td");
        const currentWrap = document.createElement("div");
        currentWrap.className = "plugin-current-version";
        const versionBadge = element("span", `v${plugin.activeVersion}`);
        versionBadge.className = plugin.enabled ? "badge badge-ok" : "badge badge-muted";
        currentWrap.append(versionBadge, element("small", `API ${plugin.pluginApi}`));
        currentCell.append(currentWrap);

        const switchCell = document.createElement("td");
        if (plugin.versions.length <= 1) {
            const single = element("span", "单版本");
            single.className = "tag";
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
                option.textContent = `v${item.version}${item.active ? "（当前）" : ""}`;
                select.append(option);
            }
            const applyButton = element("button", "切换");
            applyButton.type = "button";
            applyButton.className = "secondary";
            const syncButtonState = () => {
                const unchanged = select.value === plugin.activeVersion;
                const busy = pendingPluginVersion.has(plugin.name);
                applyButton.disabled = unchanged || busy;
                applyButton.textContent = busy ? "切换中…" : unchanged ? "当前" : "切换";
            };
            select.addEventListener("change", syncButtonState);
            applyButton.addEventListener("click", () => void switchPluginVersion(plugin, select.value, applyButton));
            syncButtonState();
            picker.append(select, applyButton);
            switchCell.append(picker);
        }

        const sourceCell = document.createElement("td");
        const sourceTag = element("span", plugin.source === "upload" ? "手动上传" : "GitHub");
        sourceTag.className = plugin.source === "upload" ? "tag tag-accent" : "tag";
        sourceCell.append(sourceTag);

        const visibilityCell = document.createElement("td");
        const toggleButton = document.createElement("button");
        toggleButton.type = "button";
        toggleButton.className = "switch-btn";
        toggleButton.dataset.pluginVisibility = plugin.name;
        toggleButton.setAttribute("role", "switch");
        toggleButton.setAttribute("aria-label", `${plugin.title}在客户端可见`);
        toggleButton.setAttribute("aria-checked", String(plugin.enabled));
        if (pendingPluginVisibility.has(plugin.name)) toggleButton.setAttribute("aria-disabled", "true");
        const track = document.createElement("span");
        track.className = "switch-btn-track";
        track.setAttribute("aria-hidden", "true");
        const thumb = document.createElement("span");
        thumb.className = "switch-btn-thumb";
        track.append(thumb);
        const stateText = element("span", plugin.enabled ? "显示中" : "已隐藏");
        stateText.className = "switch-btn-label";
        toggleButton.append(track, stateText);
        toggleButton.addEventListener("click", () => void setPluginVisibility(plugin, toggleButton));
        if (focusedPlugin === plugin.name) focusTarget = toggleButton;
        visibilityCell.append(toggleButton);

        row.append(nameCell, currentCell, switchCell, sourceCell, pluginClientsCell(plugin, lastPluginsData.clientLabels), visibilityCell);
        return row;
    });
    $("plugin-rows").replaceChildren(...rows);
    focusTarget?.focus();
}

function formatPluginSyncError(errorText, pluginCount) {
    const base = `上次同步失败：${errorText}`;
    if (errorText.includes("503")) {
        return `${base} GitHub 服务暂时不可用或服务器出口波动，已保留现有 ${pluginCount} 个插件，客户端下载不受影响。`;
    }
    return `${base} 已保留现有 ${pluginCount} 个插件，可稍后点击「手动同步 GitHub」重试。`;
}

function renderPlugins(data) {
    const wasSyncing = pluginWasSyncing;
    pluginWasSyncing = Boolean(data.syncing);
    lastPluginsData = data;
    $("plugin-index-url").value = new URL(data.indexPath, location.href).href;
    const lastSync = data.lastSync ? new Date(data.lastSync).toLocaleString("zh-CN") : "";
    const list = Array.isArray(data.plugins) ? data.plugins : [];
    const syncButton = $("plugins-sync");
    if (syncButton) {
        syncButton.disabled = Boolean(data.syncing);
        syncButton.textContent = data.syncing ? "同步中…" : "手动同步 GitHub";
    }
    const syncBadge = $("plugins-sync-badge");
    if (syncBadge) {
        if (data.syncing) {
            syncBadge.className = "badge badge-warn";
            syncBadge.textContent = "正在同步";
        } else if (data.syncError) {
            syncBadge.className = "badge badge-danger";
            syncBadge.textContent = "同步失败";
        } else if (lastSync) {
            syncBadge.className = "badge badge-ok";
            syncBadge.textContent = "同步正常";
        } else {
            syncBadge.className = "badge badge-muted";
            syncBadge.textContent = "未同步";
        }
    }
    const message = data.syncing ? "正在从 GitHub 拉取插件索引与安装包，完成后将自动更新…"
        : data.syncError ? formatPluginSyncError(data.syncError, list.length)
        : lastSync ? `最近同步成功：${lastSync}` : "尚未完成首次同步。";
    status("plugins-status", message, !data.syncing && Boolean(data.syncError));

    if (wasSyncing && !data.syncing) {
        if (data.syncError) showToast(`插件同步失败：${data.syncError}`, "error");
        else showToast("GitHub 插件同步已完成", "ok");
    }

    stopPluginPoll();
    if (data.syncing && !$("plugins").hidden && session) {
        // 同步接口返回 202 后在后台执行，前端定期刷新直至结束。
        pluginPollTimer = window.setTimeout(() => void loadPlugins(false, true), 1500);
    }
    const enabledCount = list.filter((p) => p.enabled).length;
    const uploadCount = list.filter((p) => p.source === "upload").length;
    const githubCount = list.length - uploadCount;
    const summaryCards = [
        ["已发布插件", String(list.length), `客户端可见 ${enabledCount} 个`, true],
        ["显示中", String(enabledCount), list.length - enabledCount ? `${list.length - enabledCount} 个已隐藏` : "全部正常分发", false],
        ["手动上传", String(uploadCount), ".tgz 本地上传发布", false],
        ["GitHub 镜像", String(githubCount), "自动定时拉取更新", false],
    ];
    $("plugins-summary").replaceChildren(...summaryCards.map(([title, value, note, hero]) => {
        const card = document.createElement("article");
        if (hero) card.className = "kpi-hero";
        card.append(element("h2", title), element("strong", value), element("small", note));
        return card;
    }));

    renderPluginRows();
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
            status("plugin-visibility-message", `「${plugin.title}」已切换为 v${version}，客户端将自动同步该版本。`, false, true);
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
        if (session === active) status("plugin-visibility-message", `${release.title}已${enabled ? "启用" : "禁用"}。`, false, true);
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

async function loadPlugins(manual = false, silent = false) {
    const active = session;
    if (!active) return;
    const current = pluginRequest = Symbol();
    const button = $("plugins-sync");
    if (manual) {
        stopPluginPoll();
        button.disabled = true;
        button.textContent = "同步中…";
    }
    try {
        const data = await request(manual ? "plugins/sync" : "plugins", manual ? { method: "POST" } : {}, active);
        if (session === active && pluginRequest === current) renderPlugins(data);
    } catch (error) {
        stopPluginPoll();
        if (manual) {
            button.disabled = false;
            button.textContent = "手动同步 GitHub";
        }
        if (session === active && pluginRequest === current) {
            status("plugins-status", error.message, true, !silent);
        }
    }
}

setupThemeToggle();
dates.from.value = dates.through.value = day;
updateReleaseFields();

// 登录令牌明文显隐切换
$("token-toggle").addEventListener("click", () => {
    const input = $("token");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    $("token-toggle").textContent = show ? "隐藏" : "显示";
    $("token-toggle").setAttribute("aria-label", show ? "隐藏令牌" : "显示令牌");
});

// 使用统计快捷日期与明细筛选
for (const chip of document.querySelectorAll("[data-usage-range]")) {
    chip.addEventListener("click", () => {
        const range = Number(chip.dataset.usageRange);
        for (const other of document.querySelectorAll("[data-usage-range]")) {
            other.setAttribute("aria-pressed", String(other === chip));
        }
        dates.from.value = formatDayOffset(-(range - 1));
        dates.through.value = formatDayOffset(0);
        void loadUsage();
    });
}
for (const chip of document.querySelectorAll("[data-usage-platform]")) {
    chip.addEventListener("click", () => {
        setUsagePlatformFilter(chip.dataset.usagePlatform);
    });
}
$("usage-version-filter").addEventListener("input", renderUsageTable);
$("sync-copy-path").addEventListener("click", () => void copyText(lastSyncLocation, "存储路径"));
$("plugin-copy-url").addEventListener("click", () => void copyText($("plugin-index-url").value, "客户端下载源地址"));
for (const chip of document.querySelectorAll("[data-plugin-filter]")) {
    chip.addEventListener("click", () => {
        pluginFilter = chip.dataset.pluginFilter;
        for (const other of document.querySelectorAll("[data-plugin-filter]")) {
            other.setAttribute("aria-pressed", String(other === chip));
        }
        renderPluginRows();
    });
}
$("plugin-search-input").addEventListener("input", renderPluginRows);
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
        status("plugin-upload-message", "插件已发布。", false, true);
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
        status("sync-message", "配置已保存并立即生效。", false, true);
    } catch (error) {
        if (session === active) status("sync-message", error.message, true);
    } finally {
        button.disabled = false;
    }
});
$("date-form").addEventListener("submit", (event) => { event.preventDefault(); void loadUsage(); });
bindDialogDismiss(releaseDrawer);
$("release-close-x").addEventListener("click", () => closeDialog(releaseDrawer));
$("release-cancel").addEventListener("click", () => closeDialog(releaseDrawer));
$("release-new").addEventListener("click", () => openReleaseDrawer({ platform: "web", channel: activeReleaseChannel, mode: "new" }));
for (const button of document.querySelectorAll("[data-release-channel]")) {
    button.addEventListener("click", () => {
        activeReleaseChannel = button.dataset.releaseChannel;
        for (const other of document.querySelectorAll("[data-release-channel]")) {
            other.setAttribute("aria-pressed", String(other === button));
        }
        renderReleaseCards();
        renderObservedBuilds(observedBuilds);
    });
}
$("releases-refresh").addEventListener("click", () => {
    status("release-message", "");
    void loadReleases();
});
releaseFields.platform.addEventListener("change", updateReleaseFields);
releaseFields.channel.addEventListener("change", updateReleaseReference);
$("release-withdraw").addEventListener("click", () => {
    void withdrawRelease(releaseFields.platform.value, releaseFields.channel.value);
});
releaseForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const release = Object.fromEntries(new FormData(releaseForm));
    if (release.versionCode) release.versionCode = Number(release.versionCode);
    if (release.sha256) release.sha256 = release.sha256.toLowerCase();
    if ("downloadUrl" in release && !String(release.downloadUrl).trim()) delete release.downloadUrl;
    const button = document.querySelector('button[form="release-form"][type="submit"]');
    const active = session;
    if (button) button.disabled = true;
    status("release-message", "正在发布…");
    try {
        await request("releases", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(release) }, active);
        if (session !== active) return;
        activeReleaseChannel = release.channel;
        for (const other of document.querySelectorAll("[data-release-channel]")) {
            other.setAttribute("aria-pressed", String(other.dataset.releaseChannel === activeReleaseChannel));
        }
        closeDialog(releaseDrawer);
        await loadReleases();
        showToast(`${platformNames[release.platform]} v${release.version} 已发布。`, "ok");
    } catch (error) {
        if (session === active) status("release-message", error.message, true, true);
    } finally {
        if (button) button.disabled = false;
    }
});
