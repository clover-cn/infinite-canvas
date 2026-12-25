import { copyText, showToast } from "./ui.js";

const $ = (id) => document.getElementById(`script-${id}`);

const capabilityLabels = {
    image: "生图",
    video: "视频",
    text: "文本",
    audio: "音频",
};

const capabilityDots = {
    image: "plat-dot-web",
    video: "plat-dot-harmony",
    text: "plat-dot-desktop",
    audio: "plat-dot-android",
};

const scriptTemplates = {
    image: `async function main(params) {
    const { model, prompt, images, options, utils } = params;
    const {
        size,
        ratio,
        resolution,
        quality,
        count,
        background,
    } = options;

    // 在这里调用服务并 return 结果；工具方法通过 utils.xxx 使用。
    throw new Error("SCRIPT_NOT_IMPLEMENTED");
}`,
    video: `async function main(params) {
    const {
        model,
        prompt,
        images,
        videos,
        audios,
        taskId,
        options,
        utils,
    } = params;
    const {
        mode,
        seconds,
        size,
        resolution,
        ratio,
        generateAudio,
        watermark,
    } = options;

    // 在这里调用服务并 return 结果；工具方法通过 utils.xxx 使用。
    throw new Error("SCRIPT_NOT_IMPLEMENTED");
}`,
    text: `async function main(params) {
    const {
        model,
        messages,
        systemPrompt,
        reasoningEffort,
        utils,
    } = params;

    // 在这里调用服务并 return 结果；工具方法通过 utils.xxx 使用。
    throw new Error("SCRIPT_NOT_IMPLEMENTED");
}`,
    audio: `async function main(params) {
    const { model, prompt, audios, options, utils } = params;
    const {
        voice,
        format,
        speed,
        instructions,
    } = options;

    // 在这里调用服务并 return 结果；工具方法通过 utils.xxx 使用。
    throw new Error("SCRIPT_NOT_IMPLEMENTED");
}`,
};

const allowedLogoTypes = new Set([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/svg+xml",
    "image/avif",
]);

function node(tag, text, className) {
    const el = document.createElement(tag);
    el.textContent = text ?? "";
    if (className) el.className = className;
    return el;
}

function formatTime(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.valueOf())) return "";
    return new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    }).format(date);
}

/** 将 data:image/... 转为 blob URL 用于后台严格 CSP 下预览。 */
function dataUrlToBlobUrl(dataUrl) {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl || "");
    if (!match) return "";
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: match[1] }));
}

function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
        reader.onerror = () => reject(new Error("无法读取图标文件，请重试。"));
        reader.readAsDataURL(file);
    });
}

export function setupCallScriptsAdmin(request, getSession) {
    const form = $("form");
    const fields = form.elements;
    let items = [];
    let selectedId = null;
    let currentLogo = "";
    let logoPreviewUrl = "";
    let listRequest;
    let saving = false;

    function setMessage(target, text, error = false) {
        const el = $(target);
        el.textContent = text;
        el.toggleAttribute("data-error", error);
    }

    function clearLogoPreview() {
        if (logoPreviewUrl) {
            URL.revokeObjectURL(logoPreviewUrl);
            logoPreviewUrl = "";
        }
    }

    function renderLogoPreview() {
        clearLogoPreview();
        const box = $("logo-preview");
        const clearBtn = $("logo-clear");
        const invertToggle = $("invert-toggle");
        if (!currentLogo) {
            box.hidden = true;
            box.replaceChildren();
            clearBtn.hidden = true;
            invertToggle.hidden = true;
            return;
        }
        logoPreviewUrl = dataUrlToBlobUrl(currentLogo);
        if (!logoPreviewUrl) {
            box.hidden = true;
            box.replaceChildren();
            clearBtn.hidden = true;
            invertToggle.hidden = true;
            return;
        }
        const img = document.createElement("img");
        img.src = logoPreviewUrl;
        img.alt = "脚本图标预览";
        box.replaceChildren(img);
        box.hidden = false;
        clearBtn.hidden = false;
        invertToggle.hidden = false;
    }

    function syncCodeStats() {
        const value = fields.source.value;
        const lines = value ? value.split("\n").length : 0;
        const statsEl = $("code-stats");
        if (statsEl) statsEl.textContent = `${lines} 行 · ${value.length} 字符`;
    }

    function syncCapabilityFields() {
        const cap = fields.capability.value;
        const isAudio = cap === "audio";
        $("audio-reference-field").hidden = !isAudio;
        const badge = $("cap-badge");
        if (badge) badge.textContent = capabilityLabels[cap] ?? cap;
    }

    function renderSummary() {
        const box = document.getElementById("scripts-summary");
        if (!box) return;
        const countBy = (cap) => items.filter((item) => item.capability === cap).length;
        const cards = [
            ["云端脚本", String(items.length), "按需下发至客户端", true],
            ["生图脚本", String(countBy("image")), "Images / 编辑协议", false],
            ["视频脚本", String(countBy("video")), "视频生成协议", false],
            ["文本 / 音频", `${countBy("text")} / ${countBy("audio")}`, "对话与语音合成协议", false],
        ];
        box.replaceChildren(...cards.map(([label, val, note, hero]) => {
            const card = document.createElement("article");
            if (hero) card.className = "kpi-hero";
            card.append(node("h2", label), node("strong", val), node("small", note));
            return card;
        }));
    }

    function fillForm(script) {
        selectedId = script?.id ?? null;
        form.reset();
        $("editor-heading").textContent = script ? "编辑脚本" : "新增脚本";
        const idHint = $("editor-id");
        idHint.textContent = script ? `脚本 ID：${script.id}` : "保存后将生成唯一标识并立即可供客户端下载。";
        $("copy-id").hidden = !script;
        fields.name.value = script?.name ?? "";
        fields.capability.value = script?.capability ?? "image";
        fields.audioReference.value = script?.audioReference ?? "none";
        fields.description.value = script?.description ?? "";
        fields.source.value = script?.source ?? "";
        currentLogo = script?.logo ?? "";
        fields.invertInDark.checked = Boolean(script?.invertInDark);
        syncCapabilityFields();
        syncCodeStats();
        renderLogoPreview();
        $("delete").hidden = !script;
        setMessage("form-message", "");
        renderList();
    }

    function filteredItems() {
        const capability = $("filter-capability").value;
        const keyword = $("filter-search").value.trim().toLowerCase();
        return items.filter((item) => {
            if (capability && item.capability !== capability) return false;
            if (keyword && !`${item.name} ${item.description} ${item.id}`.toLowerCase().includes(keyword)) return false;
            return true;
        });
    }

    function renderList() {
        const list = $("list");
        const visible = filteredItems();
        $("count-badge").textContent = `${visible.length} / ${items.length} 个`;
        renderSummary();
        if (!visible.length) {
            list.replaceChildren();
            setMessage("list-message", items.length ? "没有匹配的云端脚本。" : "暂无云端脚本，点击「新增脚本」开始创建。");
            return;
        }
        setMessage("list-message", "");
        list.replaceChildren(...visible.map((item) => {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "script-card";
            button.setAttribute("aria-pressed", String(item.id === selectedId));

            const top = node("div", "", "feedback-list-top");
            const title = node("strong", item.name, "prompt-card-title");
            const capTag = document.createElement("span");
            capTag.className = "plat-tag";
            const dot = document.createElement("span");
            dot.className = `plat-dot ${capabilityDots[item.capability] ?? ""}`;
            capTag.append(dot, capabilityLabels[item.capability] ?? item.capability);
            top.append(title, capTag);

            const excerpt = node("div", item.description || "暂无说明", "prompt-card-excerpt cell-mono");
            const foot = node("small", `更新于 ${formatTime(item.updatedAt) || "—"}`, "hint");
            button.append(top, excerpt, foot);
            button.addEventListener("click", () => fillForm(item));
            return button;
        }));
    }

    async function load(preferId) {
        const active = getSession();
        if (!active) return;
        const token = listRequest = Symbol();
        setMessage("list-message", "正在加载脚本列表…");
        try {
            const rows = await request("call-scripts", {}, active);
            if (getSession() !== active || listRequest !== token) return;
            items = Array.isArray(rows) ? rows : [];
            const targetId = preferId !== undefined ? preferId : selectedId;
            const matched = targetId ? items.find((item) => item.id === targetId) : null;
            if (matched) fillForm(matched);
            else if (selectedId && !matched) fillForm(null);
            else renderList();
        } catch (error) {
            if (getSession() === active && listRequest === token) {
                setMessage("list-message", error.message, true);
            }
        }
    }

    $("refresh").addEventListener("click", () => void load());
    $("copy-id").addEventListener("click", () => void copyText(selectedId, "脚本 ID"));
    $("new").addEventListener("click", () => {
        fillForm(null);
        fields.name.focus();
    });
    $("filter-capability").addEventListener("change", renderList);
    $("filter-search").addEventListener("input", renderList);
    for (const chip of document.querySelectorAll("[data-script-filter]")) {
        chip.addEventListener("click", () => {
            $("filter-capability").value = chip.dataset.scriptFilter;
            for (const other of document.querySelectorAll("[data-script-filter]")) {
                other.setAttribute("aria-pressed", String(other === chip));
            }
            renderList();
        });
    }
    fields.capability.addEventListener("change", syncCapabilityFields);
    fields.source.addEventListener("input", syncCodeStats);
    $("copy-source").addEventListener("click", () => void copyText(fields.source.value, "脚本源码"));

    $("fill-template").addEventListener("click", () => {
        const template = scriptTemplates[fields.capability.value] ?? scriptTemplates.image;
        if (fields.source.value.trim() && !window.confirm("确定用该类型的示例模板替换当前源码吗？")) return;
        fields.source.value = template;
        syncCodeStats();
        fields.source.focus();
    });

    fields.logoFile.addEventListener("change", async (event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        if (!allowedLogoTypes.has(file.type)) {
            setMessage("form-message", "图标仅支持 PNG、JPEG、GIF、WebP、SVG 或 AVIF 格式。", true);
            return;
        }
        try {
            currentLogo = await readFileAsDataUrl(file);
            renderLogoPreview();
            setMessage("form-message", "");
        } catch (error) {
            setMessage("form-message", error.message, true);
        }
    });

    $("logo-clear").addEventListener("click", () => {
        currentLogo = "";
        fields.invertInDark.checked = false;
        renderLogoPreview();
    });

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const active = getSession();
        if (!active || saving) return;
        const name = fields.name.value.trim();
        const capability = fields.capability.value;
        const description = fields.description.value;
        const source = fields.source.value;
        if (!name || !source.trim()) {
            setMessage("form-message", "请填写脚本名称和脚本源码。", true);
            return;
        }
        const payload = {
            name,
            description,
            capability,
            ...(capability === "audio" ? { audioReference: fields.audioReference.value } : {}),
            source,
            ...(currentLogo ? { logo: currentLogo, invertInDark: fields.invertInDark.checked } : { logo: "" }),
        };
        const submitButton = form.querySelector("button[type=submit]");
        saving = true;
        submitButton.disabled = true;
        $("delete").disabled = true;
        setMessage("form-message", "正在保存…");
        try {
            const path = selectedId ? `call-scripts/${encodeURIComponent(selectedId)}` : "call-scripts";
            const method = selectedId ? "PUT" : "POST";
            const saved = await request(path, {
                method,
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            }, active);
            if (getSession() !== active) return;
            await load(saved.id);
            const okText = selectedId ? "脚本已保存，客户端可拉取最新更新。" : "脚本已创建，客户端可按需下载使用。";
            setMessage("form-message", okText);
            showToast(okText, "ok");
        } catch (error) {
            if (getSession() === active) setMessage("form-message", error.message, true);
        } finally {
            saving = false;
            submitButton.disabled = false;
            $("delete").disabled = false;
        }
    });

    $("delete").addEventListener("click", async () => {
        const active = getSession();
        if (!active || !selectedId || saving) return;
        const target = items.find((item) => item.id === selectedId);
        const label = target?.name ?? selectedId;
        if (!window.confirm(`确认删除云端脚本「${label}」？\n删除后客户端云端列表将不再展示该脚本（已下载到本地的副本不受影响）。`)) return;
        const submitButton = form.querySelector("button[type=submit]");
        saving = true;
        submitButton.disabled = true;
        $("delete").disabled = true;
        setMessage("form-message", "正在删除…");
        try {
            await request(`call-scripts/${encodeURIComponent(selectedId)}`, { method: "DELETE" }, active);
            if (getSession() !== active) return;
            fillForm(null);
            await load(null);
            setMessage("form-message", `已删除脚本「${label}」。`);
            showToast(`已删除脚本「${label}」`, "ok");
        } catch (error) {
            if (getSession() === active) setMessage("form-message", error.message, true);
        } finally {
            saving = false;
            submitButton.disabled = false;
            $("delete").disabled = false;
        }
    });

    function open() {
        void load();
    }

    function reset() {
        items = [];
        selectedId = null;
        currentLogo = "";
        clearLogoPreview();
        form.reset();
        $("filter-capability").value = "";
        $("filter-search").value = "";
        $("list").replaceChildren();
        $("logo-preview").replaceChildren();
        $("logo-preview").hidden = true;
        $("logo-clear").hidden = true;
        $("invert-toggle").hidden = true;
        $("delete").hidden = true;
        $("copy-id").hidden = true;
        $("editor-heading").textContent = "新增脚本";
        $("editor-id").textContent = "保存后将生成唯一标识并立即可供客户端下载。";
        $("count-badge").textContent = "0 个";
        document.getElementById("scripts-summary")?.replaceChildren();
        syncCapabilityFields();
        syncCodeStats();
        setMessage("list-message", "");
        setMessage("form-message", "");
    }

    syncCapabilityFields();
    return { open, reset };
}
