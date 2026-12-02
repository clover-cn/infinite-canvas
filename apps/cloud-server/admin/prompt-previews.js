export function createPromptPreviews(readImage) {
    let controller = new AbortController();
    const pending = new Map();
    const objectUrls = new Set();
    const tasks = new Map();
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            observer.unobserve(entry.target);
            const load = tasks.get(entry.target);
            tasks.delete(entry.target);
            void load?.();
        }
    });

    function clear() {
        controller.abort();
        controller = new AbortController();
        observer?.disconnect();
        tasks.clear();
        pending.clear();
        for (const url of objectUrls) URL.revokeObjectURL(url);
        objectUrls.clear();
    }

    function previewUrl(source, signal) {
        if (!pending.has(source)) {
            const request = Promise.resolve(source instanceof File ? source : readImage(source, signal)).then((blob) => {
                signal.throwIfAborted();
                const url = URL.createObjectURL(blob);
                objectUrls.add(url);
                return url;
            });
            pending.set(source, request);
        }
        return pending.get(source);
    }

    function tile(source, label, compact = false) {
        const figure = document.createElement("figure");
        figure.className = compact ? "prompt-image-tile prompt-image-compact" : "prompt-image-tile";
        const frame = document.createElement("div");
        frame.className = "prompt-image-frame";
        const note = document.createElement("span");
        note.className = "hint";
        note.textContent = source ? "等待加载" : "无封面";
        frame.append(note);
        figure.append(frame);
        if (!compact) {
            const caption = document.createElement("figcaption");
            caption.textContent = label;
            figure.append(caption);
        }
        if (!source) return figure;

        const { signal } = controller;
        const load = async () => {
            note.textContent = "正在加载…";
            try {
                const url = await previewUrl(source, signal);
                signal.throwIfAborted();
                const image = document.createElement("img");
                image.alt = label;
                image.src = url;
                await image.decode();
                if (signal.aborted) return;
                const link = document.createElement("a");
                link.href = url;
                link.target = "_blank";
                link.rel = "noreferrer";
                link.setAttribute("aria-label", `打开${label}大图`);
                link.append(image);
                frame.replaceChildren(link);
            } catch (error) {
                if (signal.aborted) return;
                note.textContent = "预览失败";
                note.title = error.message;
            }
        };
        if (observer) {
            tasks.set(frame, load);
            observer.observe(frame);
        } else void load();
        return figure;
    }

    return { tile, clear };
}
