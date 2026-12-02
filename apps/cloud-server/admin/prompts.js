import { createPromptPreviews } from "./prompt-previews.js";

const $ = (id) => document.getElementById(`prompt-${id}`);
const pageSize = 10;

function node(tag, text, className) {
    const element = document.createElement(tag);
    element.textContent = text ?? "";
    if (className) element.className = className;
    return element;
}

function action(text, click) {
    const button = node("button", text, "secondary");
    button.type = "button";
    button.addEventListener("click", click);
    return button;
}

const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export function setupPromptAdmin(request, getSession) {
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
    const selected = new Set();
    const readImage = (url, signal) => {
        const active = getSession();
        if (!active) throw new Error("请先登录。");
        return request("prompts/image-preview", { ...json("POST", { url }), signal }, active, "blob");
    };
    const candidateImages = createPromptPreviews(readImage);
    const editorImages = createPromptPreviews(readImage);

    function status(message, error = false) {
        $("status").textContent = message;
        $("status").toggleAttribute("data-error", error);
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
            if (operation === token) status(response ?? "");
        } catch (error) {
            if (operation === token) status(error.message, true);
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
        sourceForm.hidden = false;
        sourceForm.reset();
        $("source-heading").textContent = source ? "编辑来源" : "新增来源";
        for (const key of ["name", "url", "homepage"]) sourceForm.elements[key].value = source?.[key] ?? "";
        sourceForm.elements.enabled.checked = source?.enabled ?? true;
        sourceForm.elements.enabled.disabled = !source;
        sourceForm.elements.name.focus();
    }

    function renderSources() {
        $("source-list").replaceChildren(...sourceRows.map(({ source, count, fetched_at: fetchedAt }) => {
            const row = node("article", "", "prompt-row");
            const buttons = node("div", "", "form-actions");
            const open = action("查看", () => void run((api) => openSource(api, source, false)));
            open.setAttribute("aria-pressed", String(selectedSource?.id === source.id));
            const refresh = action("拉取", () => void run((api) => openSource(api, source, true), `正在拉取「${source.name}」…`));
            refresh.disabled = !source.enabled;
            buttons.append(open, refresh, action("编辑", () => editSource(source)));
            const synced = fetchedAt ? ` · ${new Date(fetchedAt).toLocaleString("zh-CN")}` : "";
            row.append(node("strong", source.name), node("p", `${source.enabled ? "已启用" : "已停用"} · ${count} 条${synced}`, "hint"), buttons);
            return row;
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
        candidates = result.candidates;
        selected.clear();
        page = 0;
        $("candidate-search").value = "";
        renderCandidates();
        if (refresh) await loadSources(api);
        else renderSources();
        $("candidate-search").focus();
        return refresh ? `已拉取 ${candidates.length} 条候选。` : "";
    }

    function renderCandidateCount(total) {
        $("candidate-count").textContent = `${total} 条匹配 · 已选 ${selected.size} 条`;
        $("import").disabled = !selected.size || !selectedSource?.enabled;
    }

    function renderCandidates() {
        candidateImages.clear();
        $("candidate-title").textContent = selectedSource?.name ?? "候选提示词";
        $("candidate-panel").hidden = !selectedSource;
        $("choose-source").hidden = Boolean(selectedSource);
        if (!selectedSource) {
            $("candidate-list").replaceChildren();
            return;
        }
        const query = $("candidate-search").value.trim().toLowerCase();
        const results = candidates.filter((item) => [item.title, item.prompt, ...item.tags].some((value) => value.toLowerCase().includes(query)));
        const pages = Math.max(1, Math.ceil(results.length / pageSize));
        page = Math.min(page, pages - 1);
        renderCandidateCount(results.length);
        const rows = results.slice(page * pageSize, (page + 1) * pageSize).map((item) => {
            const row = node("article", "", "prompt-row prompt-candidate");
            const content = node("div", "", "prompt-candidate-body");
            const select = node("label", "", "toggle");
            const check = node("input");
            check.type = "checkbox";
            check.checked = selected.has(item.id);
            check.disabled = !selectedSource.enabled;
            check.addEventListener("change", () => {
                if (check.checked) selected.add(item.id);
                else selected.delete(item.id);
                renderCandidateCount(results.length);
            });
            select.append(check, node("span", item.title));
            const details = node("details");
            const cover = item.coverUrl || item.referenceImageUrls[0];
            const references = [...new Set(item.referenceImageUrls)].filter((url) => url && url !== cover);
            details.append(node("summary", references.length ? `查看提示词和 ${references.length} 张参考图` : "查看提示词", "hint"), node("pre", item.prompt));
            if (references.length) {
                const gallery = node("div", "", "prompt-image-gallery");
                gallery.append(...references.map((url, index) => candidateImages.tile(url, `参考图 ${index + 1}`)));
                details.append(gallery);
            }
            content.append(select, details);
            if (item.tags.length) content.append(node("p", item.tags.join(" · "), "hint"));
            row.append(candidateImages.tile(cover, `${item.title}封面`, true), content);
            return row;
        });
        $("candidate-list").replaceChildren(...(rows.length ? rows : [node("p", "暂无匹配的候选提示词。", "hint")]));
        $("candidate-page").textContent = `第 ${page + 1} / ${pages} 页`;
        $("candidate-prev").disabled = page === 0;
        $("candidate-next").disabled = page + 1 >= pages;
    }

    function renderEntries() {
        const query = $("library-search").value.trim().toLowerCase();
        const results = entryRows.filter(({ draft }) => [draft.title, ...draft.tags].some((value) => value.toLowerCase().includes(query)));
        const rows = results.map((entry) => {
            const row = node("article", "", "prompt-row");
            const open = action(entry.draft.title, () => { if (!operation) editEntry(entry); });
            open.setAttribute("aria-pressed", String(editingEntry?.id === entry.id));
            row.append(open, node("p", entry.published ? "已发布" : "草稿", "hint"));
            return row;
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
        $("unpublish").hidden = !entry?.published;
        const attribution = $("entry-attribution");
        attribution.hidden = !draft?.author && !draft?.sourceUrl;
        attribution.replaceChildren();
        if (draft?.author) attribution.append(`作者 ${draft.author} `);
        if (draft?.sourceUrl) {
            const link = node("a", "查看原出处");
            link.href = draft.sourceUrl;
            link.target = "_blank";
            link.rel = "noreferrer";
            attribution.append(link);
        }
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
        $("draft-images").replaceChildren(...(tiles.length ? tiles : [node("p", "填写图片地址或选择图片后可预览。", "hint")]));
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
    $("source-new").addEventListener("click", () => editSource());
    $("source-cancel").addEventListener("click", () => { if (!operation) sourceForm.hidden = true; });
    sourceForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void run(async (api) => {
            const values = Object.fromEntries(new FormData(sourceForm));
            const previousUrl = editingSource?.url;
            const updated = await api(editingSource ? `sources/${encodeURIComponent(editingSource.id)}` : "sources",
                json(editingSource ? "PUT" : "POST", { ...values, enabled: sourceForm.elements.enabled.checked }));
            sourceForm.hidden = true;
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
    $("import").addEventListener("click", () => void run(async (api) => {
        const ids = await api(`sources/${encodeURIComponent(selectedSource.id)}/import`, json("POST", { ids: [...selected] }));
        selected.clear();
        renderCandidates();
        setTab("library");
        await loadEntries(api);
        editEntry(entryRows.find((entry) => entry.id === ids[0]));
        return `已打开所选条目，共 ${ids.length} 条。`;
    }, "正在选入草稿…"));
    $("library-search").addEventListener("input", renderEntries);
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
        if (!file) { status("请选择要上传的图片。", true); return; }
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
        $("unpublish").hidden = true;
        await loadEntries(api);
        return "已下架，条目保留为草稿。";
    }, "正在下架…"));

    return {
        open: () => void run(tab === "sources" ? loadSources : loadEntries),
        reset() {
            operation = undefined;
            $("status").closest("section").removeAttribute("aria-busy");
            setTab("sources");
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
            sourceForm.hidden = draftForm.hidden = true;
            $("editor-empty").hidden = false;
            $("entry-attribution").replaceChildren();
            renderSources();
            renderCandidates();
            renderEntries();
            status("");
        },
    };
}
