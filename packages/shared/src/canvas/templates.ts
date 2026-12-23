import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "./schema/canvas.js";
import { NODE_DEFAULT_SIZE, NODE_SPECS } from "./schema/node-specs.js";

export type SceneTemplateCategory = "电商视觉" | "短片分镜" | "角色设计" | "社媒图文" | "创意涂鸦";

export type TemplateNodeBlueprint = {
    key: string;
    type: CanvasNodeType;
    title: string;
    x: number;
    y: number;
    width?: number;
    height?: number;
    content?: string;
    prompt?: string;
    size?: string;
    count?: number;
    seconds?: string;
    /** 引导步骤名称；留空时使用节点标题。 */
    stepLabel?: string;
    /** 标记该步骤属于输入准备还是模型生成。 */
    role: "input" | "generate";
    /** 是否允许用户在引导中跳过此步（如可选参考图或末尾视频）。 */
    optionalStep?: boolean;
    /** 画布引导模式下当前步骤的操作提示语。 */
    guideHint: string;
};

export type CanvasSceneTemplate = {
    id: string;
    title: string;
    category: SceneTemplateCategory;
    summary: string;
    badge: string;
    flowSteps: readonly string[];
    nodes: readonly TemplateNodeBlueprint[];
    connections: ReadonlyArray<{ from: string; to: string }>;
};

export const BUILTIN_SCENE_TEMPLATES: readonly CanvasSceneTemplate[] = [
    {
        id: "ecommerce-product-studio",
        title: "电商商品换景与短片",
        category: "电商视觉",
        summary: "上传商品图或输入卖点，一步步完成卖点策划、棚拍精修主图、生活场景图与展示短视频。",
        badge: "电商爆款",
        flowSteps: ["商品原图", "卖点策划", "主图 + 氛围图", "展示短视频"],
        nodes: [
            {
                key: "input-image",
                type: CanvasNodeType.Image,
                title: "商品原图（请上传）",
                x: 0,
                y: 80,
                width: 300,
                height: 300,
                role: "input",
                optionalStep: true,
                guideHint: "上传商品实拍或白底图作为参考（也可点击「跳过此步」直接纯文案生成）",
            },
            {
                key: "plan-text",
                type: CanvasNodeType.Text,
                title: "卖点与视觉策划",
                x: 400,
                y: 80,
                width: 340,
                height: 260,
                role: "generate",
                stepLabel: "生成视觉策划案",
                guideHint: "可在下方微调商品卖点后点击发送，先生成视觉策划方案",
                prompt: "你是资深电商视觉策划师。请围绕商品「极简哑光陶瓷手冲咖啡杯，米白釉面质感，胡桃木防烫杯托」和目标风格「极简棚拍高级光影，干净柔和渐变背景」，输出一份简明拍摄执行方案：\n1. 核心卖点提炼（3条）\n2. 主图构图与布光要点\n3. 生活场景氛围图道具搭配\n4. 5秒展示视频镜头运动描述",
            },
            {
                key: "hero-image",
                type: CanvasNodeType.Image,
                title: "棚拍精修主图",
                x: 840,
                y: -60,
                width: 320,
                height: 320,
                size: "1:1",
                role: "generate",
                stepLabel: "生成棚拍精修主图",
                guideHint: "已自动关联上游商品图与视觉策划，点击下方发送生成 1:1 精修主图",
                prompt: "电商商业产品精修主图，主体为「极简哑光陶瓷手冲咖啡杯，米白釉面质感，胡桃木防烫杯托」，若有参考图请严格保持商品外观、比例与细节一致；场景风格：极简棚拍高级光影，干净柔和渐变背景；构图居中大气、材质纹理清晰、高级商业布光、无多余文字水印。",
            },
            {
                key: "lifestyle-image",
                type: CanvasNodeType.Image,
                title: "生活场景氛围图",
                x: 840,
                y: 310,
                width: 300,
                height: 400,
                size: "3:4",
                role: "generate",
                stepLabel: "生成生活场景氛围图",
                guideHint: "点击下方发送生成 3:4 生活种草场景图，满意后可继续生成视频",
                prompt: "小红书与详情页种草风格实拍图，展示商品「极简哑光陶瓷手冲咖啡杯」真实使用场景，清晨阳光洒在原木咖啡桌上，自然景深、真实光影与质感道具衬托，画面干净耐看。",
            },
            {
                key: "promo-video",
                type: CanvasNodeType.Video,
                title: "商品展示短视频",
                x: 1260,
                y: 80,
                width: 360,
                height: 240,
                size: "9:16",
                seconds: "5",
                role: "generate",
                stepLabel: "生成展示短视频",
                optionalStep: true,
                guideHint: "已关联精修主图与策划案，点击下方发送生成 5 秒展示短片（也可直接跳过完成）",
                prompt: "商业产品展示镜头，围绕画面主体缓慢环绕推进，柔和光斑掠过产品材质表面，微电影质感、画面稳定流畅。",
            },
        ],
        connections: [
            { from: "input-image", to: "plan-text" },
            { from: "input-image", to: "hero-image" },
            { from: "plan-text", to: "hero-image" },
            { from: "input-image", to: "lifestyle-image" },
            { from: "plan-text", to: "lifestyle-image" },
            { from: "hero-image", to: "promo-video" },
            { from: "plan-text", to: "promo-video" },
        ],
    },
    {
        id: "short-film-storyboard",
        title: "AI 短片分镜 → 图生视频",
        category: "短片分镜",
        summary: "从一句话故事引导拆解分镜脚本，再依次生成关键分镜画面并驱动图生视频。",
        badge: "短片流水线",
        flowSteps: ["故事创意", "分镜脚本", "关键帧画面", "动态短片"],
        nodes: [
            {
                key: "story-input",
                type: CanvasNodeType.Text,
                title: "故事创意",
                x: 0,
                y: 60,
                width: 320,
                height: 220,
                role: "input",
                content: "雨夜霓虹街角，一只戴着红色围巾的橘猫坐在复古咖啡馆屋檐下，抬头看着灯影在雨滴中摇曳",
                guideHint: "双击节点可修改你的故事创意，确认无误后点击「进入下一步」",
            },
            {
                key: "script-node",
                type: CanvasNodeType.Text,
                title: "分镜脚本与运镜",
                x: 410,
                y: 60,
                width: 360,
                height: 260,
                role: "generate",
                stepLabel: "拆解分镜脚本",
                guideHint: "点击下方发送按钮生成 3 个连续电影分镜脚本，满意后再进入下一步",
                prompt: "请根据上游故事创意改写为 3 个连续电影分镜脚本，整体风格为「电影胶片质感，浅景深与细腻光影」。每个分镜请简明写出：景别、主体动作、光影色彩与镜头运动，最后给出第 1 镜最适合用于图生视频的动态描述。",
            },
            {
                key: "keyframe-image",
                type: CanvasNodeType.Image,
                title: "关键分镜画面",
                x: 870,
                y: 40,
                width: 400,
                height: 240,
                size: "16:9",
                role: "generate",
                stepLabel: "生成关键分镜画面",
                guideHint: "已自动关联上游分镜脚本，点击下方发送生成 16:9 电影关键帧",
                prompt: "电影级宽银幕关键帧画面，严格按照上游第 1 镜分镜脚本呈现最具情绪张力的开场瞬间；视觉风格：电影胶片质感，浅景深与细腻光影；层次丰富的环境光与氛围细节、8K 质感、无字幕。",
            },
            {
                key: "film-video",
                type: CanvasNodeType.Video,
                title: "分镜动态成片",
                x: 1370,
                y: 40,
                width: 420,
                height: 236,
                size: "16:9",
                seconds: "5",
                role: "generate",
                stepLabel: "图生视频合成动态镜头",
                optionalStep: true,
                guideHint: "已关联关键分镜画面与运镜脚本，点击下方发送生成动态短片（也可跳过完成）",
                prompt: "基于关键分镜画面平滑推进镜头，保持人物与环境一致，展现细微自然动态与光影流动，电影级稳定运镜。",
            },
        ],
        connections: [
            { from: "story-input", to: "script-node" },
            { from: "script-node", to: "keyframe-image" },
            { from: "keyframe-image", to: "film-video" },
            { from: "script-node", to: "film-video" },
        ],
    },
    {
        id: "character-turnaround",
        title: "角色三视图与表情设定",
        category: "角色设计",
        summary: "根据角色描述或参考图，按步生成设定细则、正侧背三视图及多表情特写设定图。",
        badge: "角色一致性",
        flowSteps: ["角色设定", "细节档案", "三视图设定表", "表情特写"],
        nodes: [
            {
                key: "char-ref",
                type: CanvasNodeType.Image,
                title: "角色参考图（可选）",
                x: 0,
                y: 80,
                width: 280,
                height: 320,
                role: "input",
                optionalStep: true,
                guideHint: "上传角色正面图或草图可锁定外形（无参考图可点「跳过此步」直接进入下一步）",
            },
            {
                key: "char-spec",
                type: CanvasNodeType.Text,
                title: "角色造型档案",
                x: 370,
                y: 80,
                width: 340,
                height: 260,
                role: "generate",
                stepLabel: "整理角色造型设定",
                guideHint: "点击下方发送生成角色配色、服饰与道具设定档案",
                prompt: "请为角色「短发元气少女机甲维修师，焦糖色齐肩短发配防风护目镜，身穿做旧米白工装背带裤与橙色工具腰包，手持小扳手」整理一份用于概念原画制作的结构化设定表（风格：精致二次元角色原画，干净线稿与通透赛璐璐上色）：包含主/辅配色方案、头部发型与配饰、服装分层结构、标志性道具及 4 种典型神态。",
            },
            {
                key: "turnaround-sheet",
                type: CanvasNodeType.Image,
                title: "正 / 侧 / 背三视图",
                x: 810,
                y: -40,
                width: 420,
                height: 240,
                size: "16:9",
                role: "generate",
                stepLabel: "生成正侧背三视图",
                guideHint: "已关联角色造型档案，点击下方发送生成 16:9 正侧背三视图设定表",
                prompt: "专业角色设定三视图（Character Turnaround Sheet），按上游造型档案在同一画面横向排列展示角色的正面、正侧面、背面全身站姿，比例与服饰细节完全一致；美术风格：精致二次元角色原画，干净线稿与通透赛璐璐上色；纯浅灰中性背景、清晰结构、无杂乱文字。",
            },
            {
                key: "expression-sheet",
                type: CanvasNodeType.Image,
                title: "多表情特写设定",
                x: 810,
                y: 260,
                width: 320,
                height: 320,
                size: "1:1",
                role: "generate",
                stepLabel: "生成四宫格表情特写",
                guideHint: "已自动锁定上游三视图角色外观，点击下方发送生成四宫格表情特写",
                prompt: "角色表情设定四宫格特写，严格保持与上游三视图角色一致的五官、发型和配饰，依次展示开心大笑、认真专注、惊讶、俏皮眨眼四种生动表情；精致二次元角色原画、干净纯色背景。",
            },
        ],
        connections: [
            { from: "char-ref", to: "char-spec" },
            { from: "char-ref", to: "turnaround-sheet" },
            { from: "char-spec", to: "turnaround-sheet" },
            { from: "turnaround-sheet", to: "expression-sheet" },
            { from: "char-spec", to: "expression-sheet" },
        ],
    },
    {
        id: "social-cover-series",
        title: "小红书图文封面与配文",
        category: "社媒图文",
        summary: "输入选题按步骤产出爆款标题正文、3:4 吸睛封面图与风格统一的内页配图。",
        badge: "内容种草",
        flowSteps: ["选题输入", "标题与正文", "3:4 封面图", "内页配图"],
        nodes: [
            {
                key: "topic-input",
                type: CanvasNodeType.Text,
                title: "选题与要点",
                x: 0,
                y: 80,
                width: 320,
                height: 220,
                role: "input",
                content: "打工人 10 分钟快手减脂早餐灵感：牛油果溏心蛋全麦吐司配冰美式，低卡高蛋白又高颜值",
                guideHint: "双击节点可修改笔记主题与卖点，确认后点击「进入下一步」",
            },
            {
                key: "copywriting",
                type: CanvasNodeType.Text,
                title: "爆款标题与正文",
                x: 410,
                y: 80,
                width: 350,
                height: 280,
                role: "generate",
                stepLabel: "生成爆款标题与正文",
                guideHint: "点击下方发送生成备选标题、种草正文与流量标签",
                prompt: "你是小红书爆款内容策划。请围绕上游选题与要点写出：\n1. 5 个高点击率备选标题（自然口语化、有具体数字或情绪钩子）\n2. 一篇 250 字左右的种草正文（分段清晰、干货实用）\n3. 6 个精准流量标签",
            },
            {
                key: "cover-image",
                type: CanvasNodeType.Image,
                title: "3:4 吸睛封面图",
                x: 860,
                y: -40,
                width: 300,
                height: 400,
                size: "3:4",
                role: "generate",
                stepLabel: "生成 3:4 封面图",
                guideHint: "已自动关联上游标题正文，点击下方发送生成 3:4 竖版封面",
                prompt: "小红书高点击率竖版封面摄影，呈现上游文案的核心画面，视觉调性为「清新奶油杂志风，柔和自然日光与舒适留白」，主体突出居中偏下、上方保留适合后期排字的干净留白、色彩通透高级、画面中不生成乱码文字。",
            },
            {
                key: "detail-image",
                type: CanvasNodeType.Image,
                title: "内页细节配图",
                x: 1240,
                y: -40,
                width: 300,
                height: 400,
                size: "3:4",
                role: "generate",
                stepLabel: "生成风格统一内页配图",
                guideHint: "已自动引用封面图保持光影色调一致，点击下方发送生成内页细节图",
                prompt: "与上游封面图保持同一光影、色调和场景质感的内页特写配图，展示制作细节与材质层次，构图干净高级、无乱码文字。",
            },
        ],
        connections: [
            { from: "topic-input", to: "copywriting" },
            { from: "copywriting", to: "cover-image" },
            { from: "cover-image", to: "detail-image" },
            { from: "copywriting", to: "detail-image" },
        ],
    },
    {
        id: "sketch-to-render",
        title: "涂鸦草图变高清大片",
        category: "创意涂鸦",
        summary: "内置手写笔涂鸦草图节点，随手勾几笔构图即可按步输出写实精稿与夜景变体。",
        badge: "草图直出",
        flowSteps: ["涂鸦草图", "高清精稿", "风格变体"],
        nodes: [
            {
                key: "sketch-board",
                type: CanvasNodeType.Sketch,
                title: "涂鸦草图（直接手绘）",
                x: 0,
                y: 80,
                width: 420,
                height: 315,
                role: "input",
                guideHint: "用手写笔或鼠标在画板上勾勒主体构图（也可点「大画板」绘制），画完后进入下一步",
            },
            {
                key: "render-main",
                type: CanvasNodeType.Image,
                title: "草图高清精稿",
                x: 540,
                y: -40,
                width: 360,
                height: 270,
                size: "4:3",
                role: "generate",
                stepLabel: "渲染草图高清精稿",
                guideHint: "已自动引用你的手绘草图，修改或保留描述后点击发送渲染高清精稿",
                prompt: "严格遵循草图的构图、透视与主体轮廓，将其渲染为成品画面：未来感玻璃穹顶温室图书馆，金色午后阳光透过玻璃洒在白色旋转楼梯与热带绿植上；风格：建筑摄影级写实渲染，真实全局光影与精细材质。",
            },
            {
                key: "render-alt",
                type: CanvasNodeType.Image,
                title: "夜景氛围变体",
                x: 540,
                y: 280,
                width: 360,
                height: 270,
                size: "4:3",
                role: "generate",
                stepLabel: "生成夜景氛围变体",
                guideHint: "已关联草图与精稿保持结构一致，点击下方发送生成梦幻夜景版本",
                prompt: "保持与上游草图及精稿一致的主体与构图，切换为蓝调黄昏与温暖室内灯光交织的梦幻夜景氛围，建筑摄影级真实光影与细节层次。",
            },
        ],
        connections: [
            { from: "sketch-board", to: "render-main" },
            { from: "sketch-board", to: "render-alt" },
            { from: "render-main", to: "render-alt" },
        ],
    },
];

/** 将场景模板实例化为带分步引导信息的画布节点与连线。 */
export function materializeSceneTemplate(
    template: CanvasSceneTemplate,
    createId: () => string,
    origin: { x: number; y: number } = { x: 0, y: 0 },
): { nodes: CanvasNodeData[]; connections: CanvasConnection[] } {
    const idByKey = new Map<string, string>();
    const nodes: CanvasNodeData[] = template.nodes.map((item, index) => {
        const id = `${item.type}-${createId()}`;
        idByKey.set(item.key, id);
        const spec = NODE_SPECS[item.type];
        const fallback = NODE_DEFAULT_SIZE[item.type];
        const metadata: CanvasNodeMetadata = {
            ...spec.metadata,
            ...(item.content !== undefined ? { content: item.content, status: item.content ? "success" : "idle" } : {}),
            ...(item.prompt !== undefined ? { prompt: item.prompt, composerContent: item.prompt } : {}),
            ...(item.size ? { size: item.size } : {}),
            ...(item.count ? { count: item.count } : {}),
            ...(item.seconds ? { seconds: item.seconds } : {}),
            templateStep: {
                templateId: template.id,
                templateTitle: template.title,
                nodeKey: item.key,
                order: index + 1,
                label: item.stepLabel || item.title,
                hint: item.guideHint,
                role: item.role,
                ...(item.optionalStep ? { optional: true } : {}),
            },
        };
        return {
            id,
            type: item.type,
            title: item.title,
            position: { x: origin.x + item.x, y: origin.y + item.y },
            width: item.width ?? fallback.width,
            height: item.height ?? fallback.height,
            metadata,
        };
    });

    const connections: CanvasConnection[] = template.connections.flatMap((edge) => {
        const fromNodeId = idByKey.get(edge.from);
        const toNodeId = idByKey.get(edge.to);
        if (!fromNodeId || !toNodeId) return [];
        return [{ id: `conn-${createId()}`, fromNodeId, toNodeId }];
    });

    return { nodes, connections };
}

/** 判断引导模板中的某个步骤节点是否已经具备进入下一步所需的产出。 */
export function isTemplateStepCompleted(node: CanvasNodeData): boolean {
    const step = node.metadata?.templateStep;
    if (!step) return true;
    if (step.role === "input") {
        if (node.type === CanvasNodeType.Text) return Boolean(node.metadata?.content?.trim());
        if (node.type === CanvasNodeType.Sketch) return Boolean(node.metadata?.storageKey || node.metadata?.sketchStrokes?.length);
        return Boolean(node.metadata?.storageKey || node.metadata?.content);
    }
    if (node.metadata?.status !== "success") return false;
    if (node.type === CanvasNodeType.Text) {
        return Boolean(node.metadata?.content?.trim() || node.metadata?.texts?.some((item) => item.status === "success" && item.content.trim()));
    }
    return Boolean(
        node.metadata?.storageKey
        || node.metadata?.content
        || node.metadata?.images?.some((item) => item.status === "success" && (item.storageKey || item.content)),
    );
}

/** 计算节点集合在指定容器内的居中适配视口。 */
export function fitNodesViewport(
    nodes: readonly CanvasNodeData[],
    viewportWidth: number,
    viewportHeight: number,
    padding = 96,
) {
    if (!nodes.length) return { x: 0, y: 0, k: 1 };
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of nodes) {
        minX = Math.min(minX, node.position.x);
        minY = Math.min(minY, node.position.y);
        maxX = Math.max(maxX, node.position.x + node.width);
        maxY = Math.max(maxY, node.position.y + node.height);
    }
    const contentWidth = Math.max(1, maxX - minX);
    const contentHeight = Math.max(1, maxY - minY);
    const availableW = Math.max(240, viewportWidth - padding * 2);
    const availableH = Math.max(200, viewportHeight - padding * 2);
    const k = Math.min(0.88, Math.max(0.28, Math.min(availableW / contentWidth, availableH / contentHeight)));
    const x = (viewportWidth - contentWidth * k) / 2 - minX * k;
    const y = (viewportHeight - contentHeight * k) / 2 - minY * k;
    return { x: Math.round(x), y: Math.round(y), k: Math.round(k * 100) / 100 };
}
