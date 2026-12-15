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
        icon: Stamp,
        subtitle: "提取红蓝印泥并自动过滤白纸与黑色印刷字，输出透明底镂空印章",
        emptyTitle: "上传图片开始印章抠图",
        emptyDesc: "支持点击上传、拖拽或 Ctrl+V 粘贴；合同或发票照片上传后可先框选印章再精修",
        step2Desc: "自动去底，可框选印章或用橡皮擦去掉周边杂点",
    },
    {
        id: "signature" as const,
        name: "签名抠图",
        icon: PenTool,
        subtitle: "自适应消除拍照纸面阴影，整页合同可框选签名并用橡皮擦去掉周边杂字",
        emptyTitle: "上传图片开始签名抠图",
        emptyDesc: "支持点击上传、拖拽或 Ctrl+V 粘贴；整页合同照片上传后直接框出签名即可提取",
        step2Desc: "框出签名区域、擦除冒号或印刷字并微调笔迹浓淡",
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

    const currentTool = toolCatalog.find((item) => item.id === tool) ?? toolCatalog[0];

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

    const canvasAreaClass = stageMode === "crop"
        ? "image-tools-canvas-area is-crop"
        : backdrop === "checker"
            ? "image-tools-canvas-area image-tools-checker"
            : backdrop === "light"
                ? "image-tools-canvas-area is-light"
                : "image-tools-canvas-area is-dark";

    const livePolyline = useMemo(
        () => liveStroke.map((pt) => `${(pt.x * 100).toFixed(2)},${(pt.y * 100).toFixed(2)}`).join(" "),
        [liveStroke],
    );

    const hasValidDraftCrop = Boolean(draftCrop && draftCrop.width >= MIN_CROP_SPAN && draftCrop.height >= MIN_CROP_SPAN);

    return (
        <div className={`image-tools-root ${mode === "page" ? "is-page" : "is-canvas"}`}>
            {/* 顶部标题栏 + 唯一横向工具切换 */}
            <div className="image-tools-header">
                <div className="image-tools-title-block">
                    {mode === "page" ? (
                        <div className="image-tools-title-row">
                            <h1 className="image-tools-title">图像工具</h1>
                            <Badge variant="secondary" className="gap-1 font-normal">
                                <ShieldCheck className="size-3" />
                                纯本地处理
                            </Badge>
                        </div>
                    ) : null}
                    <p className="image-tools-subtitle">{currentTool.subtitle}</p>
                </div>

                <div role="tablist" aria-label="图像处理工具" className="image-tools-tabs">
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
                                className="image-tools-tab"
                            >
                                <Icon className="size-3.5" />
                                <span>{item.name}</span>
                            </button>
                        );
                    })}
                </div>
            </div>

            {/* 状态提示条 */}
            {(decodeError || notice) ? (
                <div
                    role={decodeError || notice?.kind === "error" ? "alert" : "status"}
                    className={`image-tools-banner ${decodeError || notice?.kind === "error" ? "is-error" : ""}`}
                >
                    {decodeError || notice?.kind === "error" ? <AlertCircle className="size-4 shrink-0" /> : <Check className="size-4 shrink-0" />}
                    <span>{decodeError || notice?.text}</span>
                </div>
            ) : null}

            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={handleFileChange}
            />

            {/* 未选图：居中聚焦上传引导，去除多余空白侧栏与重复按钮 */}
            {!sourceBlob ? (
                <div className="image-tools-empty-shell">
                    <div
                        onDragOver={(event) => { event.preventDefault(); setDraggingFile(true); }}
                        onDragLeave={() => setDraggingFile(false)}
                        onDrop={handleDrop}
                        onClick={() => fileInputRef.current?.click()}
                        className={`image-tools-dropzone ${draggingFile ? "is-dragging" : ""}`}
                    >
                        <div className="image-tools-dropzone-icon">
                            <ImageIcon className="size-5" />
                        </div>
                        <div>
                            <p className="image-tools-dropzone-title">{currentTool.emptyTitle}</p>
                            <p className="image-tools-dropzone-desc">{currentTool.emptyDesc}</p>
                        </div>
                        <Button type="button" size="sm">
                            <Upload className="size-3.5" />
                            选择本地图片
                        </Button>
                    </div>

                    <div className="image-tools-steps">
                        <div className="image-tools-step">
                            <span className="image-tools-step-num">1</span>
                            <div>
                                <p className="image-tools-step-title">导入原图</p>
                                <p className="image-tools-step-desc">本地选图、拖拽或 Ctrl+V 直接粘贴，原图不上传云端</p>
                            </div>
                        </div>
                        <div className="image-tools-step">
                            <span className="image-tools-step-num">2</span>
                            <div>
                                <p className="image-tools-step-title">框选与精修</p>
                                <p className="image-tools-step-desc">{currentTool.step2Desc}</p>
                            </div>
                        </div>
                        <div className="image-tools-step">
                            <span className="image-tools-step-num">3</span>
                            <div>
                                <p className="image-tools-step-title">高清透明导出</p>
                                <p className="image-tools-step-desc">按原图分辨率导出透明 PNG，或一键复制粘贴使用</p>
                            </div>
                        </div>
                    </div>
                </div>
            ) : (
                /* 已选图：宽屏左右双栏（预览舞台 + 参数面板），窄屏自动上下布局 */
                <div className="image-tools-workbench">
                    {/* 左侧预览舞台 */}
                    <div className="image-tools-stage-card">
                        <div className="image-tools-toolbar">
                            <div className="image-tools-backdrop-pills">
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
                                        className={`image-tools-backdrop-btn ${backdrop === key && stageMode !== "crop" ? "is-active" : ""}`}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </div>

                            <div className="image-tools-toolbar-group">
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
                                {mode === "page" ? (
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="xs"
                                        onClick={() => fileInputRef.current?.click()}
                                    >
                                        <Upload className="size-3.5" />
                                        换图
                                    </Button>
                                ) : null}
                            </div>
                        </div>

                        {stageMode === "crop" ? (
                            <div className="image-tools-subbar">
                                <span style={{ color: "var(--muted-foreground)" }}>
                                    在原图上拖拽框出目标区域，可拖动框内平移或四角缩放
                                </span>
                                <div className="image-tools-toolbar-group">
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

                        {stageMode === "eraser" ? (
                            <div className="image-tools-subbar">
                                <div className="image-tools-toolbar-group">
                                    <span style={{ color: "var(--muted-foreground)" }}>画笔大小</span>
                                    <div className="image-tools-brush-pills">
                                        {eraserBrushPresets.map((preset) => (
                                            <button
                                                key={preset.size}
                                                type="button"
                                                onClick={() => setEraserSizePx(preset.size)}
                                                className={`image-tools-brush-btn ${eraserSizePx === preset.size ? "is-active" : ""}`}
                                            >
                                                {preset.label}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                                <div className="image-tools-toolbar-group">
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

                        <div className={canvasAreaClass}>
                            {stageMode === "crop" ? (
                                sourcePreviewUrl ? (
                                    <div
                                        ref={cropStageRef}
                                        onPointerDown={(event) => startCropDrag("draw", event)}
                                        onPointerMove={moveCropDrag}
                                        onPointerUp={endCropDrag}
                                        onDoubleClick={() => { if (hasValidDraftCrop) applyDraftCrop(); }}
                                        className="image-tools-media-box is-crop"
                                    >
                                        <img
                                            src={sourcePreviewUrl}
                                            alt="框选原图区域"
                                            draggable={false}
                                            className="image-tools-media-img"
                                        />
                                        {draftCrop && (draftCrop.width > 0.005 || draftCrop.height > 0.005) ? (
                                            <div
                                                onPointerDown={(event) => startCropDrag("move", event)}
                                                onPointerMove={moveCropDrag}
                                                onPointerUp={endCropDrag}
                                                className="image-tools-crop-box"
                                                style={{
                                                    left: `${draftCrop.x * 100}%`,
                                                    top: `${draftCrop.y * 100}%`,
                                                    width: `${draftCrop.width * 100}%`,
                                                    height: `${draftCrop.height * 100}%`,
                                                }}
                                            >
                                                {(["nw", "ne", "sw", "se"] as const).map((corner) => (
                                                    <span
                                                        key={corner}
                                                        onPointerDown={(event) => startCropDrag(corner, event)}
                                                        onPointerMove={moveCropDrag}
                                                        onPointerUp={endCropDrag}
                                                        className={`image-tools-crop-handle is-${corner}`}
                                                    />
                                                ))}
                                            </div>
                                        ) : null}
                                    </div>
                                ) : null
                            ) : decoding ? (
                                <div className="image-tools-floating-pill" style={{ position: "static", transform: "none" }}>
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
                                    className={`image-tools-media-box ${stageMode === "eraser" ? "is-eraser" : compareMode ? "is-compare" : ""}`}
                                >
                                    <img
                                        src={resultUrl}
                                        alt="抠图结果预览"
                                        draggable={false}
                                        className="image-tools-media-img"
                                    />

                                    {stageMode === "eraser" && liveStroke.length > 0 ? (
                                        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="image-tools-eraser-svg">
                                            {liveStroke.length === 1 ? (
                                                <circle
                                                    cx={liveStroke[0].x * 100}
                                                    cy={liveStroke[0].y * 100}
                                                    r={Math.max(1.2, (eraserSizePx / Math.max(1, stageRef.current?.clientWidth ?? 300)) * 50)}
                                                    fill="rgba(244, 63, 94, 0.45)"
                                                />
                                            ) : (
                                                <polyline
                                                    points={livePolyline}
                                                    fill="none"
                                                    stroke="rgba(244, 63, 94, 0.45)"
                                                    strokeWidth={(eraserSizePx / Math.max(1, stageRef.current?.clientWidth ?? 300)) * 100}
                                                    strokeLinecap="round"
                                                    strokeLinejoin="round"
                                                />
                                            )}
                                        </svg>
                                    ) : null}

                                    {stageMode === "eraser" && cursorPos ? (
                                        <span
                                            className="image-tools-eraser-cursor"
                                            style={{
                                                left: cursorPos.x,
                                                top: cursorPos.y,
                                                width: eraserSizePx,
                                                height: eraserSizePx,
                                            }}
                                        />
                                    ) : null}

                                    {stageMode === "preview" && compareMode && croppedSourceUrl ? (
                                        <>
                                            <img
                                                src={croppedSourceUrl}
                                                alt="原图对比"
                                                draggable={false}
                                                className="image-tools-compare-img"
                                                style={{ clipPath: `inset(0 ${100 - splitPercent}% 0 0)` }}
                                            />
                                            <div className="image-tools-split-line" style={{ left: `${splitPercent}%` }}>
                                                <div className="image-tools-split-knob">
                                                    <Columns2 className="size-3.5" />
                                                </div>
                                            </div>
                                        </>
                                    ) : null}
                                </div>
                            ) : null}

                            {!decoding && stageMode === "preview" && tool === "signature" && !cropRect && resultMeta && resultMeta.foregroundPixels > 0 ? (
                                <button type="button" onClick={enterCropMode} className="image-tools-floating-pill is-button">
                                    <Crop className="size-3.5" />
                                    <span>整页文档含印刷字？点此框选签名区域</span>
                                </button>
                            ) : null}

                            {!decoding && stageMode !== "crop" && resultMeta && resultMeta.foregroundPixels === 0 ? (
                                <div className="image-tools-floating-pill is-warn">
                                    未检测到前景内容，请调高灵敏度、重选区域或清除擦除
                                </div>
                            ) : null}
                        </div>

                        {resultMeta ? (
                            <div className="image-tools-footer-bar">
                                <div className="image-tools-footer-meta">
                                    <span className="truncate">{sourceName}</span>
                                    {cropRect ? <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[10px] font-normal">已框选局部</Badge> : null}
                                    {eraserStrokes.length > 0 ? <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[10px] font-normal">已擦除 {eraserStrokes.length} 笔</Badge> : null}
                                </div>
                                <span className="tabular-nums">
                                    输出：{resultMeta.width} × {resultMeta.height} px · 透明 PNG
                                </span>
                            </div>
                        ) : null}
                    </div>

                    {/* 右侧参数调节面板 */}
                    <div className="image-tools-inspector">
                        <div className="image-tools-inspector-body">
                            <div className="image-tools-inspector-head">
                                <span className="text-sm font-medium text-foreground">
                                    {tool === "stamp" ? "印章参数" : "签名参数"}
                                </span>
                                <Button type="button" variant="ghost" size="xs" onClick={resetCurrentOptions}>
                                    <RotateCcw className="size-3" />
                                    恢复默认
                                </Button>
                            </div>

                            {tool === "stamp" ? (
                                <>
                                    <div className="image-tools-slider-block">
                                        <Label className="text-xs text-muted-foreground">印章颜色</Label>
                                        <div className="image-tools-segment">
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
                                                    className={`image-tools-segment-btn ${stampOptions.color === value ? "is-active" : ""}`}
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

                                    <label className="image-tools-switch-row">
                                        <span>印泥纯色增强</span>
                                        <Switch
                                            size="sm"
                                            checked={stampOptions.enhanceColor}
                                            onCheckedChange={(enhanceColor) => setStampOptions((prev) => ({ ...prev, enhanceColor }))}
                                        />
                                    </label>

                                    {stampOptions.enhanceColor && stampOptions.color !== "auto" ? (
                                        <div className="image-tools-swatches">
                                            {stampSwatches.map((swatch) => {
                                                const selected = stampOptions.tintColor?.toLowerCase() === swatch.hex;
                                                return (
                                                    <button
                                                        key={swatch.hex}
                                                        type="button"
                                                        title={swatch.label}
                                                        onClick={() => setStampOptions((prev) => ({ ...prev, tintColor: swatch.hex }))}
                                                        className={`image-tools-swatch ${selected ? "is-active" : ""}`}
                                                    >
                                                        <span className="image-tools-swatch-dot" style={{ backgroundColor: swatch.hex }} />
                                                        <span>{swatch.label}</span>
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    ) : null}

                                    <label className="image-tools-switch-row">
                                        <span>自动裁切四周透明留白</span>
                                        <Switch
                                            size="sm"
                                            checked={stampOptions.autoTrim}
                                            onCheckedChange={(autoTrim) => setStampOptions((prev) => ({ ...prev, autoTrim }))}
                                        />
                                    </label>
                                </>
                            ) : (
                                <>
                                    <div className="image-tools-slider-block">
                                        <Label className="text-xs text-muted-foreground">墨迹输出颜色</Label>
                                        <div className="image-tools-segment">
                                            {([
                                                ["black", "纯黑签名"],
                                                ["blue", "深蓝笔迹"],
                                                ["original", "保留原色"],
                                            ] as const).map(([value, label]) => (
                                                <button
                                                    key={value}
                                                    type="button"
                                                    onClick={() => setSignatureOptions((prev) => ({ ...prev, inkMode: value as SignatureInkMode }))}
                                                    className={`image-tools-segment-btn ${signatureOptions.inkMode === value ? "is-active" : ""}`}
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

                                    <label className="image-tools-switch-row">
                                        <span>自动裁切四周透明留白</span>
                                        <Switch
                                            size="sm"
                                            checked={signatureOptions.autoTrim}
                                            onCheckedChange={(autoTrim) => setSignatureOptions((prev) => ({ ...prev, autoTrim }))}
                                        />
                                    </label>
                                </>
                            )}
                        </div>

                        <div className="image-tools-actions">
                            {mode === "canvas" && onApplyToCanvas ? (
                                <>
                                    <Button
                                        type="button"
                                        className="w-full"
                                        disabled={decoding || Boolean(exporting) || resultMeta?.foregroundPixels === 0}
                                        onClick={() => void handleApplyCanvas()}
                                    >
                                        {exporting === "canvas" ? <Loader2 className="size-4 animate-spin" /> : <PlusCircle className="size-4" />}
                                        {exporting === "canvas" ? "正在写入画布…" : "生成新节点到画布"}
                                    </Button>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        className="w-full"
                                        disabled={decoding || Boolean(exporting) || resultMeta?.foregroundPixels === 0}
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
                                        disabled={decoding || Boolean(exporting) || resultMeta?.foregroundPixels === 0}
                                        onClick={() => void handleDownload()}
                                    >
                                        {exporting === "download" ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                                        {exporting === "download" ? "正在导出…" : "下载透明 PNG"}
                                    </Button>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        className="w-full"
                                        disabled={decoding || Boolean(exporting) || resultMeta?.foregroundPixels === 0}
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
            )}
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
        <div className="image-tools-slider-block">
            <div className="image-tools-slider-head">
                <Label className="text-xs text-muted-foreground">{label}</Label>
                <span className="image-tools-slider-val">{value}</span>
            </div>
            <input
                type="range"
                min={0}
                max={100}
                value={value}
                onChange={(event) => onChange(Number(event.currentTarget.value))}
                className="image-tools-range"
            />
            <p className="image-tools-slider-hint">{hint}</p>
        </div>
    );
}
