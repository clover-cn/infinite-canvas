export function setupVoices(names, capability, notify) {
    const panel = document.getElementById("pool-voices");
    const model = document.getElementById("voice-model");
    const rows = document.getElementById("voice-rows");
    const input = document.getElementById("voice-import");
    const drafts = new Map();

    function render(focusIndex) {
        const items = drafts.get(model.value) ?? [];
        rows.replaceChildren();
        items.forEach((item, index) => {
            const row = document.createElement("div");
            row.className = "date-form";
            const radio = document.createElement("input");
            radio.type = "radio";
            radio.name = "preferredVoice";
            radio.checked = item.preferred;
            radio.onchange = () => items.forEach(entry => { entry.preferred = entry === item; });
            const label = document.createElement("label");
            label.append(radio, "默认");
            row.append(label);
            for (const [key, title] of [["label", "显示名称"], ["value", "voice 值"]]) {
                const field = document.createElement("input");
                field.type = "text";
                field.value = item[key];
                field.placeholder = title;
                field.setAttribute("aria-label", `第 ${index + 1} 个音色的${title}`);
                field.oninput = () => { item[key] = field.value; };
                row.append(field);
            }
            for (const [title, offset] of [["上移", -1], ["下移", 1], ["删除", 0]]) {
                const button = document.createElement("button");
                button.type = "button";
                button.className = offset ? "secondary" : "secondary danger";
                button.textContent = title;
                button.disabled = !items[index + offset];
                button.onclick = () => {
                    items.splice(index, 1);
                    if (offset) items.splice(index + offset, 0, item);
                    else if (item.preferred && items.length) items[0].preferred = true;
                    render(index + offset);
                };
                row.append(button);
            }
            rows.append(row);
            if (focusIndex === index) row.querySelector("input[type=text]").focus();
        });
    }

    function sync() {
        const selected = model.value;
        const models = capability.value === "audio" ? names() : [];
        panel.hidden = !models.length;
        model.replaceChildren(...models.map(name => new Option(name, name)));
        if (models.includes(selected)) model.value = selected;
        render();
    }

    function append(entries) {
        const items = drafts.get(model.value) ?? [];
        const start = items.length;
        for (const entry of entries) items.push({ ...entry, preferred: !items.length });
        drafts.set(model.value, items);
        render(start);
        notify("");
    }

    model.onchange = () => render();
    document.getElementById("voice-add").onclick = () => append([{ label: "", value: "" }]);
    document.getElementById("voice-append").onclick = () => {
        const entries = input.value.split(/\r?\n/).filter(line => line.trim()).map(line => {
            const [label, value, ...extra] = line.split(/[|\t]/).map(part => part.trim());
            return { label, value: extra.length ? "" : value };
        });
        if (!entries.length || entries.some(item => !item.label || !item.value)) return notify("请按「显示名称 | voice 值」每行填写一个音色。", true);
        append(entries);
        input.value = "";
    };

    return {
        sync,
        reset(catalog = {}) {
            drafts.clear();
            input.value = "";
            model.replaceChildren();
            rows.replaceChildren();
            for (const [name, list] of Object.entries(catalog)) {
                drafts.set(name, list.options.map(item => ({ ...item, preferred: item.value === list.defaultVoice })));
            }
        },
        collect() {
            if (capability.value !== "audio") return {};
            const result = Object.create(null);
            for (const name of names()) {
                const items = drafts.get(name);
                if (!items?.length) continue;
                const options = items.map(item => ({ label: item.label.trim(), value: item.value.trim() }));
                const seen = new Set();
                for (const [index, item] of options.entries()) {
                    if (!item.label || !item.value || seen.has(item.value)) {
                        model.value = name;
                        render(index);
                        notify(`请检查「${name}」第 ${index + 1} 行，名称和 voice 不能为空，voice 不可重复。`, true);
                        return;
                    }
                    seen.add(item.value);
                }
                result[name] = { options, defaultVoice: items.find(item => item.preferred).value.trim() };
            }
            return result;
        },
    };
}
