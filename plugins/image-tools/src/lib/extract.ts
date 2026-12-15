/**
 * 图像工具纯本地像素算法：印章抠图、签名抠图与透明边自动裁切。
 * 纯函数实现，直接操作 RGBA 像素数组，便于四端执行与 Node 单元测试。
 */

export type StampColorMode = "red" | "blue" | "auto";
export type SignatureInkMode = "black" | "blue" | "original";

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
    /** 自动裁切后的源区域；未裁切或无前景时为整图区域。 */
    bounds: TrimBounds;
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

/**
 * 印章抠图：
 * 通过红/蓝通道色差与色度提取印泥前景，自动滤除白纸、阴影及黑色印刷文字，
 * 并对半透明边缘执行反混合去白边处理。
 */
export function extractStamp(source: PixelBuffer, options: StampOptions): ExtractResult {
    const { width, height, data } = source;
    const out = new Uint8ClampedArray(width * height * 4);
    const sens = clamp(options.sensitivity, 0, 100);
    const smooth = clamp(options.smoothness, 0, 100);

    // 灵敏度越高，起始阈值越低；柔和度控制半透明过渡带宽度。
    const low = 78 - sens * 0.62; // 约 78 -> 16
    const band = 22 + smooth * 0.78; // 约 22 -> 100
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
            // 红章：以 R 相对 G/B 的净优势为核心指标，白纸/灰阴影/黑字均为 ~0。
            const redness = r - Math.max(g, b);
            // 轻微放行偏橙红与偏品红的朱砂/印泥色，排除纯绿/纯蓝。
            const secondary = r - (g * 0.55 + b * 0.45);
            if (r >= g && r >= b && redness > 0) {
                score = redness * 0.78 + secondary * 0.22;
            }
        } else if (options.color === "blue") {
            // 蓝章：以 B 相对 R/G 的净优势为核心，放行偏青蓝与靛蓝印泥。
            const blueness = b - Math.max(r, g * 0.88);
            const secondary = b - (r * 0.65 + g * 0.35);
            if (b >= r && blueness > 0) {
                score = blueness * 0.78 + secondary * 0.22;
            }
        } else {
            // 自动色彩：保留所有高色度彩色印泥，滤除黑白灰纸面与黑色印刷文字。
            const sat = maxC > 0 ? chroma / maxC : 0;
            if (sat > 0.14) {
                score = chroma;
            }
        }

        const rawAlpha = clamp((score - low) / (high - low), 0, 1);
        if (rawAlpha <= 0.004) continue;

        // 平滑 S 曲线避免硬锯齿并压低极低噪点。
        const alpha = rawAlpha * rawAlpha * (3 - 2 * rawAlpha) * srcAlpha;
        const alphaByte = Math.round(alpha * 255);
        if (alphaByte <= 0) continue;

        if (alphaByte > 16) foregroundPixels++;

        // 纸面反混合去白边：从白底观测色还原真实印泥前景色。
        const invAlpha = Math.max(alpha, 0.22);
        const decontamR = clamp((r - (1 - alpha) * 255) / invAlpha, 0, 255);
        const decontamG = clamp((g - (1 - alpha) * 255) / invAlpha, 0, 255);
        const decontamB = clamp((b - (1 - alpha) * 255) / invAlpha, 0, 255);

        if (options.enhanceColor && options.color !== "auto") {
            // 将反混合原色与目标纯印泥色按饱和权重融合，兼顾印章纹理质感与纯正色泽。
            const blend = 0.72;
            out[i] = Math.round(decontamR * (1 - blend) + tintR * blend);
            out[i + 1] = Math.round(decontamG * (1 - blend) + tintG * blend);
            out[i + 2] = Math.round(decontamB * (1 - blend) + tintB * blend);
        } else if (options.enhanceColor) {
            // 自动色彩模式：拉高前景色饱和度并轻微压暗泛白，保持原印章色相。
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

    const full: PixelBuffer = { width, height, data: out };
    const fullBounds: TrimBounds = { x: 0, y: 0, width, height };
    if (!options.autoTrim || foregroundPixels === 0) {
        return { image: full, foregroundPixels, bounds: fullBounds };
    }
    const trimmed = findOpaqueBounds(full, 12);
    if (!trimmed) return { image: full, foregroundPixels, bounds: fullBounds };
    return { image: cropPixelBuffer(full, trimmed), foregroundPixels, bounds: trimmed };
}

/**
 * 签名抠图：
 * 基于二维积分图估算局部纸张亮度，可消除手机拍照产生的纸张阴影、泛黄与光照不均，
 * 按相对局部纸面的墨迹深浅生成抗锯齿透明通道。
 */
export function extractSignature(source: PixelBuffer, options: SignatureOptions): ExtractResult {
    const { width, height, data } = source;
    const total = width * height;
    const luma = new Float32Array(total);
    const integral = new Float64Array((width + 1) * (height + 1));

    // 第 1 步：计算灰度并构建二维积分图（O(W*H)）。
    for (let y = 0; y < height; y++) {
        let rowSum = 0;
        const rowOffset = y * width;
        const intRow = (y + 1) * (width + 1);
        const prevRow = y * (width + 1);
        for (let x = 0; x < width; x++) {
            const p = (rowOffset + x) * 4;
            const a = data[p + 3] / 255;
            // 透明区域按白纸估算，避免边缘误判为黑墨。
            const gray = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) * a + 255 * (1 - a);
            luma[rowOffset + x] = gray;
            rowSum += gray;
            integral[intRow + x + 1] = integral[prevRow + x + 1] + rowSum;
        }
    }

    const sens = clamp(options.sensitivity, 0, 100);
    const thick = clamp(options.thickness, 0, 100);

    // 局部窗口半径取短边的 6%（限制在 16-64px），足够覆盖粗笔画并跟踪纸面阴影变化。
    const radius = clamp(Math.round(Math.min(width, height) * 0.06), 16, 64);

    // 相对暗度起始阈值：灵敏度越高越容易捕捉浅铅笔/细圆珠笔。
    const lowRatio = 0.22 - sens * 0.0017; // 约 0.22 -> 0.05
    // 过渡宽度：笔迹浓淡越高，过渡越紧凑、墨色越实。
    const spanRatio = 0.34 - thick * 0.0024; // 约 0.34 -> 0.10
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
            // 仅提取明显暗于局部纸面的墨迹；亮于或接近纸面均透明。
            const diff = localBg - gray;
            if (diff <= 4) continue;

            const ratio = diff / Math.max(localBg, 40);
            const rawAlpha = clamp((ratio - lowRatio) / (highRatio - lowRatio), 0, 1);
            if (rawAlpha <= 0.004) continue;

            const smoothAlpha = rawAlpha * rawAlpha * (3 - 2 * rawAlpha);
            // 浓淡增强轻度抬升中灰笔锋透明度，让签名线条更清晰。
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
                // 原墨色模式：针对局部纸面亮度反混合，去除边缘泛灰/泛黄。
                const invAlpha = Math.max(alpha, 0.25);
                out[p] = clamp(Math.round((data[p] - (1 - alpha) * localBg) / invAlpha), 0, 255);
                out[p + 1] = clamp(Math.round((data[p + 1] - (1 - alpha) * localBg) / invAlpha), 0, 255);
                out[p + 2] = clamp(Math.round((data[p + 2] - (1 - alpha) * localBg) / invAlpha), 0, 255);
            }
            out[p + 3] = alphaByte;
        }
    }

    const full: PixelBuffer = { width, height, data: out };
    const fullBounds: TrimBounds = { x: 0, y: 0, width, height };
    if (!options.autoTrim || foregroundPixels === 0) {
        return { image: full, foregroundPixels, bounds: fullBounds };
    }
    const trimmed = findOpaqueBounds(full, 16);
    if (!trimmed) return { image: full, foregroundPixels, bounds: fullBounds };
    return { image: cropPixelBuffer(full, trimmed), foregroundPixels, bounds: trimmed };
}
