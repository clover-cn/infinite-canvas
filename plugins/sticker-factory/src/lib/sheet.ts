export const packs = {
    日常聊天: ["开心大笑", "点头收到", "比心", "惊讶", "委屈流泪", "捧腹大笑", "生气", "无语", "睡觉"],
    打工日常: ["敬礼", "飞奔", "疲惫趴下", "喝咖啡", "敲键盘", "欢呼", "震惊", "默默流泪", "挥手"],
    撒娇卖萌: ["脸红", "张开双臂", "飞吻", "眨眼", "委屈", "期待", "大哭", "摇头", "开心"],
};
export const labels = {
    日常聊天: ["好耶", "收到", "爱你", "真的假的", "委屈", "哈哈哈", "生气了", "无语", "晚安"],
    打工日常: ["收到老板", "马上到", "累趴了", "续命", "在改了", "下班啦", "又开会？", "破防了", "明天见"],
    撒娇卖萌: ["害羞", "抱抱", "亲亲", "懂你", "哼", "好不好嘛", "呜呜呜", "不要", "最喜欢你"],
};
export type Pack = keyof typeof packs;

export function sheetPrompt(pack: Pack, style: string, note: string) {
    return [
        "参考上传图片中主角的外形、颜色和关键特征，制作一张正方形表情包素材表。",
        "严格排列成三行三列，九个等宽等高的正方形格子。每格只有一个完整主角，大小一致，四周留白，不跨格。",
        "纯白无阴影背景，主角轮廓用深色封闭描边。不要画任何文字、边框、分割线、编号或水印。",
        "按从左到右、从上到下的顺序表现这九种动作和情绪：" + packs[pack].join("、") + "。",
        "风格：" + style + "。", note.trim(),
    ].join("\n");
}

// 相邻格共用同一条舍入后的边界，避免非整除尺寸产生空隙或重叠。
export function cellRect(width: number, height: number, index: number) {
    const x = index % 3, y = Math.floor(index / 3);
    const left = Math.round(x * width / 3), top = Math.round(y * height / 3);
    return { left, top, width: Math.round((x + 1) * width / 3) - left, height: Math.round((y + 1) * height / 3) - top };
}

// 只清掉从四边连通的白底，保留封闭轮廓内的白眼睛和高光。
export function clearPaper(pixels: Uint8ClampedArray, width: number, height: number, tolerance: number) {
    const queue = new Uint32Array(width * height);
    const seen = new Uint8Array(queue.length);
    let tail = 0;
    function visit(p: number) {
        if (seen[p]) return;
        seen[p] = 1;
        const i = p * 4;
        if (pixels[i + 3] && Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) < 255 - tolerance) return;
        pixels[i + 3] = 0;
        queue[tail++] = p;
    }
    for (let x = 0; x < width; x++) { visit(x); visit((height - 1) * width + x); }
    for (let y = 0; y < height; y++) { visit(y * width); visit((y + 1) * width - 1); }
    for (let head = 0; head < tail; head++) {
        const p = queue[head];
        if (p % width) visit(p - 1);
        if ((p + 1) % width) visit(p + 1);
        if (p >= width) visit(p - width);
        if (p + width < queue.length) visit(p + width);
    }
}

export function splitSheet(image: HTMLImageElement, tolerance: number | null) {
    if (image.naturalWidth < 3 || image.naturalHeight < 3) throw new Error("图片不足以切分九格。");
    return Array.from({ length: 9 }, (_, i) => {
        const rect = cellRect(image.naturalWidth, image.naturalHeight, i);
        const canvas = document.createElement("canvas");
        canvas.width = rect.width;
        canvas.height = rect.height;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(image, rect.left, rect.top, rect.width, rect.height, 0, 0, rect.width, rect.height);
        if (tolerance !== null) {
            const frame = ctx.getImageData(0, 0, rect.width, rect.height);
            clearPaper(frame.data, rect.width, rect.height, tolerance);
            ctx.putImageData(frame, 0, 0);
        }
        return canvas;
    });
}

export function paintSticker(canvas: HTMLCanvasElement, source: HTMLCanvasElement, text: string) {
    const side = Math.max(source.width, source.height);
    canvas.width = canvas.height = side;
    const ctx = canvas.getContext("2d")!;
    const available = text ? side * .8 : side;
    const scale = Math.min(side / source.width, available / source.height);
    const w = source.width * scale, h = source.height * scale;
    ctx.drawImage(source, (side - w) / 2, (available - h) / 2, w, h);
    if (!text) return;
    ctx.font = `900 ${side * .15}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = side * .026;
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#fff";
    ctx.fillStyle = "#241d1c";
    ctx.strokeText(text, side / 2, side * .885, side * .92);
    ctx.fillText(text, side / 2, side * .885, side * .92);
}
