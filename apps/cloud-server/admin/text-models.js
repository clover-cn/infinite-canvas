const scripts = [
    ["openai-text", "Responses"], ["openai-chat-text", "Chat Completions"],
    ["anthropic-text", "Messages · Claude"], ["gemini-text", "Gemini"], ["agnes-text", "Agnes"],
];

export function setupTextModels(names, capability) {
    const panel = document.getElementById("pool-text");
    const list = document.getElementById("pool-text-models");
    const drafts = new Map();

    function sync() {
        const models = capability.value === "text" ? names() : [];
        panel.hidden = !models.length;
        list.replaceChildren();
        for (const name of models) {
            const draft = drafts.get(name) ?? { contextWindow: 258000, maxInput: 225232, maxOutput: 32768 };
            drafts.set(name, draft);
            const card = document.createElement("div");
            card.className = "pool-model-card";
            const head = document.createElement("div");
            head.className = "pool-model-card-head";
            const title = document.createElement("strong");
            title.textContent = name;
            head.append(title);
            const grid = document.createElement("div");
            grid.className = "form-grid";
            const toggles = document.createElement("div");
            toggles.className = "inline-toolbar";
            function field(key, label, type) {
                const wrapper = document.createElement("label");
                const control = document.createElement(type === "select" ? "select" : "input");
                if (type === "select") {
                    control.add(new Option("选择协议", ""));
                    for (const [id, text] of scripts) control.add(new Option(text, id));
                } else control.type = type;
                if (type === "checkbox") {
                    wrapper.className = "toggle";
                    control.checked = Boolean(draft[key]);
                    wrapper.append(control, label);
                    toggles.append(wrapper);
                } else {
                    control.required = true;
                    if (type === "number") control.min = "1";
                    control.value = draft[key] ?? "";
                    wrapper.append(label, control);
                    grid.append(wrapper);
                }
                control.oninput = () => {
                    draft[key] = type === "number" ? (Number.isSafeInteger(control.valueAsNumber) ? control.valueAsNumber : null)
                        : type === "checkbox" ? control.checked : control.value;
                };
            }
            field("scriptId", "调用协议", "select");
            field("contextWindow", "上下文窗口（token）", "number");
            field("maxInput", "最大输入 token", "number");
            field("maxOutput", "最大输出 token", "number");
            field("vision", "图片理解", "checkbox");
            field("tools", "工具调用", "checkbox");
            head.append(toggles);
            card.append(head, grid);
            list.append(card);
        }
    }
    return {
        sync,
        reset(settings) {
            drafts.clear();
            list.replaceChildren();
            if (!settings) return;
            for (const [name, draft] of Object.entries(settings)) drafts.set(name, { ...draft });
        },
        collect: () => Object.fromEntries(names().map(name => [name, drafts.get(name)])),
    };
}
