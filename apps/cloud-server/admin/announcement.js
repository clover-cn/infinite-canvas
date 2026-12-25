import { showToast } from "./ui.js";

/** 云服务后台「公告管理」：单编辑器 + 右侧客户端实时预览，明确区分编辑当前公告与新建替换。 */
export function setupAnnouncementAdmin(request, getSession) {
    const $ = (id) => document.getElementById(`announcement-${id}`);
    const form = $("form");
    const titleInput = form.elements.title;
    const contentInput = form.elements.content;
    const state = $("state");
    const liveHint = $("live-hint");
    const formHeading = $("form-heading");
    const formHint = $("form-hint");
    const resetBtn = $("reset");
    const newBtn = $("new");
    const withdrawBtn = $("withdraw");
    const refreshBtn = $("refresh");
    const submitBtn = $("submit");
    const message = $("message");
    const titleCount = $("title-count");
    const contentCount = $("content-count");
    const previewBadge = $("preview-badge");
    const previewTitle = $("current-title");
    const previewHeading = $("preview-heading");
    const previewContent = $("current-content");

    let current;
    let mode = "edit";
    let busy = false;

    function isDirty() {
        const draftTitle = titleInput.value;
        const draftContent = contentInput.value;
        if (!current) return Boolean(draftTitle.trim() || draftContent.trim());
        return draftTitle !== current.title || draftContent !== current.content;
    }

    function syncPreview() {
        const draftTitle = titleInput.value.trim();
        const draftContent = contentInput.value.trim();
        const dirty = isDirty();

        titleCount.textContent = `${titleInput.value.length} 字`;
        contentCount.textContent = `${contentInput.value.length} 字`;
        previewTitle.textContent = draftTitle || "输入标题后在此预览";
        previewHeading.textContent = draftTitle || "暂无标题";
        previewContent.textContent = draftContent || "输入正文后在此实时预览排版与换行效果。";

        if (!draftTitle && !draftContent) {
            previewBadge.className = "badge badge-muted";
            previewBadge.textContent = "暂无内容";
        } else if (dirty) {
            previewBadge.className = "badge badge-warn";
            previewBadge.textContent = "有未发布修改";
        } else if (current?.publishedAt) {
            previewBadge.className = "badge badge-ok";
            previewBadge.textContent = "与线上一致";
        } else {
            previewBadge.className = "badge badge-muted";
            previewBadge.textContent = "未发布草稿";
        }

        // 仅在编辑与线上不同步时展示还原按钮，减少视觉噪音。
        resetBtn.hidden = !current || !dirty;
    }

    function loadCurrentIntoForm() {
        mode = "edit";
        titleInput.value = current?.title ?? "";
        contentInput.value = current?.content ?? "";
        render();
    }

    function render() {
        if (current?.publishedAt) {
            state.className = "badge badge-ok";
            state.textContent = `线上已发布 · ${new Date(current.publishedAt).toLocaleString("zh-CN")}`;
            liveHint.textContent = `当前标题：${current.title}`;
        } else if (current) {
            state.className = "badge badge-muted";
            state.textContent = "线上已撤下";
            liveHint.textContent = "可修改内容后重新发布，或点击右上角「新建公告」。";
        } else {
            state.className = "badge badge-muted";
            state.textContent = "暂无生效公告";
            liveHint.textContent = "发布后将立即在客户端顶栏展示。";
        }

        if (mode === "new") {
            formHeading.textContent = "新建公告";
            formHint.textContent = current?.publishedAt
                ? "发布后将直接替换当前线上生效的公告。"
                : "填写标题与正文后点击立即发布。";
            submitBtn.textContent = current?.publishedAt ? "发布并替换" : "立即发布";
        } else if (current?.publishedAt) {
            formHeading.textContent = "编辑当前公告";
            formHint.textContent = "直接修改会更新线上公告；若想发全新公告请点击右上角「新建公告」。";
            submitBtn.textContent = "更新并发布";
        } else {
            formHeading.textContent = "发布公告";
            formHint.textContent = "输入内容后可在右侧实时预览客户端效果。";
            submitBtn.textContent = "立即发布";
        }

        withdrawBtn.hidden = !current?.publishedAt;
        refreshBtn.disabled = newBtn.disabled = resetBtn.disabled = withdrawBtn.disabled = submitBtn.disabled = busy;
        syncPreview();
    }

    function status(text, error = false, toast = false) {
        message.textContent = text;
        message.toggleAttribute("data-error", error);
        if (toast && text) showToast(text, error ? "error" : "ok");
    }

    async function run(path, options, pending, success = "", syncForm = false) {
        const active = getSession();
        if (!active || busy) return false;
        busy = true;
        render();
        status(pending);
        try {
            const next = await request(path, options, active);
            if (getSession() !== active) return false;
            current = next;
            if (syncForm) loadCurrentIntoForm();
            status(success, false, Boolean(success));
            return true;
        } catch (error) {
            if (getSession() === active) status(error.message, true, true);
            return false;
        } finally {
            if (getSession() === active) {
                busy = false;
                render();
            }
        }
    }

    const open = () => void run("announcement", {}, "正在读取公告…", "", true);
    refreshBtn.addEventListener("click", open);

    newBtn.addEventListener("click", () => {
        if (busy) return;
        mode = "new";
        titleInput.value = "";
        contentInput.value = "";
        status("");
        render();
        titleInput.focus();
    });

    resetBtn.addEventListener("click", () => {
        if (!current || busy) return;
        loadCurrentIntoForm();
        status("已还原为当前线上内容。");
    });

    titleInput.addEventListener("input", syncPreview);
    contentInput.addEventListener("input", syncPreview);

    withdrawBtn.addEventListener("click", async () => {
        if (!current?.publishedAt) return;
        if (!window.confirm(`确认撤下当前公告「${current.title}」？客户端顶栏将立即隐藏该公告。`)) return;
        if (await run(`announcement/${encodeURIComponent(current.id)}/withdraw`, { method: "POST" }, "正在撤下…", "公告已撤下。")) {
            titleInput.focus();
        }
    });

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const payload = {
            title: titleInput.value.trim(),
            content: contentInput.value.trim(),
        };
        if (!payload.title || !payload.content) {
            status("请填写公告标题和正文。", true, true);
            return;
        }
        const okText = mode === "new" && current?.publishedAt ? "已发布新公告并替换旧公告。" : "公告已发布。";
        await run("announcement", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        }, "正在发布…", okText, true);
    });

    return {
        open,
        reset() {
            current = undefined;
            mode = "edit";
            busy = false;
            form.reset();
            status("");
            render();
        },
    };
}
