import { z } from "zod";

export const pageId = "comic-book:studio";
export const layouts = {
    "六格漫画": [3, 2], "四格漫画": [2, 2], "竖排四格": [1, 4], "双页绘本": [2, 1], "单页绘本": [1, 1],
} as const;
export const sizes = { "1:1": [1024, 1024], "4:3": [1024, 768], "3:4": [768, 1024] } as const;
export type Bubble = { text: string; x: number; y: number; size: number; shape: "对白" | "旁白" };
export type Role = { id: string; name: string; look: string; portrait: string };
export function bubble(text = "", index = 0): Bubble {
    return { text, x: index % 2 ? 0.65 : 0.35, y: index % 2 ? 0.77 : 0.16, size: 40, shape: "对白" };
}
export function panel() {
    return {
        id: crypto.randomUUID(), scene: "", cast: [] as string[], bubbles: [] as Bubble[],
        narration: "", sketch: "", image: "", audio: "", spoken: "",
    };
}
export type Panel = ReturnType<typeof panel>;
export function newBook() {
    return {
        id: crypto.randomUUID(), title: "未命名故事", story: "", style: "水彩绘本", layout: "六格漫画" as keyof typeof layouts,
        size: "1:1" as keyof typeof sizes, roles: [] as Role[], panels: Array.from({ length: 6 }, panel),
        textModel: "", imageModel: "", audioModel: "", voice: "", sample: "", continuity: true,
    };
}
export type Book = ReturnType<typeof newBook>;

export function pages(book: Book) {
    const [cols, rows] = layouts[book.layout];
    const count = cols * rows;
    return Array.from({ length: Math.ceil(book.panels.length / count) }, (_, i) => book.panels.slice(i * count, (i + 1) * count));
}

export function scriptPrompt(book: Book) {
    const sketches = book.panels.flatMap((p, i) => p.sketch ? [i + 1] : []);
    return [
        "你是漫画编剧。只输出 JSON 对象，不要解释。格式为",
        '{"title":"书名","roles":[{"name":"角色名","look":"外形、服装、颜色"}],"panels":[{"scene":"构图、场景、动作与镜头","cast":["角色名"],"dialogue":["一句短对白"],"narration":"适合朗读的旁白"}]}',
        "严格输出 " + book.panels.length + " 格，按顺序完整讲述故事。角色名唯一，cast 只列本格出场角色。场景描述用角色名指代人物，不重复外形。无对白用空数组。用中文。",
        "画风：" + book.style, "故事：" + book.story,
        "沿用已有角色：" + JSON.stringify(book.roles.map(({ name, look }) => ({ name, look }))),
        "已有画面要求：" + JSON.stringify(book.panels.map(p => p.scene)),
        sketches.length ? "附图依次为这些格的手绘草图，尊重其构图和角色动作：" + sketches.join("、") : "",
    ].join("\n");
}

const name = z.string().trim().min(1);
const script = z.object({
    title: name, roles: z.array(z.object({ name, look: name })),
    panels: z.array(z.object({ scene: name, cast: z.array(name), dialogue: z.array(z.string()), narration: z.string() })),
});

export function readScript(book: Book, text: string): Book {
    let data;
    try {
        data = script.parse(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)));
    } catch { throw new Error("模型返回的分镜格式不完整，请更换文本模型或调整故事。原稿已保留。"); }
    if (data.panels.length !== book.panels.length) throw new Error("模型返回了 " + data.panels.length + " 格，需要 " + book.panels.length + " 格。请调整分镜或重试。");
    const roles = data.roles.map(role => book.roles.find(r => r.name === role.name) ?? { ...role, id: crypto.randomUUID(), portrait: "" });
    if (new Set(roles.map(r => r.name)).size !== roles.length) throw new Error("分镜角色重名，请让角色使用不同名字。");
    const panels = data.panels.map((p, i) => ({
        ...panel(), scene: p.scene, narration: p.narration, sketch: book.panels[i].sketch,
        bubbles: p.dialogue.filter(s => s.trim()).map(bubble),
        cast: p.cast.map(who => {
            const role = roles.find(r => r.name === who);
            if (!role) throw new Error("分镜中缺少角色设定：" + who);
            return role.id;
        }),
    }));
    return { ...book, id: crypto.randomUUID(), title: data.title, roles, panels };
}

export function replaceRole(book: Book, id: string, patch: Partial<Role>): Book {
    const old = book.roles.find(r => r.id === id)!;
    const roles = book.roles.map(r => r.id === id ? { ...r, ...patch } : r);
    if (!patch.name || !old.name || patch.name === old.name) return { ...book, roles };
    const swap = (text: string) => text.split(old.name).join(patch.name!);
    const panels = book.panels.map(p => !p.cast.includes(id) ? p : {
        ...p, scene: swap(p.scene), narration: swap(p.narration), bubbles: p.bubbles.map(b => ({ ...b, text: swap(b.text) })),
    });
    return { ...book, panels, roles };
}

export function pictureRequest(book: Book, p: Panel) {
    const roles = book.roles.filter(r => p.cast.includes(r.id));
    const portraits = [...new Set(roles.map(r => r.portrait).filter(Boolean))];
    const notes = [
        book.style + "，单幅完整插画，不拼图，不画边框、气泡、水印、对白或任何文字。",
        p.scene, ...roles.map(r => r.name + "的固定造型：" + r.look),
        ...portraits.map((key, i) => "参考图" + (i + 1) + "中的" + roles.filter(r => r.portrait === key).map(r => r.name).join("、") + "，保持人物外貌服装和配色一致。"),
        p.sketch && "最后一张是该格手绘分镜，严格依照标注、构图和姿态完成精绘，去掉辅助线。",
    ];
    return { prompt: notes.filter(Boolean).join("\n"), keys: [...portraits, ...(p.sketch ? [p.sketch] : [])] };
}

export function reading(p: Panel) {
    return [p.narration, ...p.bubbles.map(b => b.text)].map(t => t.trim()).filter(Boolean).join("\n");
}

export function assets(books: Book[]) {
    const keys = books.flatMap(b => [b.sample, ...b.roles.map(r => r.portrait), ...b.panels.flatMap(p => [p.image, p.sketch, p.audio])]);
    return new Set(keys.filter(Boolean));
}
