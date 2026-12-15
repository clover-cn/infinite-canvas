import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
    AlertCircle, Check, Columns2, Copy, Crop, Download, Eraser, ImageIcon, Loader2,
    PenTool, PlusCircle, RotateCcw, ShieldCheck, Stamp, Trash2, Undo2, Upload,
} from "lucide-react";
import { Badge } from "@infinite-canvas/plugin-sdk/ui/badge";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Label } from "@infinite-canvas/plugin-sdk/ui/label";
import { Separator } from "@infinite-canvas/plugin-sdk/ui/separator";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import {
    defaultSignatureOptions, defaultStampOptions, extractSignature, extractStamp,
    type EraserStroke, type NormalizedRect, type PixelBuffer, type SignatureInkMode,
    type SignatureOptions, type StampColorMode, type StampOptions, type TrimBounds,
} from "../lib/extract";
import {
    copyPngBlob, decodeImageBlob, downloadPngBlob, encodePixelBufferToPng, renderCroppedSourceUrl,
} from "../lib/canvas-image";
import type { ImageToolId } from "../lib/state";

type BackdropMode = "checker" | "light" | "dark";
type StageMode = "preview" | "crop" | "eraser";
type CropHandle = "draw" | "move" | "nw" | "ne" | "sw" | "se";

const PREVIEW_MAX_EDGE = 1280;
const MIN_CROP_SPAN = 0.02;

const stampSwatches = [
    { label: "公章红", hex: "#d92121" },
    { label: "朱砂红", hex: "#b91c1c" },
    { label: "财务蓝", hex: "#1d4ed8" },
    { label: "靛青蓝", hex: "#0f4c81" },
] as const;

const eraserBrushPresets = [
    { label: "细", size: 14 },
    { label: "中", size: 26 },
    { label: "粗", size: 42 },
] as const;

const toolCatalog = [
    {
        id: "stamp" as const,
        name: "印章抠图",
        summary: "提取红蓝印泥并滤除白纸与黑色文字，支持框选局部与橡皮擦精修",
        icon: Stamp,
    },
    {
        id: "signature" as const,
        name: "签名抠图",
        summary: "自适应消除拍照纸面阴影，支持整页合同框选签名并擦除周边杂字",
        icon: PenTool,
    },
] as const;

function clamp01(value: number) {
    return value < 0 ? 0 : value > 1 ? 1 : value;
}

export type ImageToolsWorkspaceProps = {
    mode: "page" | "canvas";
    initialTool?: ImageToolId;
    initialBlob?: Blob | null;
    initialName?: string;
    onApplyToCanvas?: (payload: { blob: Blob; width: number; height: number; title: string }) => Promise<void>;
};

export function ImageToolsWorkspace({
    mode,
    initialTool = "stamp",
    initialBlob = null,
    initialName = "图片",
    onApplyToCanvas,
}: ImageToolsWorkspaceProps) {
    const [tool, setTool] = useState<ImageToolId>(initialTool);
    const [sourceBlob, setSourceBlob] = useState<Blob | null>(initialBlob);
    const [sourceName, setSourceName] = useState(initialName);
    const [sourcePreviewUrl, setSourcePreviewUrl] = useState("");
    const [decoded, setDecoded] = useState<{ buffer: PixelBuffer; naturalWidth: number; naturalHeight: number } | null>(null);
    const [decoding, setDecoding] = useState(false);
    const [decodeError, setDecodeError] = useState("");

    const [stampOptions, setStampOptions] = useState<StampOptions>(defaultStampOptions);
    const [signatureOptions, setSignatureOptions] = useState<SignatureOptions>(defaultSignatureOptions);

    // 框选区域（归一化原图坐标）与局部橡皮擦笔迹（归一化框选工作区坐标）。
    const [stageMode, setStageMode] = useState<StageMode>("preview");
    const [cropRect, setCropRect] = useState<NormalizedRect | null>(null);
    const [draftCrop, setDraftCrop] = useState<NormalizedRect | null>(null);
    const [eraserStrokes, setEraserStrokes] = useState<EraserStroke[]>([]);
    const [eraserSizePx, setEraserSizePx] = useState<number>(26);
    const [liveStroke, setLiveStroke] = useState<Array<{ x: number; y: number }>>([]);
    const [cursorPos, setCursorPos] = useState<{ x: number; y: number } | null>(null);

    const [backdrop, setBackdrop] = useState<BackdropMode>("checker");
    const [compareMode, setCompareMode] = useState(false);
    const [splitPercent, setSplitPercent] = useState(50);
    const [draggingFile, setDraggingFile] = useState(false);

    const [resultUrl, setResultUrl] = useState("");
    const [croppedSourceUrl, setCroppedSourceUrl] = useState("");
    const [resultMeta, setResultMeta] = useState<{
        width: number;
        height: number;
        foregroundPixels: number;
        bounds: TrimBounds;
        workingWidth: number;
        workingHeight: number;
    } | null>(null);
    const [exporting, setExporting] = useState<"download" | "copy" | "canvas" | null>(null);
    const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const cropStageRef = useRef<HTMLDivElement | null>(null);
    const draggingSplit = useRef(false);
    const erasingRef = useRef(false);
    const liveStrokeRef = useRef<Array<{ x: number; y: number }>>([]);
    const cropDragRef = useRef<{
        handle: CropHandle;
        startX: number;
        startY: number;
        origin: NormalizedRect;
    } | null>(null);

    // 同步画布快捷入口切换的初始图片。
    useEffect(() => {
        if (mode !== "canvas") return;
        setSourceBlob(initialBlob);
        setSourceName(initialName);
        setTool(initialTool);
    }, [mode, initialBlob, initialName, initialTool]);

    // 更换原图时重置框选、橡皮擦与预览状态，并生成原图预览地址供框选模式使用。
    useEffect(() => {
        setCropRect(null);
        setDraftCrop(null);
        setEraserStrokes([]);
        setLiveStroke([]);
        setStageMode("preview");
        setCompareMode(false);
        if (!sourceBlob) {
            setSourcePreviewUrl("");
            return;
        }
        const url = URL.createObjectURL(sourceBlob);
        setSourcePreviewUrl(url);
        return () => URL.revokeObjectURL(url);
    }, [sourceBlob]);

    // 独立页面支持 Ctrl+V 粘贴剪贴板图片。
    useEffect(() => {
        if (mode !== "page") return;
        const onPaste = (event: ClipboardEvent) => {
            const items = event.clipboardData?.items;
            if (!items) return;
            for (const item of items) {
                if (item.type.startsWith("image/")) {
                    const file = item.getAsFile();
                    if (file) {
                        event.preventDefault();
                        setSourceBlob(file);
                        setSourceName(file.name || "剪贴板图片");
                        setNotice(null);
                    }
                    break;
                }
            }
        };
        window.addEventListener("paste", onPaste);
        return () => window.removeEventListener("paste", onPaste);
    }, [mode]);

    // 解码交互预览缓冲区（限制长边确保拖动滑杆丝滑无卡顿）。
    useEffect(() => {
        if (!sourceBlob) {
            setDecoded(null);
            setDecodeError("");
            setResultUrl("");
            setCroppedSourceUrl("");
            setResultMeta(null);
            return;
        }
        let cancelled = false;
        setDecoding(true);
        setDecodeError("");
        void decodeImageBlob(sourceBlob, PREVIEW_MAX_EDGE)
            .then((info) => {
                if (!cancelled) setDecoded(info);
            })
            .catch((error) => {
                if (!cancelled) {
                    setDecoded(null);
                    setDecodeError(error instanceof Error ? error.message : "图片加载失败。");
                }
            })
            .finally(() => {
                if (!cancelled) setDecoding(false);
            });
        return () => { cancelled = true; };
    }, [sourceBlob]);

    // 实时执行本地像素提取并生成透明预览图。
    useEffect(() => {
        if (!decoded || !sourceBlob) return;
        let cancelled = false;
        let createdUrl = "";

        const timer = window.setTimeout(async () => {
            try {
                const extras = { region: cropRect, eraserStrokes };
                const extracted = tool === "stamp"
                    ? extractStamp(decoded.buffer, stampOptions, extras)
                    : extractSignature(decoded.buffer, signatureOptions, extras);
                const pngBlob = await encodePixelBufferToPng(extracted.image);
                if (cancelled) return;
                createdUrl = URL.createObjectURL(pngBlob);
                const sourceBounds: TrimBounds = {
                    x: extracted.regionBounds.x + extracted.bounds.x,
                    y: extracted.regionBounds.y + extracted.bounds.y,
                    width: extracted.bounds.width,
                    height: extracted.bounds.height,
                };
                const sourceCompare = compareMode
                    ? await renderCroppedSourceUrl(sourceBlob, decoded.buffer.width, decoded.buffer.height, sourceBounds)
                    : "";
                if (cancelled) {
                    URL.revokeObjectURL(createdUrl);
                    return;
                }
                setResultUrl((prev) => {
                    if (prev) URL.revokeObjectURL(prev);
                    return createdUrl;
                });
                setCroppedSourceUrl(sourceCompare);
                const scaleX = decoded.naturalWidth / decoded.buffer.width;
                const scaleY = decoded.naturalHeight / decoded.buffer.height;
                setResultMeta({
                    width: Math.max(1, Math.round(extracted.image.width * scaleX)),
                    height: Math.max(1, Math.round(extracted.image.height * scaleY)),
                    foregroundPixels: extracted.foregroundPixels,
                    bounds: extracted.bounds,
                    workingWidth: extracted.workingWidth,
                    workingHeight: extracted.workingHeight,
                });
            } catch (error) {
                if (!cancelled) {
                    setDecodeError(error instanceof Error ? error.message : "图像处理失败，请重试。");
                }
            }
        }, 40);

        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [decoded, sourceBlob, tool, stampOptions, signatureOptions, cropRect, eraserStrokes, compareMode]);

    // 卸载时释放预览对象 URL。
    useEffect(() => () => {
        if (resultUrl) URL.revokeObjectURL(resultUrl);
    }, [resultUrl]);

    const showNotice = useCallback((kind: "ok" | "error", text: string) => {
        setNotice({ kind, text });
        window.setTimeout(() => {
            setNotice((prev) => (prev?.text === text ? null : prev));
        }, 3200);
    }, []);

    /** 导出时按原图全分辨率应用框选区域与橡皮擦，保证无损清晰度。 */
    const buildFullResolutionPng = useCallback(async () => {
        if (!sourceBlob) throw new Error("请先选择图片。");
        const full = await decodeImageBlob(sourceBlob);
        const extras = { region: cropRect, eraserStrokes };
        const extracted = tool === "stamp"
            ? extractStamp(full.buffer, stampOptions, extras)
            : extractSignature(full.buffer, signatureOptions, extras);
        const blob = await encodePixelBufferToPng(extracted.image);
        return { blob, width: extracted.image.width, height: extracted.image.height, foregroundPixels: extracted.foregroundPixels };
    }, [sourceBlob, tool, stampOptions, signatureOptions, cropRect, eraserStrokes]);

    const baseTitle = useMemo(() => {
        const stem = sourceName.replace(/\.[^.]+$/, "").trim() || "图片";
        return `${stem}-${tool === "stamp" ? "印章透明底" : "电子签名"}`;
    }, [sourceName, tool]);

    const handleDownload = async () => {
        if (!sourceBlob || exporting) return;
        setExporting("download");
        try {
            const { blob } = await buildFullResolutionPng();
            downloadPngBlob(blob, `${baseTitle}.png`);
            showNotice("ok", "透明 PNG 已开始下载");
        } catch (error) {
            showNotice("error", error instanceof Error ? error.message : "导出失败，请重试。");
        } finally {
            setExporting(null);
        }
    };

    const handleCopy = async () => {
        if (!sourceBlob || exporting) return;
        setExporting("copy");
        try {
            const { blob } = await buildFullResolutionPng();
            const ok = await copyPngBlob(blob);
            if (ok) showNotice("ok", "已复制透明 PNG 到剪贴板");
            else showNotice("error", "当前浏览器环境不支持复制图片，请直接下载。");
        } catch (error) {
            showNotice("error", error instanceof Error ? error.message : "复制失败，请改为下载。");
        } finally {
            setExporting(null);
        }
    };

    const handleApplyCanvas = async () => {
        if (!sourceBlob || !onApplyToCanvas || exporting) return;
        setExporting("canvas");
        try {
            const { blob, width, height } = await buildFullResolutionPng();
            await onApplyToCanvas({ blob, width, height, title: baseTitle });
        } catch (error) {
            showNotice("error", error instanceof Error ? error.message : "写入画布失败，请重试。");
        } finally {
            setExporting(null);
        }
    };

    const acceptFile = (file: File | null | undefined) => {
        if (!file) return;
        if (!file.type.startsWith("image/")) {
            showNotice("error", "请选择 PNG、JPG、WebP 等图片文件。");
            return;
        }
        setSourceBlob(file);
        setSourceName(file.name || "本地图片");
        setNotice(null);
    };

    const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
        acceptFile(event.target.files?.[0]);
        event.target.value = "";
    };

    const handleDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        setDraggingFile(false);
        acceptFile(event.dataTransfer.files?.[0]);
    };

    // ---- 框选区域交互 ----
    const enterCropMode = () => {
        setCompareMode(false);
        setDraftCrop(cropRect);
        setStageMode("crop");
    };

    const applyDraftCrop = () => {
        if (draftCrop && draftCrop.width >= MIN_CROP_SPAN && draftCrop.height >= MIN_CROP_SPAN) {
            setCropRect(draftCrop);
            setEraserStrokes([]);
        }
        setStageMode("preview");
    };

    const resetCrop = () => {
        setCropRect(null);
        setDraftCrop(null);
        setEraserStrokes([]);
        setStageMode("preview");
    };

    const startCropDrag = (handle: CropHandle, event: ReactPointerEvent<HTMLElement>) => {
        event.stopPropagation();
        const rect = cropStageRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return;
        const x = clamp01((event.clientX - rect.left) / rect.width);
        const y = clamp01((event.clientY - rect.top) / rect.height);
        const origin: NormalizedRect = handle === "draw"
            ? { x, y, width: 0, height: 0 }
            : (draftCrop ?? { x: 0.15, y: 0.15, width: 0.7, height: 0.7 });
        cropDragRef.current = { handle, startX: x, startY: y, origin };
        if (handle === "draw") setDraftCrop(origin);
        event.currentTarget.setPointerCapture(event.pointerId);
    };

    const moveCropDrag = (event: ReactPointerEvent<HTMLElement>) => {
        const drag = cropDragRef.current;
        const rect = cropStageRef.current?.getBoundingClientRect();
        if (!drag || !rect || rect.width <= 0 || rect.height <= 0) return;
        const x = clamp01((event.clientX - rect.left) / rect.width);
        const y = clamp01((event.clientY - rect.top) / rect.height);
        const dx = x - drag.startX;
        const dy = y - drag.startY;
        const o = drag.origin;

        if (drag.handle === "draw") {
            const x0 = Math.min(drag.startX, x);
            const y0 = Math.min(drag.startY, y);
            setDraftCrop({ x: x0, y: y0, width: Math.abs(x - drag.startX), height: Math.abs(y - drag.startY) });
            return;
        }
        if (drag.handle === "move") {
            const nextX = Math.max(0, Math.min(1 - o.width, o.x + dx));
            const nextY = Math.max(0, Math.min(1 - o.height, o.y + dy));
            setDraftCrop({ ...o, x: nextX, y: nextY });
            return;
        }
        let left = o.x;
        let top = o.y;
        let right = o.x + o.width;
        let bottom = o.y + o.height;
        if (drag.handle === "nw" || drag.handle === "sw") left = Math.min(right - MIN_CROP_SPAN, clamp01(o.x + dx));
        if (drag.handle === "ne" || drag.handle === "se") right = Math.max(left + MIN_CROP_SPAN, clamp01(o.x + o.width + dx));
        if (drag.handle === "nw" || drag.handle === "ne") top = Math.min(bottom - MIN_CROP_SPAN, clamp01(o.y + dy));
        if (drag.handle === "sw" || drag.handle === "se") bottom = Math.max(top + MIN_CROP_SPAN, clamp01(o.y + o.height + dy));
        setDraftCrop({ x: left, y: top, width: right - left, height: bottom - top });
    };

    const endCropDrag = () => {
        const drag = cropDragRef.current;
        cropDragRef.current = null;
        if (!drag) return;
        if (drag.handle === "draw") {
            setDraftCrop((prev) => (prev && prev.width >= MIN_CROP_SPAN && prev.height >= MIN_CROP_SPAN ? prev : cropRect));
        }
    };

    // ---- 前后对比 & 局部橡皮擦交互 ----
    const updateSplitFromPointer = (clientX: number) => {
        const rect = stageRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0) return;
        const pct = ((clientX - rect.left) / rect.width) * 100;
        setSplitPercent(Math.max(4, Math.min(96, pct)));
    };

    const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (stageMode === "eraser") {
            const rect = stageRef.current?.getBoundingClientRect();
            if (!rect || rect.width <= 0 || rect.height <= 0 || !resultMeta) return;
            erasingRef.current = true;
            event.currentTarget.setPointerCapture(event.pointerId);
            const pt = {
                x: clamp01((event.clientX - rect.left) / rect.width),
                y: clamp01((event.clientY - rect.top) / rect.height),
            };
            liveStrokeRef.current = [pt];
            setLiveStroke([pt]);
            setCursorPos({ x: event.clientX - rect.left, y: event.clientY - rect.top });
            return;
        }
        if (compareMode) {
            draggingSplit.current = true;
            event.currentTarget.setPointerCapture(event.pointerId);
            updateSplitFromPointer(event.clientX);
        }
    };

    const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
        const rect = stageRef.current?.getBoundingClientRect();
        if (stageMode === "eraser" && rect && rect.width > 0 && rect.height > 0) {
            setCursorPos({ x: event.clientX - rect.left, y: event.clientY - rect.top });
            if (!erasingRef.current) return;
            const pt = {
                x: clamp01((event.clientX - rect.left) / rect.width),
                y: clamp01((event.clientY - rect.top) / rect.height),
            };
            const prev = liveStrokeRef.current;
            const last = prev[prev.length - 1];
            if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) > 0.004) {
                const next = [...prev, pt];
                liveStrokeRef.current = next;
                setLiveStroke(next);
            }
            return;
        }
        if (draggingSplit.current) {
            updateSplitFromPointer(event.clientX);
        }
    };

    const handleStagePointerUp = () => {
        if (erasingRef.current) {
            erasingRef.current = false;
            const points = liveStrokeRef.current;
            liveStrokeRef.current = [];
            setLiveStroke([]);
            const rect = stageRef.current?.getBoundingClientRect();
            if (points.length > 0 && rect && rect.width > 0 && resultMeta) {
                const { bounds, workingWidth, workingHeight } = resultMeta;
                // 将当前显示图上的归一化坐标映射回框选工作区归一化坐标，保证自动裁切后仍与全分辨率导出严格对齐。
                const mappedPoints = points.map((p) => ({
                    x: (bounds.x + p.x * bounds.width) / workingWidth,
                    y: (bounds.y + p.y * bounds.height) / workingHeight,
                }));
                const radiusInWorkingPx = (eraserSizePx / 2) * (bounds.width / rect.width);
                const radius = radiusInWorkingPx / Math.max(workingWidth, workingHeight);
                setEraserStrokes((prev) => [...prev, { radius, points: mappedPoints }]);
            }
            return;
        }
        draggingSplit.current = false;
    };

    const resetCurrentOptions = () => {
        if (tool === "stamp") setStampOptions(defaultStampOptions);
        else setSignatureOptions(defaultSignatureOptions);
    };

    const backdropClass = backdrop === "checker"
        ? "image-tools-checker"
        : backdrop === "light"
            ? "bg-white"
            : "bg-zinc-900";

    const livePolyline = useMemo(
        () => liveStroke.map((pt) => `${(pt.x * 100).toFixed(2)},${(pt.y * 100).toFixed(2)}`).join(" "),
        [liveStroke],
    );

    const hasValidDraftCrop = Boolean(draftCrop && draftCrop.width >= MIN_CROP_SPAN && draftCrop.height >= MIN_CROP_SPAN);

    return (
        <div className={cn("image-tools-root flex min-h-0 flex-col", mode === "page" ? "mx-auto w-full max-w-6xl gap-5 px-4 py-5 sm:px-6 sm:py-6" : "h-full gap-4 p-4 sm:p-5")}>
            {/* 顶部标题与工具切换 */}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                    {mode === "page" ? (
                        <div className="flex items-center gap-2.5">
                            <h1 className="text-xl font-semibold tracking-tight text-foreground">图像工具</h1>
                            <Badge variant="secondary" className="gap-1 font-normal">
                                <ShieldCheck className="size-3" />
                                纯本地处理
                            </Badge>
                        </div>
                    ) : null}
                    <p className="text-xs text-muted-foreground">
                        {tool === "stamp"
                            ? "按色度提取印泥并滤除白纸与黑字；整页文档可先「框选区域」再用「橡皮擦」精修"
                            : "自适应纸面光照消除阴影；整页合同请先点击「框选区域」框出签名，并用「橡皮擦」去掉周边杂字"}
                    </p>
                </div>

                {/* 工具分段切换 */}
                <div role="tablist" aria-label="图像处理工具" className="inline-grid grid-cols-2 gap-1 rounded-xl border border-border/80 bg-muted/50 p-1">
                    {toolCatalog.map((item) => {
                        const Icon = item.icon;
                        const active = tool === item.id;
                        return (
                            <button
                                key={item.id}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                onClick={() => setTool(item.id)}
                                className={cn(
                                    "flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-all",
                                    active
                                        ? "bg-background text-foreground shadow-xs"
                                        : "text-muted-foreground hover:text-foreground",
                                )}
                            >
                                <Icon className="size-3.5" />
                                <span>{item.name}</span>
                            </button>
                        );
                    })}
                </div>
            </div>

            {/* 工具说明卡片（独立页未选图时展示完整工具清单） */}
            {mode === "page" && !sourceBlob ? (
                <div className="grid gap-3 sm:grid-cols-2">
                    {toolCatalog.map((item) => {
                        const Icon = item.icon;
                        const active = tool === item.id;
                        return (
                            <button
                                key={item.id}
                                type="button"
                                onClick={() => setTool(item.id)}
                                className={cn(
                                    "flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 text-left transition-all",
                                    active
                                        ? "border-primary/50 bg-primary/5 shadow-xs"
                                        : "border-border/80 bg-card/50 hover:border-border hover:bg-muted/40",
                                )}
                            >
                                <div className={cn(
                                    "grid size-9 shrink-0 place-items-center rounded-lg",
                                    active ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
                                )}>
                                    <Icon className="size-4" />
                                </div>
                                <div className="min-w-0 space-y-1">
                                    <div className="flex items-center gap-2">
                                        <span className="text-sm font-medium text-foreground">{item.name}</span>
                                        {active ? <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">当前选中</Badge> : null}
                                    </div>
                                    <p className="text-xs leading-relaxed text-muted-foreground">{item.summary}</p>
                                </div>
                            </button>
                        );
                    })}
                </div>
            ) : null}

            {/* 状态提示条 */}
            {(decodeError || notice) ? (
                <div
                    role={decodeError || notice?.kind === "error" ? "alert" : "status"}
                    className={cn(
                        "flex items-center gap-2 rounded-xl border px-3 py-2 text-xs",
                        decodeError || notice?.kind === "error"
                            ? "border-destructive/30 bg-destructive/10 text-destructive"
                            : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                    )}
                >
                    {decodeError || notice?.kind === "error" ? <AlertCircle className="size-4 shrink-0" /> : <Check className="size-4 shrink-0" />}
                    <span>{decodeError || notice?.text}</span>
                </div>
            ) : null}

            {/* 主工作区：左预览舞台 + 右参数面板 */}
            <div className={cn(
                "grid min-h-0 flex-1 gap-4",
                mode === "canvas" ? "lg:grid-cols-[minmax(0,1fr)_288px]" : "lg:grid-cols-[minmax(0,1fr)_316px]",
            )}>
                {/* 左侧预览舞台 */}
                <div className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-border/80 bg-card/40">
                    {/* 预览控制栏 */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
                        <div className="flex items-center gap-1">
                            {([
                                ["checker", "透明底"],
                                ["light", "浅底"],
                                ["dark", "深底"],
                            ] as const).map(([key, label]) => (
                                <button
                                    key={key}
                                    type="button"
                                    disabled={stageMode === "crop"}
                                    onClick={() => setBackdrop(key)}
                                    className={cn(
                                        "h-7 cursor-pointer rounded-md px-2 text-xs transition-colors disabled:opacity-40",
                                        backdrop === key && stageMode !== "crop"
                                            ? "bg-muted font-medium text-foreground"
                                            : "text-muted-foreground hover:text-foreground",
                                    )}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                            {sourceBlob ? (
                                <>
                                    <Button
                                        type="button"
                                        variant={stageMode === "crop" ? "default" : cropRect ? "secondary" : "outline"}
                                        size="xs"
                                        onClick={() => (stageMode === "crop" ? applyDraftCrop() : enterCropMode())}
                                    >
                                        <Crop className="size-3.5" />
                                        {stageMode === "crop" ? "完成框选" : cropRect ? "重选区域" : "框选区域"}
                                    </Button>
                                    <Button
                                        type="button"
                                        variant={stageMode === "eraser" ? "default" : eraserStrokes.length > 0 ? "secondary" : "outline"}
                                        size="xs"
                                        onClick={() => {
                                            setCompareMode(false);
                                            setStageMode((prev) => (prev === "eraser" ? "preview" : "eraser"));
                                        }}
                                    >
                                        <Eraser className="size-3.5" />
                                        {stageMode === "eraser" ? "完成擦除" : "橡皮擦"}
                                    </Button>
                                    <Button
                                        type="button"
                                        variant={compareMode && stageMode === "preview" ? "secondary" : "ghost"}
                                        size="xs"
                                        onClick={() => {
                                            setStageMode("preview");
                                            setCompareMode((prev) => !prev);
                                        }}
                                    >
                                        <Columns2 className="size-3.5" />
                                        {compareMode && stageMode === "preview" ? "退出对比" : "对比"}
                                    </Button>
                                </>
                            ) : null}
                            {mode === "page" ? (
                                <Button
                                    type="button"
                                    variant="outline"
                                    size="xs"
                                    onClick={() => fileInputRef.current?.click()}
                                >
                                    <Upload className="size-3.5" />
                                    {sourceBlob ? "换图" : "选择图片"}
                                </Button>
                            ) : null}
                        </div>
                    </div>

                    {/* 框选区域辅助条 */}
                    {sourceBlob && stageMode === "crop" ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-3 py-2 text-xs">
                            <span className="text-muted-foreground">
                                在原图上拖拽框出签名或印章，可拖动框内移动或拖动四角调整大小
                            </span>
                            <div className="flex items-center gap-1.5">
                                {cropRect || draftCrop ? (
                                    <Button type="button" variant="ghost" size="xs" onClick={resetCrop}>
                                        选全图
                                    </Button>
                                ) : null}
                                <Button type="button" size="xs" disabled={!hasValidDraftCrop} onClick={applyDraftCrop}>
                                    <Check className="size-3.5" />
                                    应用框选
                                </Button>
                            </div>
                        </div>
                    ) : null}

                    {/* 局部橡皮擦辅助条 */}
                    {sourceBlob && stageMode === "eraser" ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-3 py-2 text-xs">
                            <div className="flex items-center gap-2">
                                <span className="text-muted-foreground">画笔大小</span>
                                <div className="inline-flex items-center gap-1 rounded-md bg-background/80 p-0.5">
                                    {eraserBrushPresets.map((preset) => (
                                        <button
                                            key={preset.size}
                                            type="button"
                                            onClick={() => setEraserSizePx(preset.size)}
                                            className={cn(
                                                "h-6 cursor-pointer rounded px-2 text-[11px] font-medium transition-colors",
                                                eraserSizePx === preset.size
                                                    ? "bg-foreground text-background"
                                                    : "text-muted-foreground hover:text-foreground",
                                            )}
                                        >
                                            {preset.label}
                                        </button>
                                    ))}
                                </div>
                            </div>
                            <div className="flex items-center gap-1.5">
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    disabled={eraserStrokes.length === 0}
                                    onClick={() => setEraserStrokes((prev) => prev.slice(0, -1))}
                                >
                                    <Undo2 className="size-3.5" />
                                    撤销
                                </Button>
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    disabled={eraserStrokes.length === 0}
                                    onClick={() => setEraserStrokes([])}
                                >
                                    <Trash2 className="size-3.5" />
                                    清除擦除
                                </Button>
                            </div>
                        </div>
                    ) : null}

                    <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={handleFileChange}
                    />

                    {/* 预览内容区 */}
                    {!sourceBlob ? (
                        <div
                            onDragOver={(event) => { event.preventDefault(); setDraggingFile(true); }}
                            onDragLeave={() => setDraggingFile(false)}
                            onDrop={handleDrop}
                            onClick={() => fileInputRef.current?.click()}
                            className={cn(
                                "flex min-h-[300px] flex-1 cursor-pointer flex-col items-center justify-center gap-3 p-8 text-center transition-colors",
                                draggingFile ? "bg-primary/8" : "hover:bg-muted/30",
                            )}
                        >
                            <div className="grid size-12 place-items-center rounded-2xl border border-border/80 bg-background text-muted-foreground shadow-xs">
                                <ImageIcon className="size-5" />
                            </div>
                            <div className="space-y-1">
                                <p className="text-sm font-medium text-foreground">
                                    点击上传、拖拽图片到此处，或直接 Ctrl+V 粘贴
                                </p>
                                <p className="text-xs text-muted-foreground">
                                    {tool === "stamp"
                                        ? "支持白纸/合同/发票上的红色、蓝色或彩色印章照片"
                                        : "支持整页合同或白纸手写签名照片，上传后可先框选签名区域"}
                                </p>
                            </div>
                            <Button type="button" variant="outline" size="sm">
                                <Upload className="size-3.5" />
                                从本地选择图片
                            </Button>
                        </div>
                    ) : stageMode === "crop" ? (
                        /* 原图框选舞台 */
                        <div className="relative flex min-h-[320px] flex-1 items-center justify-center overflow-hidden bg-muted/40 p-5">
                            {sourcePreviewUrl ? (
                                <div
                                    ref={cropStageRef}
                                    onPointerDown={(event) => startCropDrag("draw", event)}
                                    onPointerMove={moveCropDrag}
                                    onPointerUp={endCropDrag}
                                    onDoubleClick={() => { if (hasValidDraftCrop) applyDraftCrop(); }}
                                    className="relative inline-flex max-h-[54dvh] max-w-full cursor-crosshair select-none touch-none overflow-hidden rounded-lg shadow-sm"
                                >
                                    <img
                                        src={sourcePreviewUrl}
                                        alt="框选原图区域"
                                        draggable={false}
                                        className="block max-h-[54dvh] max-w-full object-contain"
                                    />
                                    {draftCrop && (draftCrop.width > 0.005 || draftCrop.height > 0.005) ? (
                                        <div
                                            onPointerDown={(event) => startCropDrag("move", event)}
                                            onPointerMove={moveCropDrag}
                                            onPointerUp={endCropDrag}
                                            className="absolute cursor-move border-2 border-primary"
                                            style={{
                                                left: `${draftCrop.x * 100}%`,
                                                top: `${draftCrop.y * 100}%`,
                                                width: `${draftCrop.width * 100}%`,
                                                height: `${draftCrop.height * 100}%`,
                                                boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.45)",
                                            }}
                                        >
                                            {(["nw", "ne", "sw", "se"] as const).map((corner) => (
                                                <span
                                                    key={corner}
                                                    onPointerDown={(event) => startCropDrag(corner, event)}
                                                    onPointerMove={moveCropDrag}
                                                    onPointerUp={endCropDrag}
                                                    className={cn(
                                                        "absolute size-3 rounded-full border-2 border-primary bg-background shadow-xs",
                                                        corner === "nw" && "-top-1.5 -left-1.5 cursor-nwse-resize",
                                                        corner === "ne" && "-top-1.5 -right-1.5 cursor-nesw-resize",
                                                        corner === "sw" && "-bottom-1.5 -left-1.5 cursor-nesw-resize",
                                                        corner === "se" && "-bottom-1.5 -right-1.5 cursor-nwse-resize",
                                                    )}
                                                />
                                            ))}
                                        </div>
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                    ) : (
                        /* 结果预览 & 橡皮擦舞台 */
                        <div className={cn("relative flex min-h-[320px] flex-1 items-center justify-center overflow-hidden p-5", backdropClass)}>
                            {decoding ? (
                                <div className="flex items-center gap-2 rounded-full bg-background/90 px-3.5 py-2 text-xs text-foreground shadow-sm">
                                    <Loader2 className="size-3.5 animate-spin" />
                                    正在读取图片…
                                </div>
                            ) : resultUrl ? (
                                <div
                                    ref={stageRef}
                                    onPointerDown={handleStagePointerDown}
                                    onPointerMove={handleStagePointerMove}
                                    onPointerUp={handleStagePointerUp}
                                    onPointerLeave={() => setCursorPos(null)}
                                    className={cn(
                                        "relative inline-flex max-h-[54dvh] max-w-full select-none items-center justify-center overflow-hidden rounded-lg",
                                        stageMode === "eraser" && "cursor-none touch-none",
                                        stageMode === "preview" && compareMode && "cursor-ew-resize touch-none",
                                    )}
                                >
                                    <img
                                        src={resultUrl}
                                        alt="抠图结果预览"
                                        draggable={false}
                                        className="block max-h-[54dvh] max-w-full object-contain"
                                    />

                                    {/* 橡皮擦实时笔迹轨迹与画笔光标 */}
                                    {stageMode === "eraser" && liveStroke.length > 0 ? (
                                        <svg
                                            viewBox="0 0 100 100"
                                            preserveAspectRatio="none"
                                            className="pointer-events-none absolute inset-0 size-full"
                                        >
                                            {liveStroke.length === 1 ? (
                                                <circle
                                                    cx={liveStroke[0].x * 100}
                                                    cy={liveStroke[0].y * 100}
                                                    r={Math.max(1.2, (eraserSizePx / Math.max(1, stageRef.current?.clientWidth ?? 300)) * 50)}
                                                    fill="rgba(239, 68, 68, 0.45)"
                                                />
                                            ) : (
                                                <polyline
                                                    points={livePolyline}
                                                    fill="none"
                                                    stroke="rgba(239, 68, 68, 0.45)"
                                                    strokeWidth={(eraserSizePx / Math.max(1, stageRef.current?.clientWidth ?? 300)) * 100}
                                                    strokeLinecap="round"
                                                    strokeLinejoin="round"
                                                />
                                            )}
                                        </svg>
                                    ) : null}

                                    {stageMode === "eraser" && cursorPos ? (
                                        <span
                                            className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-rose-500 bg-rose-500/15 shadow-xs"
                                            style={{
                                                left: cursorPos.x,
                                                top: cursorPos.y,
                                                width: eraserSizePx,
                                                height: eraserSizePx,
                                            }}
                                        />
                                    ) : null}

                                    {/* 前后对比分割线 */}
                                    {stageMode === "preview" && compareMode && croppedSourceUrl ? (
                                        <>
                                            <img
                                                src={croppedSourceUrl}
                                                alt="原图对比"
                                                draggable={false}
                                                className="pointer-events-none absolute inset-0 size-full object-contain"
                                                style={{ clipPath: `inset(0 ${100 - splitPercent}% 0 0)` }}
                                            />
                                            <div
                                                className="pointer-events-none absolute inset-y-0 w-0.5 bg-primary shadow-[0_0_8px_rgba(0,0,0,0.45)]"
                                                style={{ left: `${splitPercent}%` }}
                                            >
                                                <div className="absolute top-1/2 left-1/2 grid size-7 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-border bg-background text-foreground shadow-md">
                                                    <Columns2 className="size-3.5" />
                                                </div>
                                            </div>
                                        </>
                                    ) : null}
                                </div>
                            ) : null}

                            {/* 整页文档签名引导：未框选时在底部给出轻量一键框选提示 */}
                            {!decoding && stageMode === "preview" && tool === "signature" && !cropRect && resultMeta && resultMeta.foregroundPixels > 0 ? (
                                <button
                                    type="button"
                                    onClick={enterCropMode}
                                    className="absolute bottom-3 left-1/2 flex -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-background/95 px-3 py-1 text-xs text-foreground shadow-sm transition hover:bg-accent"
                                >
                                    <Crop className="size-3.5 text-primary" />
                                    <span>整页文档含印刷字？点此框选签名区域</span>
                                </button>
                            ) : null}

                            {/* 无有效前景提示 */}
                            {!decoding && resultMeta && resultMeta.foregroundPixels === 0 ? (
                                <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-amber-500/30 bg-background/95 px-3 py-1 text-xs text-amber-700 shadow-sm dark:text-amber-300">
                                    未检测到前景内容，请调高灵敏度、重选区域或清除擦除
                                </div>
                            ) : null}
                        </div>
                    )}

                    {/* 底部尺寸信息条 */}
                    {resultMeta ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-3 py-2 text-[11px] text-muted-foreground">
                            <div className="flex min-w-0 items-center gap-2">
                                <span className="truncate">{sourceName}</span>
                                {cropRect ? (
                                    <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[10px] font-normal">已框选局部</Badge>
                                ) : null}
                                {eraserStrokes.length > 0 ? (
                                    <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[10px] font-normal">已擦除 {eraserStrokes.length} 笔</Badge>
                                ) : null}
                            </div>
                            <span className="tabular-nums">
                                输出尺寸：{resultMeta.width} × {resultMeta.height} px · 透明 PNG
                            </span>
                        </div>
                    ) : null}
                </div>

                {/* 右侧参数调节面板 */}
                <div className="flex flex-col justify-between gap-4 rounded-2xl border border-border/80 bg-card/50 p-4">
                    <div className="space-y-4">
                        <div className="flex items-center justify-between">
                            <span className="text-sm font-medium text-foreground">
                                {tool === "stamp" ? "印章参数" : "签名参数"}
                            </span>
                            <Button type="button" variant="ghost" size="xs" onClick={resetCurrentOptions}>
                                <RotateCcw className="size-3" />
                                恢复默认
                            </Button>
                        </div>

                        {tool === "stamp" ? (
                            <div className="space-y-4">
                                <div className="space-y-2">
                                    <Label className="text-xs text-muted-foreground">印章颜色</Label>
                                    <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted/60 p-1">
                                        {([
                                            ["red", "红色印章", "#d92121"],
                                            ["blue", "蓝色印章", "#1d4ed8"],
                                            ["auto", "自动色彩", undefined],
                                        ] as const).map(([value, label, nextTint]) => (
                                            <button
                                                key={value}
                                                type="button"
                                                onClick={() => setStampOptions((prev) => ({
                                                    ...prev,
                                                    color: value as StampColorMode,
                                                    tintColor: nextTint ?? prev.tintColor,
                                                }))}
                                                className={cn(
                                                    "h-7 cursor-pointer rounded-md text-xs font-medium transition-all",
                                                    stampOptions.color === value
                                                        ? "bg-background text-foreground shadow-xs"
                                                        : "text-muted-foreground hover:text-foreground",
                                                )}
                                            >
                                                {label}
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                <SliderControl
                                    label="提取灵敏度"
                                    value={stampOptions.sensitivity}
                                    onChange={(sensitivity) => setStampOptions((prev) => ({ ...prev, sensitivity }))}
                                    hint="调高可保留较淡印泥，调低可过滤浅色纸面杂点"
                                />

                                <SliderControl
                                    label="边缘柔和度"
                                    value={stampOptions.smoothness}
                                    onChange={(smoothness) => setStampOptions((prev) => ({ ...prev, smoothness }))}
                                    hint="柔化边缘锯齿，保留印章盖印颗粒感"
                                />

                                <Separator />

                                <label className="flex cursor-pointer items-center justify-between gap-3 text-xs">
                                    <span className="text-foreground">印泥纯色增强</span>
                                    <Switch
                                        size="sm"
                                        checked={stampOptions.enhanceColor}
                                        onCheckedChange={(enhanceColor) => setStampOptions((prev) => ({ ...prev, enhanceColor }))}
                                    />
                                </label>

                                {stampOptions.enhanceColor && stampOptions.color !== "auto" ? (
                                    <div className="flex flex-wrap items-center gap-2">
                                        {stampSwatches.map((swatch) => {
                                            const selected = stampOptions.tintColor?.toLowerCase() === swatch.hex;
                                            return (
                                                <button
                                                    key={swatch.hex}
                                                    type="button"
                                                    title={swatch.label}
                                                    onClick={() => setStampOptions((prev) => ({ ...prev, tintColor: swatch.hex }))}
                                                    className={cn(
                                                        "flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2 text-[11px] transition-colors",
                                                        selected ? "border-foreground bg-muted font-medium" : "border-border/80 hover:bg-muted/50",
                                                    )}
                                                >
                                                    <span className="size-3 rounded-full" style={{ backgroundColor: swatch.hex }} />
                                                    <span>{swatch.label}</span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                ) : null}

                                <label className="flex cursor-pointer items-center justify-between gap-3 text-xs">
                                    <span className="text-foreground">自动裁切四周透明留白</span>
                                    <Switch
                                        size="sm"
                                        checked={stampOptions.autoTrim}
                                        onCheckedChange={(autoTrim) => setStampOptions((prev) => ({ ...prev, autoTrim }))}
                                    />
                                </label>
                            </div>
                        ) : (
                            <div className="space-y-4">
                                <div className="space-y-2">
                                    <Label className="text-xs text-muted-foreground">墨迹输出颜色</Label>
                                    <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted/60 p-1">
                                        {([
                                            ["black", "纯黑签名"],
                                            ["blue", "深蓝笔迹"],
                                            ["original", "保留原色"],
                                        ] as const).map(([value, label]) => (
                                            <button
                                                key={value}
                                                type="button"
                                                onClick={() => setSignatureOptions((prev) => ({ ...prev, inkMode: value as SignatureInkMode }))}
                                                className={cn(
                                                    "h-7 cursor-pointer rounded-md text-xs font-medium transition-all",
                                                    signatureOptions.inkMode === value
                                                        ? "bg-background text-foreground shadow-xs"
                                                        : "text-muted-foreground hover:text-foreground",
                                                )}
                                            >
                                                {label}
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                <SliderControl
                                    label="笔迹灵敏度"
                                    value={signatureOptions.sensitivity}
                                    onChange={(sensitivity) => setSignatureOptions((prev) => ({ ...prev, sensitivity }))}
                                    hint="调高可捕捉细笔锋，调低可消除纸纹与背景噪点"
                                />

                                <SliderControl
                                    label="笔迹浓淡"
                                    value={signatureOptions.thickness}
                                    onChange={(thickness) => setSignatureOptions((prev) => ({ ...prev, thickness }))}
                                    hint="增强笔画饱和度，让电子签名更清晰醒目"
                                />

                                <Separator />

                                <label className="flex cursor-pointer items-center justify-between gap-3 text-xs">
                                    <span className="text-foreground">自动裁切四周透明留白</span>
                                    <Switch
                                        size="sm"
                                        checked={signatureOptions.autoTrim}
                                        onCheckedChange={(autoTrim) => setSignatureOptions((prev) => ({ ...prev, autoTrim }))}
                                    />
                                </label>
                            </div>
                        )}
                    </div>

                    {/* 底部操作按钮 */}
                    <div className="space-y-2 border-t border-border/70 pt-3">
                        {mode === "canvas" && onApplyToCanvas ? (
                            <>
                                <Button
                                    type="button"
                                    className="w-full"
                                    disabled={!sourceBlob || decoding || Boolean(exporting) || resultMeta?.foregroundPixels === 0}
                                    onClick={() => void handleApplyCanvas()}
                                >
                                    {exporting === "canvas" ? <Loader2 className="size-4 animate-spin" /> : <PlusCircle className="size-4" />}
                                    {exporting === "canvas" ? "正在写入画布…" : "生成新节点到画布"}
                                </Button>
                                <Button
                                    type="button"
                                    variant="outline"
                                    className="w-full"
                                    disabled={!sourceBlob || decoding || Boolean(exporting) || resultMeta?.foregroundPixels === 0}
                                    onClick={() => void handleDownload()}
                                >
                                    {exporting === "download" ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                                    下载透明 PNG
                                </Button>
                            </>
                        ) : (
                            <>
                                <Button
                                    type="button"
                                    className="w-full"
                                    disabled={!sourceBlob || decoding || Boolean(exporting) || resultMeta?.foregroundPixels === 0}
                                    onClick={() => void handleDownload()}
                                >
                                    {exporting === "download" ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                                    {exporting === "download" ? "正在导出…" : "下载透明 PNG"}
                                </Button>
                                <Button
                                    type="button"
                                    variant="outline"
                                    className="w-full"
                                    disabled={!sourceBlob || decoding || Boolean(exporting) || resultMeta?.foregroundPixels === 0}
                                    onClick={() => void handleCopy()}
                                >
                                    {exporting === "copy" ? <Loader2 className="size-4 animate-spin" /> : <Copy className="size-4" />}
                                    复制透明图
                                </Button>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}

function SliderControl({
    label,
    value,
    onChange,
    hint,
}: {
    label: string;
    value: number;
    onChange: (next: number) => void;
    hint: string;
}) {
    return (
        <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
                <Label className="text-muted-foreground">{label}</Label>
                <span className="font-mono text-[11px] tabular-nums text-foreground">{value}</span>
            </div>
            <input
                type="range"
                min={0}
                max={100}
                value={value}
                onChange={(event) => onChange(Number(event.currentTarget.value))}
                className="image-tools-range"
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">{hint}</p>
        </div>
    );
}
