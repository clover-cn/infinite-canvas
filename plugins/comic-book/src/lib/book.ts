import { z } from "zod";
import type { Tail } from "./tail";

export const pageId = "comic-book:studio";
export const layouts = {
    "六格漫画": [3, 2], "四格漫画": [2, 2], "竖排四格": [1, 4], "双页绘本": [2, 1], "单页绘本": [1, 1],
} as const;
export const sizes = { "1:1": [1024, 1024], "4:3": [1024, 768], "3:4": [768, 1024] } as const;
export const dialogueLabels = { native: "AI 原生绘制", editable: "可编辑气泡", none: "无字插画" };
export type DialogueMode = keyof typeof dialogueLabels;
export type Bubble = { text: string; speaker: string; emotion: string; x: number; y: number; size: number; shape: "对白" | "旁白"; tail?: Tail };
export type Role = { id: string; name: string; look: string; portrait: string };
export const pacing = {
    自动: "根据故事复杂度和情节密度安排镜头。",
    精简: "聚焦主线和核心冲突，合并非必要的过渡。",
    标准: "兼顾铺垫、发展、高潮和结局，平衡情节和人物表现。",
    细腻: "展开人物情绪、环境变化和关键动作的过程。",
};
type Stage = { id: number; title: string; summary: string };
export function bubble(text = "", index = 0): Bubble {
    return { text, speaker: "", emotion: "", x: index % 2 ? 0.65 : 0.35, y: index % 2 ? 0.77 : 0.16, size: 40, shape: "对白" };
}
export function panel() {
    return {
        id: crypto.randomUUID(), scene: "", cast: [] as string[], bubbles: [] as Bubble[],
        narration: "", sketch: "", image: "", audio: "", spoken: "",
        dialogueOverride: "" as DialogueMode | "", imageMode: "editable" as DialogueMode, drawnDialogue: "",
        stage: null as Stage | null,
    };
}
export type Panel = ReturnType<typeof panel>;
export function newBook() {
    return {
        id: crypto.randomUUID(), title: "未命名故事", story: "", plannedStory: null as string | null,
        pacing: "自动" as keyof typeof pacing, fixedCount: false, target: null as number | null,
        style: "水彩绘本", layout: "六格漫画" as keyof typeof layouts,
        size: "1:1" as keyof typeof sizes, roles: [] as Role[], panels: Array.from({ length: 6 }, panel),
        textModel: "", imageModel: "", audioModel: "", voice: "", sample: "", continuity: true, wordless: false,
        dialogueMode: "native" as "native" | "editable",
    };
}
export type Book = ReturnType<typeof newBook>;

export function outline(panels: Panel[]) {
    const rows: (Stage & { start: number; end: number })[] = [];
    panels.forEach(({ stage }, i) => {
        if (!stage) return;
        const last = rows.at(-1);
        if (last?.id === stage.id && last.end === i) last.end++;
        else rows.push({ ...stage, start: i + 1, end: i + 1 });
    });
    return rows;
}

export function validTarget(book: Book) {
    return !book.fixedCount || (Number.isSafeInteger(book.target) && Number(book.target) > 0);
}

export function storyPacing(book: Book) {
    return pacing[book.pacing] ? book.pacing : "自动";
}

export function pages(book: Book) {
    const [cols, rows] = layouts[book.layout];
    const count = cols * rows;
    return Array.from({ length: Math.ceil(book.panels.length / count) }, (_, i) => book.panels.slice(i * count, (i + 1) * count));
}

export function scriptPrompt(book: Book) {
    const sketches = book.panels.flatMap((p, i) => p.sketch ? [i + 1] : []);
    return [
        "你是漫画编剧。只输出 JSON 对象，不要解释。格式为",
        `{"title":"书名","roles":[{"name":"角色名","look":"外形、服装、颜色"}],"stages":[{"title":"剧情阶段名","summary":"一句话概括本段事件","panels":[{"scene":"构图、场景、动作与镜头","cast":["角色名"],"dialogue":${book.wordless ? '[]' : '[{"speaker":"角色名","emotion":"语气或情绪","text":"一句短对白"}]'},"narration":"适合朗读的旁白"}]}]}`,
        "先确定主线、核心冲突及结局，再按顺序规划剧情大纲 stages，每段内列出对应分镜。按情节重要性分配格数，给转折和高潮留足镜头，末段交代冲突结果和人物归宿。输出前检查因果连贯、首尾完整。",
        "叙事节奏：" + pacing[storyPacing(book)],
        book.fixedCount
            ? "所有阶段合计严格输出 " + book.target + " 格，按总格数取舍细节，保留结局。"
            : "根据独立事件、场景转换、人物关系、情绪变化和关键动作自主决定分镜总数。简单故事可用极少的镜头，复杂故事充分展开，不受原分镜数量或页面排版限制。",
        "简短创意只补充讲清故事所需的情节，尊重原意和指定结局。不要为凑格重复画面、拆解无意义的动作、添加无关人物或支线，也不要省略关键转折。",
        "每格推进情节、揭示信息或表现情绪变化，交替运用远景、近景和特写，避免重复构图。角色名唯一，cast 只列本格出场角色。场景描述用角色名指代人物，不重复外形。无对白用空数组。用中文。",
        book.wordless
            ? "创作无字漫画。每格 dialogue 必须为空数组，不生成对白或文字框。将台词转为动作、神态和构图，仅凭画面讲清情节。narration 仅供朗读，不含台词。"
            : "对白按发言顺序排列，speaker 必须是本格 cast 中的角色名，emotion 简述说话情绪，text 只写简体中文台词，不加姓名或外层引号。对白符合人物身份和动作，旁白只供朗读，不复述对白。",
        book.story.trim() ? [
            "故事原稿是情节依据：" + JSON.stringify(book.story.trim()),
            "若仅有作品名、地名或关键词，先识别所指典故或篇章，默认改编完整主线，忠于原作人物、时代、关键事件和结局，遵循指定版本，不混用其他改编。仅在用户明确指定片段、续写或改编时按其范围创作。原创主题须有完整起承转合。",
            "角色、分镜和草图仅作辅助，冲突时以原稿为准。",
        ].join("\n") : "根据已有画面和手绘草图推演连贯剧情。",
        "画风仅用于插画：" + book.style + "。scene 只写可见的环境、人物、动作、神态和镜头，不写绘画技法、画风标签、气泡文字或后续剧情。",
        book.roles.length ? "参考角色：" + JSON.stringify(book.roles.map(({ name, look }) => ({ name, look }))) : "",
        book.panels.some(p => p.scene.trim()) ? "参考分镜：" + JSON.stringify(book.panels.map(p => p.scene)) : "",
        sketches.length ? "附图依次为这些格的手绘草图，按全篇格号保留对应分镜、构图和动作：" + sketches.join("、") : "",
    ].filter(Boolean).join("\n");
}

const name = z.string().trim().min(1);
// 编剧偶尔仅返回台词正文，保留文字供用户补选说话人。
const line = z.preprocess(value => typeof value === "string" ? { text: value } : value, z.object({
    speaker: z.string().trim().default(""), emotion: z.string().trim().default(""), text: z.string().trim(),
}));
const script = z.object({
    title: name, roles: z.array(z.object({ name, look: name })),
    stages: z.array(z.object({
        title: name, summary: name,
        panels: z.array(z.object({ scene: name, cast: z.array(name), dialogue: z.array(line).default([]), narration: z.string() })).min(1),
    })).min(1),
});

export function readScript(book: Book, text: string): Book {
    let data;
    try {
        data = script.parse(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)));
    } catch { throw new Error("模型返回的分镜格式不完整，请更换文本模型或调整故事。原稿已保留。"); }
    const shots = data.stages.flatMap(({ title, summary, panels }, id) =>
        panels.map(p => ({ ...p, stage: { id, title, summary } })));
    if (book.fixedCount && shots.length !== book.target) throw new Error("模型返回了 " + shots.length + " 格，需要 " + book.target + " 格。请调整指定格数或重试。");
    if (book.panels.slice(shots.length).some(p => p.sketch)) throw new Error("分镜未覆盖全部参考草图，请指定足够的格数或调整草图顺序。");
    const roles = data.roles.map(role => book.roles.find(r => r.name === role.name) ?? { ...role, id: crypto.randomUUID(), portrait: "" });
    if (new Set(roles.map(r => r.name)).size !== roles.length) throw new Error("分镜角色重名，请让角色使用不同名字。");
    const panels = shots.map((p, i) => ({
        ...panel(), stage: p.stage, scene: p.scene, narration: p.narration, sketch: book.panels[i]?.sketch ?? "",
        bubbles: book.wordless ? [] : p.dialogue.filter(d => d.text).map((d, index) => ({
            ...bubble(d.text, index), emotion: d.emotion,
            speaker: p.cast.includes(d.speaker) ? roles.find(r => r.name === d.speaker)?.id ?? "" : "",
        })),
        cast: p.cast.map(who => {
            const role = roles.find(r => r.name === who);
            if (!role) throw new Error("分镜中缺少角色设定：" + who);
            return role.id;
        }),
    }));
    return { ...book, id: crypto.randomUUID(), plannedStory: book.story.trim(), title: data.title, roles, panels };
}

export function replaceRole(book: Book, id: string, patch: Partial<Role>): Book {
    const old = book.roles.find(r => r.id === id)!;
    const roles = book.roles.map(r => r.id === id ? { ...r, ...patch } : r);
    if (!patch.name || !old.name || patch.name === old.name) return { ...book, roles };
    const swap = (text: string) => text.split(old.name).join(patch.name!);
    const panels = book.panels.map(p => {
        const stage = p.stage && { ...p.stage, title: swap(p.stage.title), summary: swap(p.stage.summary) };
        if (!p.cast.includes(id)) return { ...p, stage };
        return { ...p, stage, scene: swap(p.scene), narration: swap(p.narration), bubbles: p.bubbles.map(b => ({ ...b, text: swap(b.text) })) };
    });
    return { ...book, panels, roles };
}

export function removeFromCast(p: Panel, id: string) {
    return {
        cast: p.cast.filter(who => who !== id),
        bubbles: p.bubbles.map(b => b.speaker === id ? { ...b, speaker: "" } : b),
    };
}

export function nextMode(book: Book, p?: Panel): DialogueMode {
    return book.wordless ? "none" : p?.dialogueOverride || book.dialogueMode || "native";
}

// 已绘分镜只按出图成功时记录的方式显示，切换设置不能改变原图的叠字方式。
const noBubbles: Bubble[] = [];
export function visibleBubbles(book: Book, p: Panel) {
    if (p.image) return (p.imageMode ?? "editable") === "editable" ? p.bubbles : noBubbles;
    const mode = nextMode(book, p);
    return mode === "editable" || (mode === "native" && !p.sketch) ? p.bubbles : noBubbles;
}

export function emptyFrame(book: Book, p: Panel) {
    return !p.image && !p.sketch && !visibleBubbles(book, p).some(b => b.text.trim());
}

export function dialogueChanged(book: Book, p: Panel) {
    return !!p.image && p.imageMode === "native" && p.drawnDialogue !== dialogueText(book, p);
}

function dialogueText(book: Book, p: Panel) {
    const lines = p.bubbles.filter(b => b.text.trim()).map(b => ({
        类型: b.shape, 说话人: b.shape === "对白" ? book.roles.find(r => r.id === b.speaker)?.name : undefined,
        情绪: b.shape === "对白" ? b.emotion || undefined : undefined, 正文: b.text.trim(),
    }));
    return lines.length ? JSON.stringify(lines) : "";
}

export function pictureRequest(book: Book, p: Panel) {
    const roles = book.roles.filter(r => p.cast.includes(r.id));
    const portraits = [...new Set(roles.map(r => r.portrait).filter(Boolean))];
    const imageMode = nextMode(book, p);
    const drawnDialogue = imageMode === "native" ? dialogueText(book, p) : "";
    const reserve = imageMode === "editable" && p.bubbles.some(b => b.text.trim());
    const notes = [
        book.style + "，单幅完整插画，不拼图，不画外框和水印。不复制参考图中的文字或气泡。",
        p.scene, ...roles.map(r => r.name + "的固定造型：" + r.look),
        ...portraits.map((key, i) => "参考图" + (i + 1) + "中的" + roles.filter(r => r.portrait === key).map(r => r.name).join("、") + "，保持人物外貌服装和配色一致。"),
        p.sketch && "最后一张是该格手绘分镜，严格依照标注、构图和姿态完成精绘，去掉辅助线。",
        drawnDialogue
            ? "结合构图、画风和情绪直接绘制漫画对白。按下列顺序逐字绘制每项正文，使用清晰的简体中文，保留标点，自然换行。只画正文，不画字段名、说话人标签、情绪说明、序号或外层引号。不得改写、重复或添加文字。对白气泡尾部指向对应角色，旁白用无尾文字框，避开面部、手部和重要道具。\n" + drawnDialogue
            : "无字插画。禁止任何文字、字幕、拟声词、对白气泡、旁白框和占位框。通过动作、表情和镜头表现剧情。",
        reserve && "在人物附近自然预留低细节背景，方便后期添加对白，勿遮挡面部和关键动作。",
    ];
    return { prompt: notes.filter(Boolean).join("\n"), keys: [...portraits, ...(p.sketch ? [p.sketch] : [])], imageMode, drawnDialogue };
}

export function reading(p: Panel) {
    return [p.narration, ...p.bubbles.map(b => b.text)].map(t => t.trim()).filter(Boolean).join("\n");
}

export function assets(books: Book[]) {
    const keys = books.flatMap(b => [b.sample, ...b.roles.map(r => r.portrait), ...b.panels.flatMap(p => [p.image, p.sketch, p.audio])]);
    return new Set(keys.filter(Boolean));
}
