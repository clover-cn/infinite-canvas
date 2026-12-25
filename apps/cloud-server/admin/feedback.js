import { createPromptPreviews } from "./prompt-previews.js";
import { showToast } from "./ui.js";

const $ = (id) => document.getElementById(`feedback-${id}`);
const numbers = new Intl.NumberFormat("zh-CN");
const platformNames = { web: "Web", android: "Android", harmony: "鸿蒙", cli: "CLI", desktop: "桌面版" };
const categoryNames = { bug: "问题反馈", feature: "功能建议", other: "其他" };
const statusNames = { open: "待处理", in_progress: "处理中", resolved: "已处理", closed: "已忽略" };
const deviceFieldLabels = [
    ["platform", "运行平台"],
    ["appVersion", "应用版本"],
    ["releaseChannel", "发行渠道"],
    ["webBuildId", "Web 构建标识"],
    ["versionCode", "版本代码"],
    ["formFactor", "设备形态"],
    ["syncMode", "同步模式"],
    ["syncPhase", "同步状态"],
    ["osName", "操作系统"],
    ["osVersion", "系统版本"],
    ["osArch", "系统架构"],
    ["manufacturer", "厂商"],
    ["brand", "品牌"],
    ["marketName", "设备名称"],
    ["model", "设备型号"],
    ["deviceType", "设备类型"],
    ["apiLevel", "API 级别"],
    ["abis", "CPU ABI"],
    ["browserPlatform", "浏览器平台"],
    ["nodeVersion", "Node 版本"],
    ["electronVersion", "Electron 版本"],
    ["screen", "屏幕分辨率"],
    ["viewport", "视口尺寸"],
    ["devicePixelRatio", "像素比"],
    ["hardwareConcurrency", "CPU 核心数"],
    ["deviceMemoryGb", "设备内存（GB）"],
    ["maxTouchPoints", "触控点数"],
    ["language", "系统语言"],
    ["timeZone", "时区"],
    ["online", "在线状态"],
    ["userAgent", "User-Agent"],
];

function node(tag, text, className) {
    const element = document.createElement(tag);
    element.textContent = text ?? "";
    if (className) element.className = className;
    return element;
}

function formatTime(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString("zh-CN");
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "";
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
}

function formatDeviceValue(key, value) {
    if (key === "platform") return platformNames[value] ?? String(value);
    if (key === "formFactor") return { web: "桌面/网页", phone: "手机", tablet: "平板" }[value] ?? String(value);
    if (key === "syncMode") return { none: "未启用", lan: "局域网同步", cloud: "云端协同" }[value] ?? String(value);
    if (key === "online") return value ? "在线" : "离线";
    return String(value);
}

function statusBadgeClass(value) {
    if (value === "resolved") return "badge badge-ok";
    if (value === "open") return "badge badge-danger";
    if (value === "in_progress") return "badge badge-warn";
    return "badge badge-muted";
}

export function setupFeedbackAdmin(request, getSession) {
    const filterForm = $("filter-form");
    const updateForm = $("update-form");
    const statusFilter = $("filter-status");
    const platformFilter = $("filter-platform");
    const searchInput = $("filter-query");
    const deleteButton = $("delete");
    const refreshButton = $("refresh");

    let items = [];
    let selectedId = "";
    let loadToken;
    let mutating = false;

    const previews = createPromptPreviews((path, signal) => {
        const active = getSession();
        if (!active) throw new Error("请先登录。");
        return request(path, { signal }, active, "blob");
    });

    function setMessage(target, text, error = false) {
        const el = $(target);
        el.textContent = text;
        el.toggleAttribute("data-error", error);
    }

    function renderSummary(summary) {
        const cards = [
            ["全部反馈", numbers.format(summary.total ?? 0), "累计收集条数", "all"],
            ["待处理", numbers.format(summary.open ?? 0), "点击快速筛选", "open"],
            ["处理中", numbers.format(summary.inProgress ?? 0), "点击快速筛选", "in_progress"],
            ["已处理 / 忽略", `${numbers.format(summary.resolved ?? 0)} / ${numbers.format(summary.closed ?? 0)}`, "已完结反馈", "resolved"],
        ];
        $("summary").replaceChildren(...cards.map(([title, value, note, targetStatus]) => {
            const card = document.createElement("article");
            card.className = "kpi-click";
            card.tabIndex = 0;
            card.setAttribute("role", "button");
            card.setAttribute("aria-pressed", String(statusFilter.value === targetStatus));
            const apply = () => {
                statusFilter.value = targetStatus;
                void load();
            };
            card.addEventListener("click", apply);
            card.addEventListener("keydown", (event) => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    apply();
                }
            });
            card.append(node("h2", title), node("strong", value), node("small", note));
            return card;
        }));
    }

    function renderDetail() {
        previews.clear();
        const item = items.find((entry) => entry.id === selectedId);
        $("detail-empty").hidden = Boolean(item);
        $("detail-panel").hidden = !item;
        setMessage("action-message", "");
        if (!item) return;

        $("detail-title").textContent = `${categoryNames[item.category] ?? item.category} · ${platformNames[item.platform] ?? item.platform} v${item.appVersion}`;
        const badge = $("detail-status-badge");
        badge.className = statusBadgeClass(item.status);
        badge.textContent = statusNames[item.status] ?? item.status;

        const metaParts = [
            `提交时间：${formatTime(item.createdAt)}`,
            `更新时间：${formatTime(item.updatedAt)}`,
            item.accountUsername ? `云账号：${item.accountUsername}` : "云账号：匿名",
            item.contact ? `联系方式：${item.contact}` : "联系方式：未填写",
        ];
        $("detail-meta").textContent = metaParts.join(" · ");
        $("detail-content").textContent = item.content;

        const gallery = $("detail-images");
        if (item.images.length) {
            $("detail-images-wrap").hidden = false;
            gallery.replaceChildren(...item.images.map((image, index) => {
                const label = `${image.name || `截图 ${index + 1}`}${image.bytes ? `（${formatBytes(image.bytes)}）` : ""}`;
                return previews.tile(`feedback/${encodeURIComponent(item.id)}/images/${encodeURIComponent(image.key)}`, label);
            }));
        } else {
            $("detail-images-wrap").hidden = true;
            gallery.replaceChildren();
        }

        const deviceInfo = item.deviceInfo && typeof item.deviceInfo === "object" ? item.deviceInfo : {};
        const pairs = [];
        for (const [key, label] of deviceFieldLabels) {
            const value = deviceInfo[key];
            if (value === undefined || value === null || value === "") continue;
            const row = node("div", "", key === "userAgent" ? "feedback-device-item feedback-device-item-wide" : "feedback-device-item");
            row.append(node("dt", label), node("dd", formatDeviceValue(key, value)));
            pairs.push(row);
        }
        $("detail-device-list").replaceChildren(...pairs);
        $("detail-device-json").textContent = JSON.stringify(deviceInfo, null, 2);

        updateForm.elements.status.value = item.status;
        updateForm.elements.adminNote.value = item.adminNote ?? "";
    }

    function renderList() {
        if (!items.length) {
            $("list").replaceChildren(node("p", "暂无符合条件的意见反馈。", "hint"));
            selectedId = "";
            renderDetail();
            return;
        }
        if (!items.some((entry) => entry.id === selectedId)) {
            selectedId = items[0].id;
        }
        const rows = items.map((item) => {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "feedback-list-item";
            button.setAttribute("aria-pressed", String(item.id === selectedId));

            const top = node("div", "", "feedback-list-top");
            const tags = node("span", `${categoryNames[item.category] ?? item.category} · ${platformNames[item.platform] ?? item.platform} v${item.appVersion}`, "feedback-list-meta");
            const badge = node("span", statusNames[item.status] ?? item.status, statusBadgeClass(item.status));
            top.append(tags, badge);

            const excerpt = node("p", item.content.length > 90 ? `${item.content.slice(0, 90)}…` : item.content, "feedback-list-excerpt");
            const footParts = [formatTime(item.createdAt)];
            if (item.accountUsername) footParts.push(`账号：${item.accountUsername}`);
            if (item.images.length) footParts.push(`${item.images.length} 张图`);
            const foot = node("small", footParts.join(" · "), "hint");

            button.append(top, excerpt, foot);
            button.addEventListener("click", () => {
                if (selectedId === item.id) return;
                selectedId = item.id;
                renderList();
            });
            return button;
        });
        $("list").replaceChildren(...rows);
        renderDetail();
    }

    async function load() {
        const active = getSession();
        if (!active) return;
        const current = loadToken = Symbol();
        const params = new URLSearchParams();
        if (statusFilter.value && statusFilter.value !== "all") params.set("status", statusFilter.value);
        if (platformFilter.value && platformFilter.value !== "all") params.set("platform", platformFilter.value);
        const query = searchInput.value.trim();
        if (query) params.set("q", query);
        const suffix = params.size ? `?${params.toString()}` : "";
        setMessage("message", "正在加载意见反馈…");
        try {
            const data = await request(`feedback${suffix}`, {}, active);
            if (getSession() !== active || loadToken !== current) return;
            items = Array.isArray(data.items) ? data.items : [];
            renderSummary(data.summary ?? {});
            renderList();
            setMessage("message", "");
        } catch (error) {
            if (getSession() === active && loadToken === current) {
                setMessage("message", error.message, true);
            }
        }
    }

    filterForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void load();
    });
    statusFilter.addEventListener("change", () => void load());
    platformFilter.addEventListener("change", () => void load());
    refreshButton.addEventListener("click", () => void load());

    updateForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const active = getSession();
        if (!active || !selectedId || mutating) return;
        mutating = true;
        const submitButton = updateForm.querySelector("button[type=submit]");
        submitButton.disabled = true;
        deleteButton.disabled = true;
        setMessage("action-message", "正在保存…");
        try {
            const payload = {
                status: updateForm.elements.status.value,
                adminNote: updateForm.elements.adminNote.value.trim(),
            };
            const updated = await request(`feedback/${encodeURIComponent(selectedId)}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            }, active);
            if (getSession() !== active) return;
            items = items.map((entry) => (entry.id === updated.id ? updated : entry));
            await load();
            setMessage("action-message", "处理状态与备注已保存。");
            showToast("反馈处理状态已保存", "ok");
        } catch (error) {
            if (getSession() === active) setMessage("action-message", error.message, true);
        } finally {
            mutating = false;
            submitButton.disabled = false;
            deleteButton.disabled = false;
        }
    });

    deleteButton.addEventListener("click", async () => {
        const active = getSession();
        if (!active || !selectedId || mutating) return;
        if (!window.confirm("确认删除这条意见反馈？关联的截图文件也会一并清理，无法恢复。")) return;
        mutating = true;
        const submitButton = updateForm.querySelector("button[type=submit]");
        submitButton.disabled = true;
        deleteButton.disabled = true;
        setMessage("action-message", "正在删除…");
        try {
            await request(`feedback/${encodeURIComponent(selectedId)}`, { method: "DELETE" }, active);
            if (getSession() !== active) return;
            selectedId = "";
            await load();
            setMessage("message", "反馈已删除。");
            showToast("反馈已删除", "ok");
        } catch (error) {
            if (getSession() === active) setMessage("action-message", error.message, true);
        } finally {
            mutating = false;
            submitButton.disabled = false;
            deleteButton.disabled = false;
        }
    });

    function open() {
        void load();
    }

    function reset() {
        loadToken = undefined;
        items = [];
        selectedId = "";
        previews.clear();
        filterForm.reset();
        updateForm.reset();
        $("summary").replaceChildren();
        $("list").replaceChildren();
        $("detail-images").replaceChildren();
        $("detail-device-list").replaceChildren();
        $("detail-device-json").textContent = "";
        $("detail-empty").hidden = false;
        $("detail-panel").hidden = true;
        setMessage("message", "");
        setMessage("action-message", "");
    }

    return { open, reset };
}
