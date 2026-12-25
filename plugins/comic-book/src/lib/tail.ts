export type Side = "上" | "右" | "下" | "左";
export type Tail = { side: Side; offset: number; depth: number; slant: number };
export type Point = { x: number; y: number };
export type Box = Point & { w: number; h: number };
export const defaultTail: Tail = { side: "下", offset: 0.5, depth: 27, slant: -23 };

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

// 根部只沿圆角之间的直边移动，位置按比例保存，改字和缩放后仍贴着气泡。
function edge(box: Box, side: Side) {
    const horizontal = side === "上" || side === "下";
    const sign = side === "上" || side === "左" ? -1 : 1;
    const length = horizontal ? box.w : box.h;
    const radius = Math.min(36, box.w / 2, box.h / 2, (length - 24) / 3);
    const start = (horizontal ? box.x : box.y) + radius + 12;
    const span = length - 2 * (radius + 12);
    const fixed = horizontal ? box.y + (sign > 0 ? box.h : 0) : box.x + (sign > 0 ? box.w : 0);
    return { horizontal, sign, radius, start, span, fixed };
}

export function tailGeometry(box: Box, tail: Tail = defaultTail, width: number, height: number) {
    const { horizontal, sign, radius, start, span, fixed } = edge(box, tail.side);
    const along = start + span * tail.offset;
    const point = (delta: number, depth = 0) => {
        const a = along + delta, b = fixed + depth * sign;
        return horizontal ? { x: a, y: b } : { x: b, y: a };
    };
    const tip = point(tail.slant, tail.depth);
    tip.x = clamp(tip.x, 4, width - 4);
    tip.y = clamp(tip.y, 4, height - 4);
    const half = tail.side === "上" || tail.side === "右" ? 12 : -12;
    return { side: tail.side, radius, base: point(0), tip, from: point(-half), to: point(half) };
}

export function moveTail(box: Box, tail: Tail, handle: "base" | "tip", point: Point): Tail {
    const distances = {
        上: box.y - point.y, 右: point.x - box.x - box.w,
        下: point.y - box.y - box.h, 左: box.x - point.x,
    };
    // 尖端拖过气泡时切换边，始终保持三角形在框外。
    const side = (Object.keys(distances) as Side[]).reduce((best, s) =>
        distances[s] > distances[best] ? s : best, tail.side);
    const { horizontal, start, span } = edge(box, side);
    const along = horizontal ? point.x : point.y;
    const projected = clamp((along - start) / span, 0, 1);
    if (handle === "base") return { ...tail, side, offset: projected };
    const offset = side === tail.side ? tail.offset : projected;
    return { side, offset, depth: Math.max(12, distances[side]), slant: along - start - span * offset };
}
