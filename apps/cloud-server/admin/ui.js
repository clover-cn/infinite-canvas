const THEME_STORAGE_KEY = "cloud-admin-theme";

/** 全局轻提示通知：成功、错误、信息均以浮层展示，避免用户反复查找页内小字提示。 */
export function showToast(text, kind = "info") {
    if (!text) return;
    const root = document.getElementById("admin-toast-root");
    if (!root) return;
    const item = document.createElement("div");
    item.className = `toast toast-${kind}`;
    item.setAttribute("role", kind === "error" ? "alert" : "status");

    const dot = document.createElement("span");
    dot.className = "toast-dot";
    dot.setAttribute("aria-hidden", "true");

    const body = document.createElement("span");
    body.className = "toast-text";
    body.textContent = text;

    const close = document.createElement("button");
    close.type = "button";
    close.className = "toast-close";
    close.setAttribute("aria-label", "关闭提示");
    close.textContent = "×";

    let timer;
    const remove = () => {
        if (!item.isConnected) return;
        clearTimeout(timer);
        item.classList.add("toast-leaving");
        window.setTimeout(() => item.remove(), 180);
    };
    close.addEventListener("click", remove);
    item.append(dot, body, close);
    root.append(item);

    // 控制同时展示数量，防止连续操作堆满屏幕。
    while (root.children.length > 4) root.firstElementChild?.remove();
    timer = window.setTimeout(remove, kind === "error" ? 5200 : 3200);
}

/** 复制文本到剪贴板并给出轻提示。 */
export async function copyText(text, label = "内容") {
    const value = String(text ?? "").trim();
    if (!value) {
        showToast(`暂无可复制的${label}。`, "error");
        return false;
    }
    try {
        await navigator.clipboard.writeText(value);
        showToast(`已复制${label}`, "ok");
        return true;
    } catch {
        showToast(`自动复制失败，请手动选中复制${label}。`, "error");
        return false;
    }
}

/** 初始化浅深色主题切换（默认跟随系统，仅保存轻量偏好到 localStorage）。 */
export function setupThemeToggle() {
    const buttons = [...document.querySelectorAll("[data-theme-toggle]")];
    const order = ["auto", "light", "dark"];
    const labels = {
        auto: "主题：跟随系统",
        light: "主题：浅色",
        dark: "主题：深色",
    };

    const readTheme = () => {
        try {
            const value = localStorage.getItem(THEME_STORAGE_KEY);
            return order.includes(value) ? value : "auto";
        } catch {
            return "auto";
        }
    };

    const apply = (mode) => {
        if (mode === "auto") delete document.documentElement.dataset.theme;
        else document.documentElement.dataset.theme = mode;
        for (const button of buttons) {
            const label = button.querySelector(".theme-label");
            if (label) label.textContent = labels[mode];
            button.setAttribute("aria-label", labels[mode]);
            button.dataset.themeMode = mode;
        }
    };

    let current = readTheme();
    apply(current);

    for (const button of buttons) {
        button.addEventListener("click", () => {
            current = order[(order.indexOf(current) + 1) % order.length];
            try {
                if (current === "auto") localStorage.removeItem(THEME_STORAGE_KEY);
                else localStorage.setItem(THEME_STORAGE_KEY, current);
            } catch {
                // 忽略隐私模式等存储限制。
            }
            apply(current);
            showToast(`已切换为${labels[current].replace("主题：", "")}`, "info");
        });
    }
}

/** 为原生 <dialog> 绑定遮罩点击关闭与安全开关。 */
export function bindDialogDismiss(dialog, onClose) {
    if (!dialog) return;
    dialog.addEventListener("click", (event) => {
        if (event.target === dialog) {
            dialog.close();
        }
    });
    if (onClose) {
        dialog.addEventListener("close", onClose);
    }
}

/** 安全打开原生 <dialog>（支持抽屉与弹窗）。 */
export function openDialog(dialog) {
    if (!dialog || dialog.open) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
}

/** 安全关闭原生 <dialog>。 */
export function closeDialog(dialog) {
    if (!dialog) return;
    if (dialog.open && typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
}

/** 更新顶部面包屑。 */
export function setBreadcrumb(group, title) {
    const groupNode = document.getElementById("topbar-group");
    const titleNode = document.getElementById("topbar-title");
    if (groupNode) groupNode.textContent = group;
    if (titleNode) titleNode.textContent = title;
}

/** 创建带进度值的原生 <progress> 条（纯元素，零内联样式，完全兼容严格 CSP）。 */
export function createMeter(value, max, tone = "accent") {
    const meter = document.createElement("progress");
    meter.className = `meter meter-${tone}`;
    meter.max = max > 0 ? max : 100;
    meter.value = Math.max(0, Math.min(meter.max, Number(value) || 0));
    return meter;
}

/** 切换页内子标签页（用于用户管理等复杂模块）。 */
export function setupSubTabs(container, onChange) {
    if (!container) return { select: () => {} };
    const buttons = [...container.querySelectorAll("[data-subtab]")];
    const section = container.closest("section");
    const panels = section ? [...section.querySelectorAll("[data-subpanel]")] : [];

    const select = (name) => {
        for (const button of buttons) {
            const active = button.dataset.subtab === name;
            button.setAttribute("aria-selected", String(active));
            button.tabIndex = active ? 0 : -1;
        }
        for (const panel of panels) {
            panel.hidden = panel.dataset.subpanel !== name;
        }
        onChange?.(name);
    };

    for (const button of buttons) {
        button.addEventListener("click", () => select(button.dataset.subtab));
    }
    return { select };
}
