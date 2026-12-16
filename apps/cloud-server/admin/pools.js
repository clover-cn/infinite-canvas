export function setupPools(request, session) {
    const $ = id => document.getElementById(id);
    const form = $("pool-form");
    const { title, base, key, models, preferred, enabled } = form.elements;
    const message = $("pool-message");
    const list = $("pool-list");
    const names = () => [...new Set(models.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    let current;
    function notify(text, error = false) {
        message.textContent = text;
        message.toggleAttribute("data-error", error);
    }
    function options() {
        const selected = preferred.value;
        preferred.replaceChildren(new Option("不指定", ""), ...names().map(name => new Option(name, name)));
        preferred.disabled = !enabled.checked;
        preferred.value = enabled.checked && names().includes(selected) ? selected : "";
    }
    function close() {
        form.reset();
        current = undefined;
        $("pool-editor").hidden = true;
    }
    function edit(pool = {}) {
        current = pool;
        $("pool-title").textContent = pool.id ? "编辑渠道" : "新增渠道";
        title.value = pool.name ?? "";
        base.value = pool.baseUrl ?? "";
        key.value = "";
        key.required = !pool.id;
        key.placeholder = pool.id ? "留空保留原密钥" : "填写上游密钥";
        models.value = pool.models?.join("\n") ?? "";
        enabled.checked = pool.enabled ?? true;
        options();
        preferred.value = pool.defaultModel ?? "";
        base.oninput();
        $("pool-editor").hidden = false;
        title.focus();
    }
    models.oninput = enabled.onchange = options;
    base.oninput = () => { $("pool-http").hidden = !/^http:/i.test(base.value); };
    $("pool-add").onclick = () => edit();
    $("pool-cancel").onclick = close;
    async function open() {
        const active = session();
        try {
            const pools = await request("trial/pools");
            if (session() !== active) return;
            list.replaceChildren();
            notify(pools.length ? "" : "尚未配置官方渠道。");
            for (const pool of pools) {
                const row = list.insertRow();
                for (const text of [pool.name, pool.baseUrl, pool.models.join("、"), pool.defaultModel || "—", pool.enabled ? "已启用" : "已停用"]) {
                    row.insertCell().textContent = text;
                }
                const button = document.createElement("button");
                button.className = "secondary";
                button.textContent = "编辑";
                button.onclick = () => edit(pool);
                row.insertCell().append(button);
            }
        } catch (error) {
            if (session() === active) notify(error.message, true);
        }
    }
    form.onsubmit = async event => {
        event.preventDefault();
        const editing = current;
        if (!$("pool-http").hidden && !window.confirm("HTTP 将明文传输渠道密钥和生成内容，确认使用该地址？")) return;
        const submit = form.querySelector("[type=submit]");
        submit.disabled = true;
        try {
            await request("trial/pools", {
                method: "PUT", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    id: editing.id, name: title.value, baseUrl: base.value, apiKey: key.value,
                    models: names(), defaultModel: preferred.value, enabled: enabled.checked,
                }),
            });
            if (current === editing) close();
            if (session()) await open();
        } catch (error) {
            if (editing === current) notify(error.message, true);
        } finally { submit.disabled = false; }
    };
    return { open, reset() { close(); list.replaceChildren(); notify(""); } };
}
