/**
 * 图像工具纯本地像素算法：印章抠图、签名抠图、区域框选、橡皮擦抹除与透明边自动裁切。
 * 纯函数实现，直接操作 RGBA 像素数组，便于四端执行与 Node 单元测试。
 */

export type StampColorMode = "red" | "blue" | "auto";
export type SignatureInkMode = "black" | "blue" | "original";

export type NormalizedRect = {
    /** 相对原图宽度的起始比例（0-1）。 */
    x: number;
    /** 相对原图高度的起始比例（0-1）。 */
    y: number;
    /** 相对原图宽度的宽度比例（0-1）。 */
    width: number;
    /** 相对原图高度的高度比例（0-1）。 */
    height: number;
};

export type EraserStroke = {
    /** 相对工作区域长边的画笔半径比例（0-1）。 */
    radius: number;
    /** 相对工作区域宽高归一化后的笔迹点序列（0-1）。 */
    points: Array<{ x: number; y: number }>;
};

export type ExtractRegionOptions = {
    /** 框选区域（归一化坐标），未传则处理整图。 */
    region?: NormalizedRect | null;
    /** 局部橡皮擦笔迹（相对框选工作区域归一化坐标），在自动裁切前执行。 */
    eraserStrokes?: readonly EraserStroke[];
};

export type StampOptions = {
    /** 印章主色：红章、蓝章或自动色度提取。 */
    color: StampColorMode;
    /** 灵敏度（0-100）：越高越容易保留淡色印迹。 */
    sensitivity: number;
    /** 边缘柔和度（0-100）：控制半透明抗锯齿过渡带宽度。 */
    smoothness: number;
    /** 是否对印泥做纯色增强，去除灰底与泛白感。 */
    enhanceColor: boolean;
    /** 纯色增强的目标十六进制颜色（如 #d92121）。 */
    tintColor?: string;
    /** 是否自动裁切四周透明留白。 */
    autoTrim: boolean;
};

export type SignatureOptions = {
    /** 灵敏度（0-100）：越高越容易保留细淡笔锋。 */
    sensitivity: number;
    /** 笔迹浓淡（0-100）：越高笔迹越饱满不透明。 */
    thickness: number;
    /** 输出墨迹颜色：纯黑、深蓝或保留原墨色。 */
    inkMode: SignatureInkMode;
    /** 是否自动裁切四周透明留白。 */
    autoTrim: boolean;
};

export type PixelBuffer = {
    width: number;
    height: number;
    data: Uint8ClampedArray;
};

export type TrimBounds = {
    x: number;
    y: number;
    width: number;
    height: number;
};

export type ExtractResult = {
    image: PixelBuffer;
    /** 有效前景像素数量（alpha > 16），用于判断是否未检测到主体。 */
    foregroundPixels: number;
    /** 自动裁切后相对工作区域（框选区）的像素边界。 */
    bounds: TrimBounds;
    /** 框选区域在原图上的像素边界（用于原图对比严格对齐）。 */
    regionBounds: TrimBounds;
    /** 框选工作区域宽度（像素）。 */
    workingWidth: number;
    /** 框选工作区域高度（像素）。 */
    workingHeight: number;
};

export const defaultStampOptions: StampOptions = {
    color: "red",
    sensitivity: 52,
    smoothness: 38,
    enhanceColor: true,
    tintColor: "#d92121",
    autoTrim: true,
};

export const defaultSignatureOptions: SignatureOptions = {
    sensitivity: 50,
    thickness: 58,
    inkMode: "black",
    autoTrim: true,
};

function clamp(value: number, min: number, max: number) {
    return value < min ? min : value > max ? max : value;
}

/** 将十六进制色值解析为 RGB，格式无效时回退默认值。 */
export function parseHexColor(hex: string | undefined, fallback: [number, number, number]): [number, number, number] {
    if (!hex) return fallback;
    const cleaned = hex.trim().replace(/^#/, "");
    if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) return fallback;
    return [
        parseInt(cleaned.slice(0, 2), 16),
        parseInt(cleaned.slice(2, 4), 16),
        parseInt(cleaned.slice(4, 6), 16),
    ];
}

/** 计算透明画布的有效非透明区域边界，并附加安全留白。 */
export function findOpaqueBounds(buffer: PixelBuffer, padding = 12, alphaThreshold = 10): TrimBounds | null {
    const { width, height, data } = buffer;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
        const rowOffset = y * width * 4;
        for (let x = 0; x < width; x++) {
            if (data[rowOffset + x * 4 + 3] > alphaThreshold) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
    }
    if (maxX < minX || maxY < minY) return null;
    const x = Math.max(0, minX - padding);
    const y = Math.max(0, minY - padding);
    const right = Math.min(width, maxX + 1 + padding);
    const bottom = Math.min(height, maxY + 1 + padding);
    return { x, y, width: right - x, height: bottom - y };
}

/** 按指定区域裁切 RGBA 像素缓冲区。 */
export function cropPixelBuffer(buffer: PixelBuffer, bounds: TrimBounds): PixelBuffer {
    if (bounds.x === 0 && bounds.y === 0 && bounds.width === buffer.width && bounds.height === buffer.height) {
        return buffer;
    }
    const out = new Uint8ClampedArray(bounds.width * bounds.height * 4);
    for (let row = 0; row < bounds.height; row++) {
        const srcStart = ((bounds.y + row) * buffer.width + bounds.x) * 4;
        const srcEnd = srcStart + bounds.width * 4;
        out.set(buffer.data.subarray(srcStart, srcEnd), row * bounds.width * 4);
    }
    return { width: bounds.width, height: bounds.height, data: out };
}

/** 将归一化框选区域映射为原图像素裁切区域。 */
export function resolveNormalizedRegion(width: number, height: number, region?: NormalizedRect | null): TrimBounds {
    if (!region) return { x: 0, y: 0, width, height };
    const x0 = clamp(Math.floor(region.x * width), 0, Math.max(0, width - 1));
    const y0 = clamp(Math.floor(region.y * height), 0, Math.max(0, height - 1));
    const x1 = clamp(Math.ceil((region.x + region.width) * width), x0 + 1, width);
    const y1 = clamp(Math.ceil((region.y + region.height) * height), y0 + 1, height);
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** 将橡皮擦胶囊笔迹应用到 RGBA 缓冲区（清空笔迹覆盖区域的 Alpha）。 */
export function applyEraserStrokes(buffer: PixelBuffer, strokes: readonly EraserStroke[]): number {
    const { width, height, data } = buffer;
    const maxEdge = Math.max(width, height);
    for (const stroke of strokes) {
        if (!stroke.points.length) continue;
        const radiusPx = Math.max(1, stroke.radius * maxEdge);
        const radiusSq = radiusPx * radiusPx;
        const count = stroke.points.length;

        for (let s = 0; s < Math.max(1, count - 1); s++) {
            const p0 = stroke.points[s];
            const p1 = stroke.points[Math.min(s + 1, count - 1)];
            const ax = p0.x * width;
            const ay = p0.y * height;
            const bx = p1.x * width;
            const by = p1.y * height;
            const dx = bx - ax;
            const dy = by - ay;
            const lenSq = dx * dx + dy * dy;

            const minX = Math.max(0, Math.floor(Math.min(ax, bx) - radiusPx));
            const maxX = Math.min(width - 1, Math.ceil(Math.max(ax, bx) + radiusPx));
            const minY = Math.max(0, Math.floor(Math.min(ay, by) - radiusPx));
            const maxY = Math.min(height - 1, Math.ceil(Math.max(ay, by) + radiusPx));

            for (let y = minY; y <= maxY; y++) {
                const rowOffset = y * width * 4;
                const py = y + 0.5;
                for (let x = minX; x <= maxX; x++) {
                    const px = x + 0.5;
                    let distSq: number;
                    if (lenSq <= 1e-6) {
                        const ox = px - ax;
                        const oy = py - ay;
                        distSq = ox * ox + oy * oy;
                    } else {
                        const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
                        const projX = ax + t * dx;
                        const projY = ay + t * dy;
                        const ox = px - projX;
                        const oy = py - projY;
                        distSq = ox * ox + oy * oy;
                    }
                    if (distSq <= radiusSq) {
                        const offset = rowOffset + x * 4;
                        data[offset + 3] = 0;
                    }
                }
            }
        }
    }

    let foregroundPixels = 0;
    for (let i = 3; i < data.length; i += 4) {
        if (data[i] > 16) foregroundPixels++;
    }
    return foregroundPixels;
}

function finalizeExtract(
    full: PixelBuffer,
    initialForeground: number,
    regionBounds: TrimBounds,
    autoTrim: boolean,
    padding: number,
    eraserStrokes?: readonly EraserStroke[],
): ExtractResult {
    const foregroundPixels = eraserStrokes?.length
        ? applyEraserStrokes(full, eraserStrokes)
        : initialForeground;
    const fullBounds: TrimBounds = { x: 0, y: 0, width: full.width, height: full.height };
    if (!autoTrim || foregroundPixels === 0) {
        return {
            image: full,
            foregroundPixels,
            bounds: fullBounds,
            regionBounds,
            workingWidth: full.width,
            workingHeight: full.height,
        };
    }
    const trimmed = findOpaqueBounds(full, padding);
    if (!trimmed) {
        return {
            image: full,
            foregroundPixels,
            bounds: fullBounds,
            regionBounds,
            workingWidth: full.width,
            workingHeight: full.height,
        };
    }
    return {
        image: cropPixelBuffer(full, trimmed),
        foregroundPixels,
        bounds: trimmed,
        regionBounds,
        workingWidth: full.width,
        workingHeight: full.height,
    };
}

/** 照片中色度常比亮度模糊，用绿通道的局部反差找回红印细笔画和字孔。 */
function redInkDetail(data: Uint8ClampedArray, width: number, height: number, i: number) {
    const x = (i / 4) % width;
    const y = Math.floor(i / 4 / width);
    const green = data[i + 1];
    let contrast = 0;
    for (const [dx, dy] of detailOffsets) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const j = (ny * width + nx) * 4;
        contrast += (data[j + 1] - green) * (data[j + 3] / 255);
    }
    return contrast / detailOffsets.length;
}

const detailOffsets = [
    [-5, 0], [5, 0], [0, -5], [0, 5],
    [-3, -3], [3, -3], [-3, 3], [3, 3],
];

/**
 * 印章抠图：
 * 通过红/蓝通道色差与色度提取印泥前景，自动滤除白纸、阴影及黑色印刷文字，
 * 并对半透明边缘执行反混合去白边处理；支持局部框选与橡皮擦后处理。
 */
export function extractStamp(source: PixelBuffer, options: StampOptions, extras?: ExtractRegionOptions): ExtractResult {
    const regionBounds = resolveNormalizedRegion(source.width, source.height, extras?.region);
    const working = cropPixelBuffer(source, regionBounds);
    const { width, height, data } = working;
    const out = new Uint8ClampedArray(width * height * 4);
    const sens = clamp(options.sensitivity, 0, 100);
    const smooth = clamp(options.smoothness, 0, 100);

    // 灵敏度越高，起始阈值越低；柔和度控制半透明过渡带宽度。
    const low = 78 - sens * 0.62;
    const band = 22 + smooth * 0.78;
    const high = low + band;

    const defaultTint: [number, number, number] = options.color === "blue" ? [29, 78, 216] : [217, 33, 33];
    const [tintR, tintG, tintB] = parseHexColor(options.tintColor, defaultTint);

    let foregroundPixels = 0;

    for (let i = 0; i < data.length; i += 4) {
        const srcAlpha = data[i + 3] / 255;
        if (srcAlpha <= 0.01) continue;

        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const chroma = maxC - minC;

        let score = 0;
        if (options.color === "red") {
            const redness = r - Math.max(g, b);
            const secondary = r - (g * 0.55 + b * 0.45);
            if (r >= g && r >= b && redness > 0) {
                score = redness * 0.78 + secondary * 0.22;
                // 只修正过渡区，避免纸纹和黑字单凭亮度反差变成红印。
                if (score < high && score * 2 > low) {
                    const detail = redInkDetail(data, width, height, i);
                    score += clamp(detail * 1.5, score - high, score);
                }
            }
        } else if (options.color === "blue") {
            const blueness = b - Math.max(r, g * 0.88);
            const secondary = b - (r * 0.65 + g * 0.35);
            if (b >= r && blueness > 0) {
                score = blueness * 0.78 + secondary * 0.22;
            }
        } else {
            const sat = maxC > 0 ? chroma / maxC : 0;
            if (sat > 0.14) {
                score = chroma;
            }
        }

        const rawAlpha = clamp((score - low) / (high - low), 0, 1);
        if (rawAlpha <= 0.004) continue;

        const alpha = rawAlpha * rawAlpha * (3 - 2 * rawAlpha) * srcAlpha;
        const alphaByte = Math.round(alpha * 255);
        if (alphaByte <= 0) continue;

        if (alphaByte > 16) foregroundPixels++;

        const invAlpha = Math.max(alpha, 0.22);
        const decontamR = clamp((r - (1 - alpha) * 255) / invAlpha, 0, 255);
        const decontamG = clamp((g - (1 - alpha) * 255) / invAlpha, 0, 255);
        const decontamB = clamp((b - (1 - alpha) * 255) / invAlpha, 0, 255);

        if (options.enhanceColor && options.color !== "auto") {
            const blend = 0.72;
            out[i] = Math.round(decontamR * (1 - blend) + tintR * blend);
            out[i + 1] = Math.round(decontamG * (1 - blend) + tintG * blend);
            out[i + 2] = Math.round(decontamB * (1 - blend) + tintB * blend);
        } else if (options.enhanceColor) {
            const avg = (decontamR + decontamG + decontamB) / 3;
            out[i] = clamp(Math.round(avg + (decontamR - avg) * 1.25), 0, 255);
            out[i + 1] = clamp(Math.round(avg + (decontamG - avg) * 1.25), 0, 255);
            out[i + 2] = clamp(Math.round(avg + (decontamB - avg) * 1.25), 0, 255);
        } else {
            out[i] = Math.round(decontamR);
            out[i + 1] = Math.round(decontamG);
            out[i + 2] = Math.round(decontamB);
        }
        out[i + 3] = alphaByte;
    }

    return finalizeExtract({ width, height, data: out }, foregroundPixels, regionBounds, options.autoTrim, 12, extras?.eraserStrokes);
}

/**
 * 签名抠图：
 * 基于二维积分图估算局部纸张亮度，可消除手机拍照产生的纸张阴影、泛黄与光照不均，
 * 按相对局部纸面的墨迹深浅生成抗锯齿透明通道；支持局部框选与橡皮擦后处理。
 */
export function extractSignature(source: PixelBuffer, options: SignatureOptions, extras?: ExtractRegionOptions): ExtractResult {
    const regionBounds = resolveNormalizedRegion(source.width, source.height, extras?.region);
    const working = cropPixelBuffer(source, regionBounds);
    const { width, height, data } = working;
    const total = width * height;
    const luma = new Float32Array(total);
    const integral = new Float64Array((width + 1) * (height + 1));

    for (let y = 0; y < height; y++) {
        let rowSum = 0;
        const rowOffset = y * width;
        const intRow = (y + 1) * (width + 1);
        const prevRow = y * (width + 1);
        for (let x = 0; x < width; x++) {
            const p = (rowOffset + x) * 4;
            const a = data[p + 3] / 255;
            const gray = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) * a + 255 * (1 - a);
            luma[rowOffset + x] = gray;
            rowSum += gray;
            integral[intRow + x + 1] = integral[prevRow + x + 1] + rowSum;
        }
    }

    const sens = clamp(options.sensitivity, 0, 100);
    const thick = clamp(options.thickness, 0, 100);

    // 框选后图幅可能较小，窗口半径按工作区短边自适应（10-64px）。
    const radius = clamp(Math.round(Math.min(width, height) * 0.12), 10, 64);

    const lowRatio = 0.22 - sens * 0.0017;
    const spanRatio = 0.34 - thick * 0.0024;
    const highRatio = lowRatio + Math.max(0.06, spanRatio);

    const out = new Uint8ClampedArray(width * height * 4);
    let foregroundPixels = 0;

    for (let y = 0; y < height; y++) {
        const y0 = Math.max(0, y - radius);
        const y1 = Math.min(height, y + radius + 1);
        const row0 = y0 * (width + 1);
        const row1 = y1 * (width + 1);
        const rowOffset = y * width;

        for (let x = 0; x < width; x++) {
            const idx = rowOffset + x;
            const p = idx * 4;
            const srcAlpha = data[p + 3] / 255;
            if (srcAlpha <= 0.01) continue;

            const x0 = Math.max(0, x - radius);
            const x1 = Math.min(width, x + radius + 1);
            const area = (x1 - x0) * (y1 - y0);
            const localBg = (integral[row1 + x1] - integral[row0 + x1] - integral[row1 + x0] + integral[row0 + x0]) / area;

            const gray = luma[idx];
            const diff = localBg - gray;
            if (diff <= 4) continue;

            const ratio = diff / Math.max(localBg, 40);
            const rawAlpha = clamp((ratio - lowRatio) / (highRatio - lowRatio), 0, 1);
            if (rawAlpha <= 0.004) continue;

            const smoothAlpha = rawAlpha * rawAlpha * (3 - 2 * rawAlpha);
            const gamma = 1.15 - thick * 0.0055;
            const alpha = clamp(Math.pow(smoothAlpha, gamma), 0, 1) * srcAlpha;
            const alphaByte = Math.round(alpha * 255);
            if (alphaByte <= 0) continue;

            if (alphaByte > 16) foregroundPixels++;

            if (options.inkMode === "black") {
                out[p] = 17;
                out[p + 1] = 17;
                out[p + 2] = 17;
            } else if (options.inkMode === "blue") {
                out[p] = 24;
                out[p + 1] = 58;
                out[p + 2] = 138;
            } else {
                const invAlpha = Math.max(alpha, 0.25);
                out[p] = clamp(Math.round((data[p] - (1 - alpha) * localBg) / invAlpha), 0, 255);
                out[p + 1] = clamp(Math.round((data[p + 1] - (1 - alpha) * localBg) / invAlpha), 0, 255);
                out[p + 2] = clamp(Math.round((data[p + 2] - (1 - alpha) * localBg) / invAlpha), 0, 255);
            }
            out[p + 3] = alphaByte;
        }
    }

    return finalizeExtract({ width, height, data: out }, foregroundPixels, regionBounds, options.autoTrim, 16, extras?.eraserStrokes);
}
