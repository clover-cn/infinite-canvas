import { createPromptPreviews } from "./prompt-previews.js";
import { bindDialogDismiss, closeDialog, copyText, openDialog, showToast } from "./ui.js";

const $ = (id) => document.getElementById(`prompt-${id}`);
const pageSize = 10;

function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
}

function action(text, click, cls = "secondary btn-sm") {
    const button = node("button", text, cls);
    button.type = "button";
    button.addEventListener("click", click);
    return button;
}

const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** 云服务后台「提示词管理」：外部来源抽屉配置、候选多选导入、公共库筛选与结构化编辑。 */
export function setupPromptAdmin(request, getSession) {
    const sourceDrawer = $("source-drawer");
    const sourceForm = $("source-form");
    const draftForm = $("draft-form");
    let sourceRows = [];
    let entryRows = [];
    let selectedSource;
    let editingSource;
    let editingEntry;
    let candidates = [];
    let page = 0;
    let operation;
    let tab = "sources";
    let entryFilter = "all";
    const selected = new Set();

    const readImage = (url, signal) => {
        const active = getSession();
        if (!active) throw new Error("请先登录。");
        return request("prompts/image-preview", { ...json("POST", { url }), signal }, active, "blob");
    };
    const candidateImages = createPromptPreviews(readImage);
    const editorImages = createPromptPreviews(readImage);

    bindDialogDismiss(sourceDrawer);
    $("source-close-x")?.addEventListener("click", () => closeDialog(sourceDrawer));

    function status(message, error = false, toast = false) {
        $("status").textContent = message;
        $("status").toggleAttribute("data-error", error);
        if (toast && message) showToast(message, error ? "error" : "ok");
    }

    function renderSummary() {
        const box = document.getElementById("prompts-summary");
        if (!box) return;
        const enabledSources = sourceRows.filter((row) => row.source.enabled).length;
        const totalCandidates = sourceRows.reduce((sum, row) => sum + Number(row.count || 0), 0);
        const publishedEntries = entryRows.filter((entry) => entry.published).length;
        const draftEntries = entryRows.length - publishedEntries;
        const cards = [
            ["外部来源", String(sourceRows.length), `已启用 ${enabledSources} 个`, true],
            ["来源候选", String(totalCandidates), "已抓取候选总数", false],
            ["公共库已发布", String(publishedEntries), "前台客户端可见", false],
            ["待发布草稿", String(draftEntries), "仅后台可见可编辑", false],
        ];
        box.replaceChildren(...cards.map(([label, val, note, hero]) => {
            const card = document.createElement("article");
            if (hero) card.className = "kpi-hero";
            card.append(node("h2", label), node("strong", val), node("small", note));
            return card;
        }));
    }

    async function run(work, waiting = "正在读取…") {
        const session = getSession();
        if (!session || operation) return;
        const token = operation = Symbol();
        $("status").closest("section").setAttribute("aria-busy", "true");
        status(waiting);
        try {
            const response = await work(async (path, options) => {
                const result = await request(`prompts/${path}`, options, session);
                if (getSession() !== session || operation !== token) throw new Error("会话已关闭。");
                return result;
            });
            if (operation === token) status(response ?? "", false, Boolean(response));
        } catch (error) {
            if (operation === token) status(error.message, true, true);
        } finally {
            if (operation === token) {
                operation = undefined;
                $("status").closest("section").removeAttribute("aria-busy");
            }
        }
    }

    function setTab(next) {
        if (next !== tab) {
            if (next === "sources") {
                editorImages.clear();
                renderCandidates();
            } else {
                candidateImages.clear();
                renderEditorImages();
            }
        }
        tab = next;
        $("sources").hidden = tab !== "sources";
        $("library").hidden = tab !== "library";
        for (const button of document.querySelectorAll("[data-prompt-tab]")) {
            button.setAttribute("aria-pressed", String(button.dataset.promptTab === tab));
        }
    }

    function editSource(source) {
        if (operation) return;
        editingSource = source;
        sourceForm.reset();
        $("source-heading").textContent = source ? "编辑来源" : "新增来源";
        for (const key of ["name", "url", "homepage"]) sourceForm.elements[key].value = source?.[key] ?? "";
        sourceForm.elements.enabled.checked = source?.enabled ?? true;
        sourceForm.elements.enabled.disabled = !source;
        openDialog(sourceDrawer);
        sourceForm.elements.name.focus();
    }

    function renderSources() {
        $("source-count").textContent = `${sourceRows.length} 个`;
        renderSummary();
        if (!sourceRows.length) {
            $("source-list").replaceChildren(node("p", "暂无外部来源，点击右上角「新增来源」。", "hint"));
            return;
        }
        $("source-list").replaceChildren(...sourceRows.map(({ source, count, fetched_at: fetchedAt }) => {
            const isSelected = selectedSource?.id === source.id;
            const card = node("article", undefined, isSelected ? "prompt-source-card is-selected" : "prompt-source-card");
            const head = node("div", undefined, "prompt-card-head");
            head.append(
                node("strong", source.name, "prompt-card-title"),
                node("span", source.enabled ? "已启用" : "已停用", source.enabled ? "badge badge-ok" : "badge badge-muted"),
            );
            const synced = fetchedAt ? new Date(fetchedAt).toLocaleString("zh-CN") : "尚未拉取";
            const meta = node("p", `${count} 条候选 · ${synced}`, "hint");
            const buttons = node("div", undefined, "prompt-card-actions");
            const open = action("查看候选", () => void run((api) => openSource(api, source, false)), isSelected ? "primary btn-sm" : "secondary btn-sm");
            const refresh = action("拉取", () => void run((api) => openSource(api, source, true), `正在拉取「${source.name}」…`));
            refresh.disabled = !source.enabled;
            buttons.append(open, refresh, action("编辑", () => editSource(source)));
            card.append(head, meta, buttons);
            return card;
        }));
    }

    async function loadSources(api) {
        sourceRows = await api("sources");
        if (selectedSource) selectedSource = sourceRows.find(({ source }) => source.id === selectedSource.id)?.source;
        renderSources();
    }

    async function openSource(api, source, refresh) {
        const endpoint = `sources/${encodeURIComponent(source.id)}`;
        const result = await api(refresh ? `${endpoint}/refresh` : endpoint, refresh ? { method: "POST" } : undefined);
        selectedSource = result.source;
        candidates = Array.isArray(result.candidates) ? result.candidates : [];
        selected.clear();
        page = 0;
        $("candidate-search").value = "";
        renderCandidates();
        if (refresh) await loadSources(api);
        else renderSources();
        $("candidate-search").focus();
        return refresh ? `已拉取 ${candidates.length} 条候选。` : "";
    }

    function filteredCandidates() {
        const query = $("candidate-search").value.trim().toLowerCase();
        return candidates.filter((item) => [item.title, item.prompt, ...(item.tags || [])].some((value) => String(value).toLowerCase().includes(query)));
    }

    function renderCandidateCount(total) {
        $("candidate-count").textContent = `${total} 条匹配 · 已选 ${selected.size} 条`;
        $("import").disabled = !selected.size || !selectedSource?.enabled;
        $("import").textContent = selected.size ? `选入草稿 (${selected.size})` : "选入草稿";
        $("clear-select").hidden = selected.size === 0;
    }

    function renderCandidates() {
        candidateImages.clear();
        $("candidate-title").textContent = selectedSource?.name ?? "候选提示词";
        $("candidate-subtitle").textContent = selectedSource
            ? (selectedSource.homepage || selectedSource.url || "勾选需要的候选条目导入公共库草稿")
            : "从左侧选择一个来源查看候选内容";
        $("candidate-panel").hidden = !selectedSource;
        $("choose-source").hidden = Boolean(selectedSource);
        if (!selectedSource) {
            $("candidate-list").replaceChildren();
            renderCandidateCount(0);
            return;
        }
        const results = filteredCandidates();
        const pages = Math.max(1, Math.ceil(results.length / pageSize));
        page = Math.min(page, pages - 1);
        renderCandidateCount(results.length);
        const pageItems = results.slice(page * pageSize, (page + 1) * pageSize);

        const rows = pageItems.map((item) => {
            const checked = selected.has(item.id);
            const card = node("article", undefined, checked ? "prompt-candidate-card is-checked" : "prompt-candidate-card");
            const content = node("div", undefined, "prompt-candidate-body");
            const select = node("label", undefined, "toggle");
            const check = document.createElement("input");
            check.type = "checkbox";
            check.checked = checked;
            check.disabled = !selectedSource.enabled;
            check.addEventListener("change", () => {
                if (check.checked) selected.add(item.id);
                else selected.delete(item.id);
                card.classList.toggle("is-checked", check.checked);
                renderCandidateCount(results.length);
            });
            select.append(check, node("span", item.title, "prompt-card-title"));

            const details = node("details");
            const cover = item.coverUrl || item.referenceImageUrls?.[0];
            const references = [...new Set(item.referenceImageUrls || [])].filter((url) => url && url !== cover);
            details.append(node("summary", references.length ? `展开提示词与 ${references.length} 张参考图` : "展开提示词"), node("pre", item.prompt));
            if (references.length) {
                const gallery = node("div", undefined, "prompt-image-gallery");
                gallery.append(...references.map((url, index) => candidateImages.tile(url, `参考图 ${index + 1}`)));
                details.append(gallery);
            }
            content.append(select);
            if (item.tags?.length) {
                const tagsWrap = node("div", undefined, "prompt-card-tags");
                for (const tag of item.tags.slice(0, 6)) tagsWrap.append(node("span", tag, "tag"));
                content.append(tagsWrap);
            }
            content.append(details);
            card.append(candidateImages.tile(cover, `${item.title}封面`, true), content);
            return card;
        });

        $("candidate-list").replaceChildren(...(rows.length ? rows : [node("p", "暂无匹配的候选提示词。", "hint")]));
        $("candidate-page").textContent = `第 ${page + 1} / ${pages} 页`;
        $("candidate-prev").disabled = page === 0;
        $("candidate-next").disabled = page + 1 >= pages;
    }

    function syncPromptCharCount() {
        $("text-count").textContent = `${draftForm.elements.prompt.value.length} 字`;
    }

    function renderEntries() {
        const query = $("library-search").value.trim().toLowerCase();
        const results = entryRows.filter((entry) => {
            if (entryFilter === "published" && !entry.published) return false;
            if (entryFilter === "draft" && entry.published) return false;
            if (query && ![entry.draft.title, entry.draft.prompt, ...(entry.draft.tags || [])].some((value) => String(value).toLowerCase().includes(query))) return false;
            return true;
        });
        $("entry-count").textContent = `${results.length} / ${entryRows.length} 条`;
        renderSummary();

        const rows = results.map((entry) => {
            const isSelected = editingEntry?.id === entry.id;
            const card = node("button", undefined, isSelected ? "prompt-entry-card is-selected" : "prompt-entry-card");
            card.type = "button";
            card.addEventListener("click", () => { if (!operation) editEntry(entry); });
            const head = node("div", undefined, "prompt-card-head");
            head.append(
                node("strong", entry.draft.title, "prompt-card-title"),
                node("span", entry.published ? "已发布" : "草稿", entry.published ? "badge badge-ok" : "badge badge-muted"),
            );
            card.append(head);
            if (entry.draft.description || entry.draft.prompt) {
                card.append(node("p", entry.draft.description || entry.draft.prompt, "prompt-card-excerpt"));
            }
            if (entry.draft.tags?.length) {
                const tagsWrap = node("div", undefined, "prompt-card-tags");
                for (const tag of entry.draft.tags.slice(0, 4)) tagsWrap.append(node("span", tag, "tag"));
                card.append(tagsWrap);
            }
            return card;
        });
        $("entry-list").replaceChildren(...(rows.length ? rows : [node("p", "暂无匹配条目。", "hint")]));
    }

    function editEntry(entry, focus = true) {
        editingEntry = entry;
        draftForm.reset();
        draftForm.hidden = false;
        $("editor-empty").hidden = true;
        const draft = entry?.draft;
        for (const key of ["title", "prompt", "description", "coverUrl"]) draftForm.elements[key].value = draft?.[key] ?? "";
        draftForm.elements.tags.value = draft?.tags.join("，") ?? "";
        draftForm.elements.references.value = draft?.referenceImageUrls.join("\n") ?? "";
        $("draft-heading").textContent = entry ? "编辑提示词" : "新建提示词";
        const draftBadge = $("draft-badge");
        if (draftBadge) {
            draftBadge.className = entry?.published ? "badge badge-ok" : "badge badge-muted";
            draftBadge.textContent = entry?.published ? "已发布" : entry ? "草稿" : "新建中";
        }
        $("unpublish").hidden = !entry?.published;
        const attribution = $("entry-attribution");
        attribution.hidden = !draft?.author && !draft?.sourceUrl;
        attribution.replaceChildren();
        if (draft?.author) attribution.append(`作者：${draft.author} `);
        if (draft?.sourceUrl) {
            const link = node("a", "查看原出处");
            link.href = draft.sourceUrl;
            link.target = "_blank";
            link.rel = "noreferrer";
            attribution.append(link);
        }
        syncPromptCharCount();
        renderEntries();
        renderEditorImages();
        if (focus) draftForm.elements.title.focus();
    }

    function renderEditorImages() {
        editorImages.clear();
        const fields = draftForm.elements;
        const tiles = [];
        const cover = fields.coverUrl.value.trim();
        if (cover) tiles.push(editorImages.tile(cover, "封面"));
        const references = [...new Set(fields.references.value.split(/\r?\n/).map((url) => url.trim()).filter(Boolean))];
        tiles.push(...references.map((url, index) => editorImages.tile(url, `参考图 ${index + 1}`)));
        const local = fields.image.files[0];
        if (local) tiles.push(editorImages.tile(local, fields.imageRole.value === "cover" ? "待上传封面" : "待上传参考图"));
        $("draft-images").replaceChildren(...(tiles.length ? tiles : [node("p", "填写图片地址或选择图片后可在此预览。", "hint")]));
    }

    async function loadEntries(api) {
        entryRows = await api("entries");
        renderEntries();
    }

    async function saveDraft(api) {
        const fields = draftForm.elements;
        const entry = editingEntry;
        const values = {
            revision: entry?.revision,
            title: fields.title.value, prompt: fields.prompt.value, description: fields.description.value,
            coverUrl: fields.coverUrl.value,
            tags: fields.tags.value.split(/[,，]/),
            referenceImageUrls: fields.references.value.split(/\r?\n/),
        };
        const result = await api(entry ? `entries/${entry.id}` : "entries", json(entry ? "PUT" : "POST", values));
        editingEntry = result;
        entryRows = [result, ...entryRows.filter(({ id }) => id !== result.id)];
        renderEntries();
        $("unpublish").hidden = !result.published;
        return result;
    }

    for (const button of document.querySelectorAll("[data-prompt-tab]")) {
        button.addEventListener("click", () => {
            if (operation) return;
            setTab(button.dataset.promptTab);
            void run(tab === "sources" ? loadSources : loadEntries);
        });
    }

    for (const chip of document.querySelectorAll("[data-entry-filter]")) {
        chip.addEventListener("click", () => {
            entryFilter = chip.dataset.entryFilter;
            for (const other of document.querySelectorAll("[data-entry-filter]")) {
                other.setAttribute("aria-pressed", String(other === chip));
            }
            renderEntries();
        });
    }

    $("source-new").addEventListener("click", () => editSource());
    $("source-cancel").addEventListener("click", () => closeDialog(sourceDrawer));
    sourceForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void run(async (api) => {
            const values = Object.fromEntries(new FormData(sourceForm));
            const previousUrl = editingSource?.url;
            const updated = await api(editingSource ? `sources/${encodeURIComponent(editingSource.id)}` : "sources",
                json(editingSource ? "PUT" : "POST", { ...values, enabled: sourceForm.elements.enabled.checked }));
            closeDialog(sourceDrawer);
            if (selectedSource?.id === updated.id) {
                selectedSource = updated;
                if (updated.url !== previousUrl) { candidates = []; selected.clear(); }
                renderCandidates();
            }
            await loadSources(api);
            return "来源已保存。";
        }, "正在保存来源…");
    });

    $("candidate-search").addEventListener("input", () => { page = 0; renderCandidates(); });
    $("candidate-prev").addEventListener("click", () => { page -= 1; renderCandidates(); });
    $("candidate-next").addEventListener("click", () => { page += 1; renderCandidates(); });
    $("select-page").addEventListener("click", () => {
        if (!selectedSource?.enabled) return;
        const results = filteredCandidates();
        for (const item of results.slice(page * pageSize, (page + 1) * pageSize)) selected.add(item.id);
        renderCandidates();
    });
    $("clear-select").addEventListener("click", () => {
        selected.clear();
        renderCandidates();
    });
    $("import").addEventListener("click", () => void run(async (api) => {
        const ids = await api(`sources/${encodeURIComponent(selectedSource.id)}/import`, json("POST", { ids: [...selected] }));
        selected.clear();
        renderCandidates();
        setTab("library");
        await loadEntries(api);
        editEntry(entryRows.find((entry) => entry.id === ids[0]));
        return `已选入草稿并打开编辑，共 ${ids.length} 条。`;
    }, "正在选入草稿…"));

    $("library-search").addEventListener("input", renderEntries);
    draftForm.elements.prompt.addEventListener("input", syncPromptCharCount);
    $("copy-text").addEventListener("click", () => void copyText(draftForm.elements.prompt.value, "提示词正文"));
    for (const field of ["coverUrl", "references", "image", "imageRole"]) draftForm.elements[field].addEventListener("change", renderEditorImages);
    $("draft-new").addEventListener("click", () => { if (!operation) editEntry(); });
    draftForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void run(async (api) => {
            const entry = await saveDraft(api);
            editEntry(entry, false);
            return "草稿已保存。";
        }, "正在保存草稿…");
    });
    $("image-upload").addEventListener("click", () => {
        const file = draftForm.elements.image.files[0];
        const role = draftForm.elements.imageRole.value;
        if (!file) { status("请选择要上传的图片。", true, true); return; }
        if (!draftForm.reportValidity()) return;
        void run(async (api) => {
            const entry = await saveDraft(api);
            const query = new URLSearchParams({ role, revision: entry.revision });
            const updated = await api(`entries/${entry.id}/images?${query}`, {
                method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
            });
            await loadEntries(api);
            editEntry(updated, false);
            return "图片已加入草稿。";
        }, "正在上传图片…");
    });
    $("publish").addEventListener("click", () => {
        if (!draftForm.reportValidity()) return;
        void run(async (api) => {
            const entry = await saveDraft(api);
            const result = await api(`entries/${entry.id}/publish`, json("POST", { revision: entry.revision }));
            await loadEntries(api);
            editEntry(result, false);
            return "已发布到公共提示词库。";
        }, "正在保存图片并发布…");
    });
    $("unpublish").addEventListener("click", () => void run(async (api) => {
        editingEntry = await api(`entries/${editingEntry.id}/unpublish`, json("POST", { revision: editingEntry.revision }));
        await loadEntries(api);
        editEntry(editingEntry, false);
        return "已下架，条目保留为草稿。";
    }, "正在下架…"));

    return {
        open: () => void run(async (api) => {
            await Promise.all([loadSources(api), loadEntries(api)]);
        }),
        reset() {
            operation = undefined;
            $("status").closest("section").removeAttribute("aria-busy");
            closeDialog(sourceDrawer);
            setTab("sources");
            entryFilter = "all";
            sourceRows = [];
            entryRows = [];
            candidates = [];
            selected.clear();
            selectedSource = editingSource = editingEntry = undefined;
            sourceForm.reset();
            draftForm.reset();
            editorImages.clear();
            $("draft-images").replaceChildren();
            $("candidate-search").value = "";
            $("library-search").value = "";
            draftForm.hidden = true;
            $("editor-empty").hidden = false;
            $("entry-attribution").replaceChildren();
            renderSources();
            renderCandidates();
            renderEntries();
            status("");
        },
    };
}
