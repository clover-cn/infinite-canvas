import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
    AlertCircle, Check, Columns2, Copy, Crop, Download, Eraser, Hand, ImageIcon, Loader2,
    PenTool, PlusCircle, RotateCcw, ShieldCheck, Stamp, Trash2, Undo2, Upload, X, ZoomIn, ZoomOut,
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
type StageView = { x: number; y: number; scale: number };

const PREVIEW_MAX_EDGE = 1280;
const MIN_CROP_SPAN = 0.02;
const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const DEFAULT_VIEW: StageView = { x: 0, y: 0, scale: 1 };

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
        emptyDesc: "支持点击上传、拖拽或 Ctrl+V 粘贴；合同或发票照片上传后可先放大并框选印章再精修",
        step2Desc: "自动去底，支持双指/滚轮放大后框选或擦除杂点",
    },
    {
        id: "signature" as const,
        name: "签名抠图",
        icon: PenTool,
        subtitle: "自适应消除拍照纸面阴影，整页合同可先放大再框选签名并用橡皮擦精修",
        emptyTitle: "上传图片开始签名抠图",
        emptyDesc: "支持点击上传、拖拽或 Ctrl+V 粘贴；整页合同照片可放大后精准框出签名",
        step2Desc: "双指或滚轮放大签名区域，框选并擦除周边杂字",
    },
] as const;

function clamp01(value: number) {
    return value < 0 ? 0 : value > 1 ? 1 : value;
}

function clamp(value: number, min: number, max: number) {
    return value < min ? min : value > max ? max : value;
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

    // 预览舞台缩放与平移视图状态（双指捏合、鼠标滚轮、抓手/空格拖拽共用）。
    const [view, setView] = useState<StageView>(DEFAULT_VIEW);
    const [panTool, setPanTool] = useState(false);
    const [spaceDown, setSpaceDown] = useState(false);
    const [isPanning, setIsPanning] = useState(false);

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
    const canvasAreaRef = useRef<HTMLDivElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const cropStageRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<StageView>(DEFAULT_VIEW);
    viewRef.current = view;

    const draggingSplit = useRef(false);
    const erasingRef = useRef(false);
    const liveStrokeRef = useRef<Array<{ x: number; y: number }>>([]);
    const cropBeforeDragRef = useRef<NormalizedRect | null>(null);
    const cropDragRef = useRef<{
        handle: CropHandle;
        startX: number;
        startY: number;
        origin: NormalizedRect;
    } | null>(null);

    // 多指触摸缩放与拖拽平移追踪状态。
    const touchPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
    const pinchRef = useRef<{
        midX: number;
        midY: number;
        distance: number;
        startView: StageView;
    } | null>(null);
    const panDragRef = useRef<{
        pointerId: number;
        startX: number;
        startY: number;
        originX: number;
        originY: number;
    } | null>(null);

    const currentTool = toolCatalog.find((item) => item.id === tool) ?? toolCatalog[0];
    const panActive = panTool || spaceDown || (stageMode === "preview" && !compareMode);

    const clampView = useCallback((next: StageView): StageView => {
        const scale = clamp(next.scale, MIN_ZOOM, MAX_ZOOM);
        if (scale <= 1.005) return DEFAULT_VIEW;
        const rect = canvasAreaRef.current?.getBoundingClientRect();
        const limitX = (rect?.width ?? 400) * scale * 0.6;
        const limitY = (rect?.height ?? 400) * scale * 0.6;
        return {
            scale,
            x: clamp(next.x, -limitX, limitX),
            y: clamp(next.y, -limitY, limitY),
        };
    }, []);

    const resetView = useCallback(() => {
        setView(DEFAULT_VIEW);
    }, []);

    /** 以指定屏幕坐标为锚点缩放视图，保持目标像素点不跳动。 */
    const zoomAtPoint = useCallback((factor: number, clientX?: number, clientY?: number) => {
        const rect = canvasAreaRef.current?.getBoundingClientRect();
        const cur = viewRef.current;
        const nextScale = clamp(cur.scale * factor, MIN_ZOOM, MAX_ZOOM);
        if (!rect || nextScale <= 1.005) {
            setView(DEFAULT_VIEW);
            return;
        }
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const px = (clientX ?? cx) - cx;
        const py = (clientY ?? cy) - cy;
        const ux = (px - cur.x) / cur.scale;
        const uy = (py - cur.y) / cur.scale;
        setView(clampView({
            scale: nextScale,
            x: px - ux * nextScale,
            y: py - uy * nextScale,
        }));
    }, [clampView]);

    // 同步画布快捷入口切换的初始图片。
    useEffect(() => {
        if (mode !== "canvas") return;
        setSourceBlob(initialBlob);
        setSourceName(initialName);
        setTool(initialTool);
    }, [mode, initialBlob, initialName, initialTool]);

    // 更换原图时重置框选、橡皮擦、缩放与预览状态。
    useEffect(() => {
        setCropRect(null);
        setDraftCrop(null);
        setEraserStrokes([]);
        setLiveStroke([]);
        setStageMode("preview");
        setCompareMode(false);
        setPanTool(false);
        setView(DEFAULT_VIEW);
        if (!sourceBlob) {
            setSourcePreviewUrl("");
            return;
        }
        const url = URL.createObjectURL(sourceBlob);
        setSourcePreviewUrl(url);
        return () => URL.revokeObjectURL(url);
    }, [sourceBlob]);

    // 桌面端按住空格键可临时切为抓手拖拽平移图片。
    useEffect(() => {
        if (!sourceBlob) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.code !== "Space" || event.repeat) return;
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
            if (stageMode === "crop" || stageMode === "eraser") {
                event.preventDefault();
                setSpaceDown(true);
            }
        };
        const onKeyUp = (event: KeyboardEvent) => {
            if (event.code === "Space") setSpaceDown(false);
        };
        const onBlur = () => setSpaceDown(false);
        window.addEventListener("keydown", onKeyDown);
        window.addEventListener("keyup", onKeyUp);
        window.addEventListener("blur", onBlur);
        return () => {
            window.removeEventListener("keydown", onKeyDown);
            window.removeEventListener("keyup", onKeyUp);
            window.removeEventListener("blur", onBlur);
        };
    }, [sourceBlob, stageMode]);

    // 预览区域监听非被动 wheel 事件，支持桌面端鼠标滚轮 / 触控板缩放并阻止页面误滚。
    useEffect(() => {
        const el = canvasAreaRef.current;
        if (!el || !sourceBlob) return;
        const onWheel = (event: WheelEvent) => {
            event.preventDefault();
            event.stopPropagation();
            const intensity = event.ctrlKey ? 0.012 : 0.0022;
            const factor = Math.exp(-event.deltaY * intensity);
            zoomAtPoint(factor, event.clientX, event.clientY);
        };
        el.addEventListener("wheel", onWheel, { passive: false });
        return () => el.removeEventListener("wheel", onWheel);
    }, [sourceBlob, zoomAtPoint]);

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

    // ---- 取消正在进行的单指编辑（供双指捏合无缝接管） ----
    const cancelSinglePointerEdit = () => {
        if (cropDragRef.current) {
            cropDragRef.current = null;
            setDraftCrop(cropBeforeDragRef.current);
        }
        if (erasingRef.current) {
            erasingRef.current = false;
            liveStrokeRef.current = [];
            setLiveStroke([]);
        }
        draggingSplit.current = false;
    };

    // ---- 舞台统一缩放/平移捕获层（支持触屏双指缩放平移 + 鼠标/抓手平移） ----
    const handleCanvasAreaPointerDownCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
        const target = event.target as HTMLElement | null;
        if (target?.closest(".image-tools-zoom-controls, .image-tools-floating-pill")) return;

        if (event.pointerType === "touch") {
            touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
            if (touchPointersRef.current.size === 2) {
                // 双指进入：立即取消第一根手指可能误触的框选/擦除并接管为双指缩放平移。
                cancelSinglePointerEdit();
                panDragRef.current = null;
                setIsPanning(false);
                const pts = [...touchPointersRef.current.values()];
                const midX = (pts[0].x + pts[1].x) / 2;
                const midY = (pts[0].y + pts[1].y) / 2;
                const distance = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
                pinchRef.current = { midX, midY, distance, startView: viewRef.current };
                event.stopPropagation();
                return;
            }
        }

        // 中键拖拽、抓手模式、空格键或普通预览模式下拖拽平移视图。
        const shouldPan = event.button === 1 || (event.button === 0 && panActive);
        if (shouldPan) {
            event.stopPropagation();
            if (event.button === 1) event.preventDefault();
            panDragRef.current = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                originX: viewRef.current.x,
                originY: viewRef.current.y,
            };
            setIsPanning(true);
            event.currentTarget.setPointerCapture(event.pointerId);
        }
    };

    const handleCanvasAreaPointerMoveCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
        // 更新橡皮擦光标（位于未缩放的外层，保证任意放大倍率下画笔圈清晰精准）。
        if (stageMode === "eraser" && !panActive && event.pointerType !== "touch") {
            const areaRect = canvasAreaRef.current?.getBoundingClientRect();
            if (areaRect) {
                setCursorPos({ x: event.clientX - areaRect.left, y: event.clientY - areaRect.top });
            }
        }

        if (event.pointerType === "touch" && touchPointersRef.current.has(event.pointerId)) {
            touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
            if (touchPointersRef.current.size >= 2 && pinchRef.current) {
                event.stopPropagation();
                const pts = [...touchPointersRef.current.values()];
                const midX = (pts[0].x + pts[1].x) / 2;
                const midY = (pts[0].y + pts[1].y) / 2;
                const distance = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
                const rect = canvasAreaRef.current?.getBoundingClientRect();
                if (rect) {
                    const cx = rect.left + rect.width / 2;
                    const cy = rect.top + rect.height / 2;
                    const { startView } = pinchRef.current;
                    const nextScale = clamp(startView.scale * (distance / pinchRef.current.distance), MIN_ZOOM, MAX_ZOOM);
                    const pStartX = pinchRef.current.midX - cx;
                    const pStartY = pinchRef.current.midY - cy;
                    const pCurrX = midX - cx;
                    const pCurrY = midY - cy;
                    const ux = (pStartX - startView.x) / startView.scale;
                    const uy = (pStartY - startView.y) / startView.scale;
                    setView(clampView({
                        scale: nextScale,
                        x: pCurrX - ux * nextScale,
                        y: pCurrY - uy * nextScale,
                    }));
                }
                return;
            }
        }

        const pan = panDragRef.current;
        if (pan && pan.pointerId === event.pointerId) {
            event.stopPropagation();
            setView(clampView({
                scale: viewRef.current.scale,
                x: pan.originX + (event.clientX - pan.startX),
                y: pan.originY + (event.clientY - pan.startY),
            }));
        }
    };

    const handleCanvasAreaPointerEndCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.pointerType === "touch") {
            touchPointersRef.current.delete(event.pointerId);
            if (touchPointersRef.current.size < 2) {
                pinchRef.current = null;
            }
        }
        if (panDragRef.current?.pointerId === event.pointerId) {
            panDragRef.current = null;
            setIsPanning(false);
        }
    };

    // ---- 框选区域交互 ----
    const enterCropMode = () => {
        setCompareMode(false);
        setPanTool(false);
        setDraftCrop(cropRect);
        setStageMode("crop");
    };

    const applyDraftCrop = () => {
        if (draftCrop && draftCrop.width >= MIN_CROP_SPAN && draftCrop.height >= MIN_CROP_SPAN) {
            setCropRect(draftCrop);
            setEraserStrokes([]);
            resetView();
        }
        setPanTool(false);
        setStageMode("preview");
    };

    // 取消框选并恢复全图抠图预览（若此前已生效框选则同步清空基于局部坐标的擦除笔迹）。
    const resetCrop = () => {
        const hadAppliedCrop = cropRect !== null;
        setCropRect(null);
        setDraftCrop(null);
        if (hadAppliedCrop) {
            setEraserStrokes([]);
        }
        setPanTool(false);
        resetView();
        setStageMode("preview");
    };

    const startCropDrag = (handle: CropHandle, event: ReactPointerEvent<HTMLElement>) => {
        if (pinchRef.current || touchPointersRef.current.size >= 2 || panActive || event.button !== 0) return;
        event.stopPropagation();
        const rect = cropStageRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return;
        const x = clamp01((event.clientX - rect.left) / rect.width);
        const y = clamp01((event.clientY - rect.top) / rect.height);
        cropBeforeDragRef.current = draftCrop;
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
        if (pinchRef.current || touchPointersRef.current.size >= 2 || panActive || event.button !== 0) return;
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

    const canvasAreaClass = [
        "image-tools-canvas-area",
        stageMode === "crop"
            ? "is-crop"
            : backdrop === "checker"
                ? "image-tools-checker"
                : backdrop === "light"
                    ? "is-light"
                    : "is-dark",
        isPanning ? "is-panning" : panActive ? "is-pannable" : "",
    ].filter(Boolean).join(" ");

    const livePolyline = useMemo(
        () => liveStroke.map((pt) => `${(pt.x * 100).toFixed(2)},${(pt.y * 100).toFixed(2)}`).join(" "),
        [liveStroke],
    );

    const hasValidDraftCrop = Boolean(draftCrop && draftCrop.width >= MIN_CROP_SPAN && draftCrop.height >= MIN_CROP_SPAN);
    const liveStrokeWidth = (eraserSizePx / Math.max(1, (stageRef.current?.getBoundingClientRect().width ?? 300))) * 100;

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

            {/* 未选图：居中聚焦上传引导 */}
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
                                <p className="image-tools-step-title">放大框选与精修</p>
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
                /* 已选图：宽屏左右双栏（可缩放平移预览舞台 + 参数面板） */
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
                                {stageMode !== "crop" && cropRect ? (
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="xs"
                                        onClick={resetCrop}
                                    >
                                        <X className="size-3.5" />
                                        取消框选
                                    </Button>
                                ) : null}
                                <Button
                                    type="button"
                                    variant={stageMode === "eraser" ? "default" : eraserStrokes.length > 0 ? "secondary" : "outline"}
                                    size="xs"
                                    onClick={() => {
                                        setCompareMode(false);
                                        setPanTool(false);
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
                                        setPanTool(false);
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
                                    双指或滚轮可放大移动；按住空格或点右上角「抓手」拖动画布，直接拖拽拉框
                                </span>
                                <div className="image-tools-toolbar-group">
                                    <Button type="button" variant="ghost" size="xs" onClick={resetCrop}>
                                        <X className="size-3.5" />
                                        取消框选
                                    </Button>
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

                        {/* 可缩放平移的图片交互区 */}
                        <div
                            ref={canvasAreaRef}
                            className={canvasAreaClass}
                            onPointerDownCapture={handleCanvasAreaPointerDownCapture}
                            onPointerMoveCapture={handleCanvasAreaPointerMoveCapture}
                            onPointerUpCapture={handleCanvasAreaPointerEndCapture}
                            onPointerCancelCapture={handleCanvasAreaPointerEndCapture}
                            onPointerLeave={() => setCursorPos(null)}
                        >
                            {/* 悬浮缩放与抓手控制条 */}
                            <div className="image-tools-zoom-controls" aria-label="预览缩放与移动">
                                {(stageMode === "crop" || stageMode === "eraser") ? (
                                    <button
                                        type="button"
                                        title={panTool ? "切回编辑模式" : "抓手移动画布（也可双指拖动或按住空格）"}
                                        aria-label={panTool ? "切回编辑模式" : "抓手移动画布"}
                                        aria-pressed={panTool}
                                        onClick={() => setPanTool((prev) => !prev)}
                                        className={`image-tools-zoom-btn ${panTool ? "is-active" : ""}`}
                                    >
                                        <Hand className="size-3.5" />
                                        <span>移动</span>
                                    </button>
                                ) : null}
                                <button
                                    type="button"
                                    title="缩小"
                                    aria-label="缩小"
                                    disabled={view.scale <= MIN_ZOOM + 0.01}
                                    onClick={() => zoomAtPoint(0.75)}
                                    className="image-tools-zoom-btn"
                                >
                                    <ZoomOut className="size-3.5" />
                                </button>
                                <button
                                    type="button"
                                    title="点击重置为 100%"
                                    aria-label="重置缩放"
                                    onClick={resetView}
                                    className="image-tools-zoom-btn"
                                >
                                    {Math.round(view.scale * 100)}%
                                </button>
                                <button
                                    type="button"
                                    title="放大"
                                    aria-label="放大"
                                    disabled={view.scale >= MAX_ZOOM - 0.01}
                                    onClick={() => zoomAtPoint(1.35)}
                                    className="image-tools-zoom-btn"
                                >
                                    <ZoomIn className="size-3.5" />
                                </button>
                            </div>

                            <div
                                className="image-tools-viewport-transform"
                                style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})` }}
                            >
                                {stageMode === "crop" ? (
                                    sourcePreviewUrl ? (
                                        <div
                                            ref={cropStageRef}
                                            onPointerDown={(event) => startCropDrag("draw", event)}
                                            onPointerMove={moveCropDrag}
                                            onPointerUp={endCropDrag}
                                            onDoubleClick={() => { if (hasValidDraftCrop && !panActive) applyDraftCrop(); }}
                                            className={`image-tools-media-box ${panActive ? "" : "is-crop"}`}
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
                                                        borderWidth: `${Math.max(1, 2 / view.scale)}px`,
                                                    }}
                                                >
                                                    {(["nw", "ne", "sw", "se"] as const).map((corner) => (
                                                        <span
                                                            key={corner}
                                                            onPointerDown={(event) => startCropDrag(corner, event)}
                                                            onPointerMove={moveCropDrag}
                                                            onPointerUp={endCropDrag}
                                                            className={`image-tools-crop-handle is-${corner}`}
                                                            style={{ transform: `scale(${1 / view.scale})` }}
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
                                        className={`image-tools-media-box ${!panActive && stageMode === "eraser" ? "is-eraser" : !panActive && compareMode ? "is-compare" : ""}`}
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
                                                        r={Math.max(0.8, liveStrokeWidth / 2)}
                                                        fill="rgba(244, 63, 94, 0.45)"
                                                    />
                                                ) : (
                                                    <polyline
                                                        points={livePolyline}
                                                        fill="none"
                                                        stroke="rgba(244, 63, 94, 0.45)"
                                                        strokeWidth={liveStrokeWidth}
                                                        strokeLinecap="round"
                                                        strokeLinejoin="round"
                                                    />
                                                )}
                                            </svg>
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
                                                <div className="image-tools-split-line" style={{ left: `${splitPercent}%`, width: `${Math.max(1, 2 / view.scale)}px` }}>
                                                    <div className="image-tools-split-knob" style={{ transform: `translate(-50%, -50%) scale(${1 / view.scale})` }}>
                                                        <Columns2 className="size-3.5" />
                                                    </div>
                                                </div>
                                            </>
                                        ) : null}
                                    </div>
                                ) : null}
                            </div>

                            {/* 橡皮擦鼠标圆环光标（外层渲染，缩放时依然保持真实屏幕像素尺寸） */}
                            {stageMode === "eraser" && !panActive && cursorPos ? (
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
