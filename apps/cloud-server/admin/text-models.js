const scripts = [
    ["openai-text", "Responses"], ["openai-chat-text", "Chat Completions"],
    ["anthropic-text", "Messages · Claude"], ["gemini-text", "Gemini"], ["agnes-text", "Agnes"],
];

export function setupTextModels(names, capability, request) {
    const panel = document.getElementById("pool-text");
    const list = document.getElementById("pool-text-models");
    const drafts = new Map();
    let rates;

    function sync() {
        const models = capability.value === "text" ? names() : [];
        panel.hidden = !models.length;
        list.replaceChildren();
        for (const name of models) {
            const draft = drafts.get(name) ?? { contextWindow: 258000, maxInput: 225232, maxOutput: 32768 };
            drafts.set(name, draft);
            const title = document.createElement("strong");
            title.textContent = name;
            const row = document.createElement("div");
            row.className = "date-form";
            const hint = document.createElement("p");
            hint.className = "hint";
            const estimate = () => {
                if (!rates || !draft.maxInput || !draft.maxOutput) {
                    hint.textContent = "";
                    return;
                }
                const input = BigInt(rates.inputRate), output = BigInt(rates.outputRate);
                const unit = input * output;
                const points = (BigInt(draft.maxInput) * output + BigInt(draft.maxOutput) * input + unit - 1n) / unit;
                hint.textContent = `每次预留 ${points} 点 · 输入 ${input} token/点 · 输出 ${output} token/点`;
            };
            function field(key, label, type) {
                const wrapper = document.createElement("label");
                const control = document.createElement(type === "select" ? "select" : "input");
                if (type === "select") {
                    control.add(new Option("选择协议", ""));
                    for (const [id, text] of scripts) control.add(new Option(text, id));
                } else control.type = type;
                if (type === "checkbox") control.checked = Boolean(draft[key]);
                else {
                    control.required = true;
                    if (type === "number") control.min = "1";
                    control.value = draft[key] ?? "";
                }
                control.oninput = () => {
                    draft[key] = type === "number" ? (Number.isSafeInteger(control.valueAsNumber) ? control.valueAsNumber : null)
                        : type === "checkbox" ? control.checked : control.value;
                    estimate();
                };
                wrapper.append(label, control);
                row.append(wrapper);
            }
            field("scriptId", "调用协议", "select");
            field("contextWindow", "上下文窗口（token）", "number");
            field("maxInput", "最大输入 token", "number");
            field("maxOutput", "最大输出 token", "number");
            field("vision", "图片理解", "checkbox");
            field("tools", "工具调用", "checkbox");
            list.append(title, row, hint);
            estimate();
        }
    }
    return {
        sync,
        reset(settings) {
            drafts.clear();
            list.replaceChildren();
            rates = undefined;
            if (!settings) return;
            for (const [name, draft] of Object.entries(settings)) drafts.set(name, { ...draft });
        },
        async loadRates() {
            try {
                rates = await request("trial/settings");
                sync();
            } catch { /* 价格提示不可用时仍可编辑模型。 */ }
        },
        collect: () => Object.fromEntries(names().map(name => [name, drafts.get(name)])),
    };
}
