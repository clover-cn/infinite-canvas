export function setupAnnouncementAdmin(request, getSession) {
    const form = document.getElementById("announcement-form");
    const state = document.getElementById("announcement-state");
    const title = document.getElementById("announcement-current-title");
    const content = document.getElementById("announcement-current-content");
    const message = document.getElementById("announcement-message");
    const refresh = document.getElementById("announcement-refresh");
    const edit = document.getElementById("announcement-edit");
    const withdraw = document.getElementById("announcement-withdraw");
    const publish = form.querySelector("button[type=submit]");
    let current;
    let busy = false;

    function render() {
        state.textContent = current?.publishedAt ? `已发布 · ${new Date(current.publishedAt).toLocaleString("zh-CN")}`
            : current ? "已撤下" : "暂无公告";
        title.textContent = current?.title ?? "";
        content.textContent = current?.content ?? "";
        title.hidden = content.hidden = edit.hidden = !current;
        withdraw.hidden = !current?.publishedAt;
        refresh.disabled = edit.disabled = withdraw.disabled = publish.disabled = busy;
    }

    function status(text, error = false) {
        message.textContent = text;
        message.toggleAttribute("data-error", error);
    }

    async function run(path, options, pending, success = "") {
        const active = getSession();
        if (!active || busy) return false;
        busy = true;
        render();
        status(pending);
        try {
            const next = await request(path, options, active);
            if (getSession() !== active) return false;
            current = next;
            status(success);
            return true;
        } catch (error) {
            if (getSession() === active) status(error.message, true);
            return false;
        } finally {
            if (getSession() === active) {
                busy = false;
                render();
            }
        }
    }

    const open = () => void run("announcement", {}, "正在读取公告…");
    refresh.addEventListener("click", open);
    edit.addEventListener("click", () => {
        if (!current) return;
        form.elements.title.value = current.title;
        form.elements.content.value = current.content;
        form.elements.title.focus();
    });
    withdraw.addEventListener("click", async () => {
        if (!current?.publishedAt) return;
        if (await run(`announcement/${encodeURIComponent(current.id)}/withdraw`, { method: "POST" }, "正在撤下…", "公告已撤下。")) {
            edit.focus();
        }
    });
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        void run("announcement", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(Object.fromEntries(new FormData(form))),
        }, "正在发布…", "公告已发布。");
    });

    return {
        open,
        reset() {
            current = undefined;
            busy = false;
            form.reset();
            status("");
            render();
        },
    };
}
