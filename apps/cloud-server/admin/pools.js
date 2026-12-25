import { setupTextModels } from "./text-models.js";
import { setupVoices } from "./voices.js";
import { bindDialogDismiss, closeDialog, openDialog, showToast } from "./ui.js";

export function setupPools(request, session) {
    const $ = id => document.getElementById(id);
    const drawer = $("pool-editor");
    const form = $("pool-form");
    const { capability, title, base, key, models, preferred, enabled } = form.elements;
    const message = $("pool-message");
    const list = $("pool-list");
    const names = () => [...new Set(models.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    let current;
    let allPools = [];
    let capabilityFilter = "all";
    function notify(text, error = false, toast = false) {
        message.textContent = text;
        message.toggleAttribute("data-error", error);
        if (toast && text) showToast(text, error ? "error" : "ok");
    }
    const text = setupTextModels(names, capability);
    const voices = setupVoices(names, capability, notify);
    const capLabels = { image: "生图 · Images", audio: "音频 · Speech", text: "文本 · Agent" };
    const capBadge = $("pool-cap-badge");
    const capCards = [...document.querySelectorAll("[data-pool-cap]")];
    const keyToggle = $("pool-key-toggle");
    const modelCount = $("pool-model-count");
    const modelPreview = $("pool-model-preview");

    function syncCapabilityCards() {
        const currentCap = capability.value || "image";
        if (capBadge) capBadge.textContent = capLabels[currentCap] ?? currentCap;
        for (const card of capCards) {
            card.setAttribute("aria-pressed", String(card.dataset.poolCap === currentCap));
            card.disabled = capability.disabled;
        }
    }

    function renderModelPreview() {
        const listNames = names();
        if (modelCount) modelCount.textContent = `${listNames.length} 个模型`;
        if (!modelPreview) return;
        modelPreview.replaceChildren(...listNames.map((name) => {
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = "chip tag-mono";
            chip.textContent = name;
            chip.disabled = !enabled.checked;
            chip.setAttribute("aria-pressed", String(enabled.checked && preferred.value === name));
            chip.title = "点击设为默认体验模型";
            chip.addEventListener("click", () => {
                if (!enabled.checked) return;
                preferred.value = preferred.value === name ? "" : name;
                renderModelPreview();
            });
            return chip;
        }));
    }

    function options() {
        voices.sync();
        text.sync();
        const selected = preferred.value;
        preferred.replaceChildren(new Option("不指定", ""), ...names().map(name => new Option(name, name)));
        preferred.disabled = !enabled.checked;
        preferred.value = enabled.checked && names().includes(selected) ? selected : "";
        syncCapabilityCards();
        renderModelPreview();
    }

    for (const card of capCards) {
        card.addEventListener("click", () => {
            if (capability.disabled) return;
            capability.value = card.dataset.poolCap;
            options();
        });
    }
    preferred.addEventListener("change", renderModelPreview);
    keyToggle?.addEventListener("click", () => {
        const show = key.type === "password";
        key.type = show ? "text" : "password";
        keyToggle.textContent = show ? "隐藏" : "显示";
        keyToggle.setAttribute("aria-label", show ? "隐藏密钥" : "显示密钥");
    });

    function clearEditor() {
        form.reset();
        key.type = "password";
        if (keyToggle) {
            keyToggle.textContent = "显示";
            keyToggle.setAttribute("aria-label", "显示密钥");
        }
        voices.reset();
        text.reset();
        current = undefined;
    }
    function close() {
        closeDialog(drawer);
        clearEditor();
    }
    bindDialogDismiss(drawer, clearEditor);
    $("pool-close-x").onclick = close;

    function edit(pool = {}) {
        current = pool;
        $("pool-title").textContent = pool.id ? "编辑渠道" : "新增渠道";
        capability.value = pool.capability ?? "image";
        capability.disabled = Boolean(pool.id);
        title.value = pool.name ?? "";
        base.value = pool.baseUrl ?? "";
        key.value = "";
        key.required = !pool.id;
        key.placeholder = pool.id ? "留空保留原密钥" : "填写上游密钥";
        models.value = pool.models?.join("\n") ?? "";
        enabled.checked = pool.enabled ?? true;
        voices.reset(pool.voices);
        text.reset(pool.textModels);
        options();
        preferred.value = pool.defaultModel ?? "";
        renderModelPreview();
        base.oninput();
        openDialog(drawer);
        title.focus();
    }

    function renderSummary() {
        const container = $("pools-summary");
        if (!container) return;
        const enabledCount = allPools.filter((p) => p.enabled).length;
        const countBy = (cap) => allPools.filter((p) => p.capability === cap).length;
        const cards = [
            ["渠道总数", String(allPools.length), `已启用 ${enabledCount} 个`, true],
            ["生图 · Images", String(countBy("image")), "按张扣生图体验点", false],
            ["音频 · Speech", String(countBy("audio")), "按朗读文案扣 token", false],
            ["文本 · Agent", String(countBy("text")), "按输出扣 token", false],
        ];
        container.replaceChildren(...cards.map(([label, val, note, hero]) => {
            const card = document.createElement("article");
            if (hero) card.className = "kpi-hero";
            const h2 = document.createElement("h2");
            h2.textContent = label;
            const strong = document.createElement("strong");
            strong.textContent = val;
            const small = document.createElement("small");
            small.textContent = note;
            card.append(h2, strong, small);
            return card;
        }));
    }

    function renderRows() {
        const visible = allPools.filter((pool) => capabilityFilter === "all" || pool.capability === capabilityFilter);
        list.replaceChildren();
        notify(visible.length ? "" : allPools.length ? "当前类型下暂无渠道。" : "尚未配置官方渠道。");
        for (const pool of visible) {
            const row = list.insertRow();
            const nameCell = row.insertCell();
            const nameStrong = document.createElement("strong");
            nameStrong.textContent = pool.name;
            nameCell.append(nameStrong);

            const capCell = row.insertCell();
            const capTag = document.createElement("span");
            capTag.className = "tag tag-accent";
            capTag.textContent = pool.capability === "text" ? "文本 · 输出 token" : pool.capability === "audio" ? "音频 · 朗读 token" : "生图 · 1 点/张";
            capCell.append(capTag);

            const urlCell = row.insertCell();
            urlCell.className = "cell-mono cell-wrap";
            urlCell.textContent = pool.baseUrl;

            const modelsCell = row.insertCell();
            const chipBox = document.createElement("div");
            chipBox.className = "model-chips";
            for (const m of pool.models.slice(0, 4)) {
                const tag = document.createElement("span");
                tag.className = "tag tag-mono";
                tag.textContent = m;
                chipBox.append(tag);
            }
            if (pool.models.length > 4) {
                const more = document.createElement("span");
                more.className = "tag";
                more.textContent = `+${pool.models.length - 4}`;
                chipBox.append(more);
            }
            modelsCell.append(chipBox);

            const defaultCell = row.insertCell();
            defaultCell.className = "cell-mono";
            defaultCell.textContent = pool.defaultModel || "—";

            const statusCell = row.insertCell();
            const badge = document.createElement("span");
            badge.className = pool.enabled ? "badge badge-ok" : "badge badge-muted";
            badge.textContent = pool.enabled ? "已启用" : "已停用";
            statusCell.append(badge);

            const actions = document.createElement("div");
            actions.className = "row-actions";
            const editButton = document.createElement("button");
            editButton.type = "button";
            editButton.className = "secondary btn-sm";
            editButton.textContent = "编辑";
            editButton.onclick = () => edit(pool);
            const deleteButton = document.createElement("button");
            deleteButton.type = "button";
            deleteButton.className = "secondary btn-sm danger";
            deleteButton.textContent = "删除";
            deleteButton.onclick = async () => {
                if (!window.confirm(`确认删除官方渠道「${pool.name}」？删除后将无法继续通过该渠道生成，历史流水仍会保留。`)) return;
                deleteButton.disabled = true;
                try {
                    await request(`trial/pools/${pool.id}`, { method: "DELETE" });
                    if (current?.id === pool.id) close();
                    if (session()) {
                        await open();
                        notify(`已删除官方渠道「${pool.name}」。`, false, true);
                    }
                } catch (error) {
                    if (session() === active) notify(error.message, true, true);
                } finally { deleteButton.disabled = false; }
            };
            actions.append(editButton, deleteButton);
            row.insertCell().append(actions);
        }
    }

    for (const chip of document.querySelectorAll("[data-pool-filter]")) {
        chip.addEventListener("click", () => {
            capabilityFilter = chip.dataset.poolFilter;
            for (const other of document.querySelectorAll("[data-pool-filter]")) {
                other.setAttribute("aria-pressed", String(other === chip));
            }
            renderRows();
        });
    }

    models.oninput = enabled.onchange = capability.onchange = options;
    base.oninput = () => { $("pool-http").hidden = !/^http:/i.test(base.value); };
    $("pool-add").onclick = () => edit();
    $("pool-cancel").onclick = close;
    let active;
    async function open() {
        active = session();
        try {
            const pools = await request("trial/pools");
            if (session() !== active) return;
            allPools = Array.isArray(pools) ? pools : [];
            renderSummary();
            renderRows();
        } catch (error) {
            if (session() === active) notify(error.message, true, true);
        }
    }
    form.onsubmit = async event => {
        event.preventDefault();
        const editing = current;
        const catalog = voices.collect();
        if (!catalog) return;
        if (!$("pool-http").hidden && !window.confirm("HTTP 将明文传输渠道密钥和生成内容，确认使用该地址？")) return;
        const submit = document.querySelector('button[form="pool-form"][type="submit"]');
        if (submit) submit.disabled = true;
        try {
            await request("trial/pools", {
                method: "PUT", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    id: editing.id, textModels: text.collect(), voices: catalog, capability: capability.value, name: title.value, baseUrl: base.value, apiKey: key.value,
                    models: names(), defaultModel: preferred.value, enabled: enabled.checked,
                }),
            });
            if (current === editing) close();
            if (session()) {
                await open();
                showToast(editing.id ? "渠道配置已更新" : "新渠道已添加", "ok");
            }
        } catch (error) {
            if (editing === current) notify(error.message, true, true);
        } finally { if (submit) submit.disabled = false; }
    };
    return { open, reset() { close(); allPools = []; capabilityFilter = "all"; list.replaceChildren(); $("pools-summary")?.replaceChildren(); notify(""); } };
}
