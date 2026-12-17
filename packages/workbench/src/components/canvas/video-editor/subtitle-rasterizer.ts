import type { VideoEditSubtitle, VideoExportSubtitleOverlay } from "@infinite-canvas/shared/video-editor";

/**
 * 将剪辑草稿中的每条字幕按最终导出像素尺寸光栅化为透明背景 PNG 贴图。
 * 这样四端（Android / 鸿蒙 / Desktop / Web）无需维护各自文字排版引擎，字形、描边和换行 100% 所见即所得。
 */
export function rasterizeSubtitlesToOverlays(
    subtitles: readonly VideoEditSubtitle[],
    outputWidth: number,
    outputHeight: number,
): VideoExportSubtitleOverlay[] {
    const overlays: VideoExportSubtitleOverlay[] = [];
    const maxBoxWidth = Math.max(120, Math.round(outputWidth * 0.88));

    for (const sub of subtitles) {
        const text = sub.text.trim();
        if (!text || sub.endMs <= sub.startMs) continue;
        const fontSize = Math.max(18, Math.round(outputHeight * sub.fontSizeRatio));
        const strokeWidth = Math.max(0, Math.round(fontSize * sub.strokeWidthRatio));
        const lineHeight = Math.round(fontSize * 1.28);
        const font = `600 ${fontSize}px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`;

        const measureCanvas = document.createElement("canvas");
        const measureCtx = measureCanvas.getContext("2d");
        if (!measureCtx) continue;
        measureCtx.font = font;

        const lines = wrapTextLines(measureCtx, text, maxBoxWidth - strokeWidth * 2 - 24);
        let maxLineW = 0;
        for (const line of lines) {
            maxLineW = Math.max(maxLineW, Math.ceil(measureCtx.measureText(line).width));
        }

        const padX = Math.max(16, strokeWidth + 12);
        const padY = Math.max(12, strokeWidth + 8);
        const widthPx = Math.min(outputWidth, Math.max(32, maxLineW + padX * 2));
        const heightPx = Math.min(outputHeight, Math.max(32, lines.length * lineHeight + padY * 2));

        const canvas = document.createElement("canvas");
        canvas.width = widthPx;
        canvas.height = heightPx;
        const ctx = canvas.getContext("2d");
        if (!ctx) continue;

        ctx.clearRect(0, 0, widthPx, heightPx);
        ctx.font = font;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.lineJoin = "round";
        ctx.miterLimit = 2;

        lines.forEach((line, idx) => {
            const centerX = widthPx / 2;
            const centerY = padY + idx * lineHeight + lineHeight / 2;
            if (strokeWidth > 0) {
                ctx.strokeStyle = sub.strokeColor;
                ctx.lineWidth = strokeWidth * 2;
                ctx.strokeText(line, centerX, centerY);
            }
            ctx.fillStyle = sub.color;
            ctx.fillText(line, centerX, centerY);
        });

        overlays.push({
            startMs: sub.startMs,
            endMs: sub.endMs,
            x: sub.x,
            y: sub.y,
            widthPx,
            heightPx,
            pngBase64: canvas.toDataURL("image/png"),
        });
    }
    return overlays;
}

function wrapTextLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
    const paragraphs = text.split(/\r?\n/);
    const result: string[] = [];
    for (const para of paragraphs) {
        if (!para) {
            result.push("");
            continue;
        }
        let line = "";
        for (const ch of para) {
            const candidate = line + ch;
            if (line && ctx.measureText(candidate).width > maxWidth) {
                result.push(line);
                line = ch;
            } else {
                line = candidate;
            }
        }
        if (line) result.push(line);
    }
    return result.length ? result : [text];
}
