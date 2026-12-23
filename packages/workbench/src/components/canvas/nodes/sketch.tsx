import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Slider } from "radix-ui";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import { Eraser, Image as ImageIcon, LoaderCircle, Maximize2, Pen, PenTool, Redo2, RotateCcw, Undo2, WandSparkles } from "lucide-react";

import type { CanvasNodeContentProps, CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { canvasApply, nodeOpenPanel } from "@infinite-canvas/plugin-sdk/builtin";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { CanvasNodeType, type SketchBackground, type SketchStroke } from "@infinite-canvas/shared/canvas/schema/canvas";
import { NODE_DEFAULT_SIZE } from "@infinite-canvas/shared/canvas/schema/node-specs";
import { getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { createCanvasNode } from "@workbench/lib/canvas/canvas-node-factory";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import { readImageBlob, saveImageBlob } from "@workbench/services/image-storage";
import { useCanvasUiStore } from "@workbench/stores/canvas/use-canvas-ui-store";
import { CanvasDialog } from "../canvas-dialog";
import {
    exportSketchPngBlob,
    readSketchPoint,
    renderSketchCanvas,
    SKETCH_BACKGROUNDS,
    SKETCH_COLORS,
    SKETCH_HEIGHT,
    SKETCH_PRESET_SIZES,
    SKETCH_WIDTH,
} from "./sketch-engine";

const INLINE_LIGHT_COLORS = ["#18181b", "#ef4444", "#2563eb", "#10b981", "#f59e0b"] as const;
const INLINE_DARK_COLORS = ["#ffffff", "#ef4444", "#38bdf8", "#34d399", "#fbbf24"] as const;
const DEFAULT_SKETCH_IMAGE_PROMPT = "参考草图的构图、主体轮廓与画面布局，生成高清精细的成品画面";

/** 由草图节点一键创建右侧已连线的图片节点并打开生成面板。 */
export async function createImageNodeFromSketch(ctx: CanvasNodeContext) {
    const node = ctx.getNode(ctx.node.id);
    if (!node) return;
    const hasSketch = Boolean(node.metadata?.storageKey || node.metadata?.sketchStrokes?.length);
    if (!hasSketch) {
        toast.info("请先在涂鸦草图上画几笔再生成图片", workbenchMessageOptions.info);
        return;
    }
    const imageSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
    const centerY = node.position.y + node.height / 2;
    const imageNode = {
        ...createCanvasNode(
            CanvasNodeType.Image,
            { x: node.position.x + node.width + 96 + imageSpec.width / 2, y: centerY },
            { prompt: DEFAULT_SKETCH_IMAGE_PROMPT, composerContent: DEFAULT_SKETCH_IMAGE_PROMPT },
        ),
        title: `${node.title || "涂鸦草图"} · 生图`,
    };
    await ctx.commands.execute(canvasApply, {
        ops: [
            { type: "add_node", node: imageNode },
            { type: "connect_nodes", connection: { id: nanoid(), fromNodeId: node.id, toNodeId: imageNode.id } },
        ],
        selection: { nodeIds: [imageNode.id], connectionId: null },
    }, { scope: ctx.scope });
    if (ctx.scope.signal.aborted) return;
    await ctx.commands.execute(nodeOpenPanel, { nodeId: imageNode.id }, { scope: ctx.scope });
}

export function SketchContent({ ctx }: CanvasNodeContentProps) {
    const { node, theme, scale, selected } = ctx;
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const inkCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const strokesRef = useRef<SketchStroke[]>(node.metadata?.sketchStrokes ?? []);
    const redoRef = useRef<SketchStroke[]>([]);
    const activeStrokeRef = useRef<{ pointerId: number; stroke: SketchStroke } | null>(null);
    const saveSeqRef = useRef(0);

    const background: SketchBackground = node.metadata?.sketchBackground ?? "white";
    const stylusOnly = Boolean(node.metadata?.sketchStylusOnly);
    const interactive = node.metadata?.interactive !== false;
    const [tool, setTool] = useState<"pen" | "eraser">("pen");
    const [color, setColor] = useState<string>(background === "dark" ? "#ffffff" : "#18181b");
    const [sizeIndex, setSizeIndex] = useState<number>(1);
    const [strokeCount, setStrokeCount] = useState(strokesRef.current.length);
    const [redoCount, setRedoCount] = useState(0);
    const [isDrawing, setIsDrawing] = useState(false);

    const editorNodeId = useCanvasUiStore((state) => state.sketchEditorNodeId);
    const openSketchEditor = useCanvasUiStore((state) => state.openSketchEditor);
    const closeSketchEditor = useCanvasUiStore((state) => state.closeSketchEditor);
    const editorOpen = editorNodeId === node.id;

    useEffect(() => () => {
        if (useCanvasUiStore.getState().sketchEditorNodeId === node.id) closeSketchEditor();
    }, [closeSketchEditor, node.id]);

    const getInkCanvas = () => {
        if (!inkCanvasRef.current) inkCanvasRef.current = document.createElement("canvas");
        return inkCanvasRef.current;
    };

    const repaint = useCallback((list: readonly SketchStroke[], bg: SketchBackground) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        renderSketchCanvas(canvas, list, bg, undefined, getInkCanvas());
    }, []);

    // 同步外部文档变化（如大画板保存、画布撤销/重做、多端同步）。
    useEffect(() => {
        if (activeStrokeRef.current) return;
        const incoming = node.metadata?.sketchStrokes ?? [];
        strokesRef.current = incoming;
        setStrokeCount(incoming.length);
        repaint(incoming, background);
    }, [node.metadata?.sketchStrokes, background, repaint]);

    // 切到深色底纸且当前是黑笔时自动反白，切回亮底纸同理。
    useEffect(() => {
        if (background === "dark" && color === "#18181b") setColor("#ffffff");
        else if (background !== "dark" && color === "#ffffff") setColor("#18181b");
    }, [background, color]);

    const persistSketch = useCallback(async (
        nextStrokes: SketchStroke[],
        nextBackground: SketchBackground = background,
        extraOptions?: { traceImage?: HTMLImageElement | null; traceOpacity?: number; stylusOnly?: boolean },
    ) => {
        const seq = ++saveSeqRef.current;
        const hasContent = nextStrokes.length > 0 || Boolean(extraOptions?.traceImage && extraOptions.traceOpacity);
        if (!hasContent) {
            await ctx.updateMetadata({
                sketchStrokes: [],
                sketchBackground: nextBackground,
                ...(extraOptions?.stylusOnly !== undefined ? { sketchStylusOnly: extraOptions.stylusOnly } : {}),
                storageKey: undefined,
                content: "",
                bytes: 0,
                status: "idle",
            });
            return;
        }
        const blob = await exportSketchPngBlob(nextStrokes, nextBackground, {
            traceImage: extraOptions?.traceImage,
            traceOpacity: extraOptions?.traceOpacity,
        });
        if (ctx.scope.signal.aborted || seq !== saveSeqRef.current) return;
        const storageKey = await saveImageBlob(blob);
        if (ctx.scope.signal.aborted || seq !== saveSeqRef.current) return;
        await ctx.updateMetadata({
            sketchStrokes: nextStrokes,
            sketchBackground: nextBackground,
            ...(extraOptions?.stylusOnly !== undefined ? { sketchStylusOnly: extraOptions.stylusOnly } : {}),
            storageKey,
            content: "",
            mediaKind: "image",
            naturalWidth: SKETCH_WIDTH,
            naturalHeight: SKETCH_HEIGHT,
            bytes: blob.size,
            mimeType: "image/png",
            status: "success",
        });
    }, [background, ctx]);

    const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        if (!interactive || event.button !== 0 || event.ctrlKey || event.metaKey) return;
        // 开启「仅手写笔」防误触时忽略手指触摸，保留手指拖动/缩放画布的能力。
        if (stylusOnly && event.pointerType === "touch") return;
        if (!event.isPrimary) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        const point = readSketchPoint(event.currentTarget, event.clientX, event.clientY, event.pressure, event.pointerType);
        const stroke: SketchStroke = {
            id: nanoid(8),
            tool,
            color,
            size: SKETCH_PRESET_SIZES[sizeIndex],
            points: [point],
        };
        activeStrokeRef.current = { pointerId: event.pointerId, stroke };
        setIsDrawing(true);
        repaint([...strokesRef.current, stroke], background);
    };

    const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        const active = activeStrokeRef.current;
        if (!active || active.pointerId !== event.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        const coalesced = typeof event.nativeEvent.getCoalescedEvents === "function" ? event.nativeEvent.getCoalescedEvents() : [];
        const events = coalesced.length ? coalesced : [event.nativeEvent];
        for (const item of events) {
            const point = readSketchPoint(event.currentTarget, item.clientX, item.clientY, item.pressure, item.pointerType);
            const last = active.stroke.points.at(-1);
            if (!last || Math.hypot(point[0] - last[0], point[1] - last[1]) >= 1.2) {
                active.stroke.points.push(point);
            }
        }
        repaint([...strokesRef.current, active.stroke], background);
    };

    const finishStroke = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        const active = activeStrokeRef.current;
        if (!active || active.pointerId !== event.pointerId) return;
        activeStrokeRef.current = null;
        setIsDrawing(false);
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
        const nextStrokes = [...strokesRef.current, active.stroke];
        strokesRef.current = nextStrokes;
        redoRef.current = [];
        setStrokeCount(nextStrokes.length);
        setRedoCount(0);
        repaint(nextStrokes, background);
        void persistSketch(nextStrokes).catch((error) => {
            if (!ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
        });
    };

    const handleInlineUndo = () => {
        if (!strokesRef.current.length) return;
        const popped = strokesRef.current.at(-1)!;
        const nextStrokes = strokesRef.current.slice(0, -1);
        strokesRef.current = nextStrokes;
        redoRef.current = [...redoRef.current, popped];
        setStrokeCount(nextStrokes.length);
        setRedoCount(redoRef.current.length);
        repaint(nextStrokes, background);
        void persistSketch(nextStrokes).catch((error) => {
            if (!ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
        });
    };

    const handleInlineRedo = () => {
        if (!redoRef.current.length) return;
        const restored = redoRef.current.at(-1)!;
        redoRef.current = redoRef.current.slice(0, -1);
        const nextStrokes = [...strokesRef.current, restored];
        strokesRef.current = nextStrokes;
        setStrokeCount(nextStrokes.length);
        setRedoCount(redoRef.current.length);
        repaint(nextStrokes, background);
        void persistSketch(nextStrokes).catch((error) => {
            if (!ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
        });
    };

    const handleInlineClear = () => {
        if (!strokesRef.current.length) return;
        strokesRef.current = [];
        redoRef.current = [];
        setStrokeCount(0);
        setRedoCount(0);
        repaint([], background);
        void persistSketch([]).catch((error) => {
            if (!ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
        });
    };

    const toggleStylusOnly = () => {
        void ctx.updateMetadata({ sketchStylusOnly: !stylusOnly }).catch((error) => {
            if (!ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
        });
    };

    const palette = background === "dark" ? INLINE_DARK_COLORS : INLINE_LIGHT_COLORS;
    const showInlineControls = interactive && selected && scale >= 0.35;
    const checkerboard = background === "transparent"
        ? {
            backgroundImage: "linear-gradient(45deg, rgba(128,128,128,0.14) 25%, transparent 25%), linear-gradient(-45deg, rgba(128,128,128,0.14) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.14) 75%), linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.14) 75%)",
            backgroundSize: "16px 16px",
            backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
        }
        : undefined;

    return (
        <div className="relative flex h-full w-full items-center justify-center overflow-hidden rounded-[inherit]" style={checkerboard}>
            <canvas
                ref={canvasRef}
                width={SKETCH_WIDTH}
                height={SKETCH_HEIGHT}
                className={`block h-full w-full select-none ${interactive ? "cursor-crosshair" : "pointer-events-none"} ${stylusOnly ? "touch-pan-x touch-pan-y" : "touch-none"}`}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={finishStroke}
                onPointerCancel={finishStroke}
            />

            {!strokeCount && !isDrawing ? (
                <div
                    className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center"
                    style={{ color: background === "dark" ? "rgba(255,255,255,0.42)" : "rgba(24,24,27,0.38)" }}
                >
                    <PenTool className="size-6 opacity-70" />
                    <span className="text-xs font-medium">
                        {interactive ? "手写笔或鼠标直接涂鸦，连线即可生图" : "切回绘制模式或打开大画板继续涂鸦"}
                    </span>
                </div>
            ) : null}

            {showInlineControls ? (
                <div
                    data-canvas-no-zoom
                    className="absolute bottom-2.5 left-1/2 z-40 flex max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-full border px-2 py-1 shadow-md backdrop-blur-md"
                    style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                >
                    <button
                        type="button"
                        title="画笔"
                        aria-label="画笔"
                        aria-pressed={tool === "pen"}
                        className="grid size-7 shrink-0 place-items-center rounded-full transition hover:bg-black/5 dark:hover:bg-white/10"
                        style={tool === "pen" ? { background: theme.toolbar.activeBg, color: theme.toolbar.activeText } : undefined}
                        onClick={() => setTool("pen")}
                    >
                        <Pen className="size-3.5" />
                    </button>
                    <button
                        type="button"
                        title="橡皮"
                        aria-label="橡皮"
                        aria-pressed={tool === "eraser"}
                        className="grid size-7 shrink-0 place-items-center rounded-full transition hover:bg-black/5 dark:hover:bg-white/10"
                        style={tool === "eraser" ? { background: theme.toolbar.activeBg, color: theme.toolbar.activeText } : undefined}
                        onClick={() => setTool("eraser")}
                    >
                        <Eraser className="size-3.5" />
                    </button>
                    <span className="mx-0.5 h-4 w-px shrink-0 opacity-30" style={{ background: theme.node.muted }} />
                    <div className="flex shrink-0 items-center gap-1">
                        {palette.map((swatch) => (
                            <button
                                key={swatch}
                                type="button"
                                aria-label={`笔迹颜色 ${swatch}`}
                                className="grid size-5 shrink-0 place-items-center rounded-full transition hover:scale-110"
                                style={{
                                    boxShadow: tool === "pen" && color === swatch ? `0 0 0 1.5px ${theme.node.activeStroke}` : undefined,
                                }}
                                onClick={() => {
                                    setTool("pen");
                                    setColor(swatch);
                                }}
                            >
                                <span
                                    className="size-3.5 rounded-full border border-black/15 dark:border-white/20"
                                    style={{ background: swatch }}
                                />
                            </button>
                        ))}
                    </div>
                    <span className="mx-0.5 h-4 w-px shrink-0 opacity-30" style={{ background: theme.node.muted }} />
                    <button
                        type="button"
                        title={`笔触粗细：${sizeIndex === 0 ? "细" : sizeIndex === 1 ? "中" : "粗"}（点击切换）`}
                        aria-label="切换笔触粗细"
                        className="grid size-7 shrink-0 place-items-center rounded-full transition hover:bg-black/5 dark:hover:bg-white/10"
                        onClick={() => setSizeIndex((index) => (index + 1) % SKETCH_PRESET_SIZES.length)}
                    >
                        <span
                            className="rounded-full"
                            style={{
                                width: sizeIndex === 0 ? 5 : sizeIndex === 1 ? 8 : 12,
                                height: sizeIndex === 0 ? 5 : sizeIndex === 1 ? 8 : 12,
                                background: theme.node.text,
                            }}
                        />
                    </button>
                    <button
                        type="button"
                        title={stylusOnly ? "仅手写笔绘制已开启（防手掌误触）" : "开启仅手写笔绘制（防手掌误触）"}
                        aria-label="仅手写笔防误触"
                        aria-pressed={stylusOnly}
                        className="grid size-7 shrink-0 place-items-center rounded-full transition hover:bg-black/5 dark:hover:bg-white/10"
                        style={stylusOnly ? { background: theme.toolbar.activeBg, color: theme.toolbar.activeText } : undefined}
                        onClick={toggleStylusOnly}
                    >
                        <PenTool className="size-3.5" />
                    </button>
                    <button
                        type="button"
                        title="撤销上一笔"
                        aria-label="撤销上一笔"
                        disabled={!strokeCount}
                        className="grid size-7 shrink-0 place-items-center rounded-full transition hover:bg-black/5 disabled:opacity-35 dark:hover:bg-white/10"
                        onClick={handleInlineUndo}
                    >
                        <Undo2 className="size-3.5" />
                    </button>
                    <button
                        type="button"
                        title="重做"
                        aria-label="重做"
                        disabled={!redoCount}
                        className="grid size-7 shrink-0 place-items-center rounded-full transition hover:bg-black/5 disabled:opacity-35 dark:hover:bg-white/10"
                        onClick={handleInlineRedo}
                    >
                        <Redo2 className="size-3.5" />
                    </button>
                    <button
                        type="button"
                        title="清空画板"
                        aria-label="清空画板"
                        disabled={!strokeCount}
                        className="grid size-7 shrink-0 place-items-center rounded-full transition hover:bg-black/5 disabled:opacity-35 dark:hover:bg-white/10"
                        onClick={handleInlineClear}
                    >
                        <RotateCcw className="size-3.5" />
                    </button>
                    <button
                        type="button"
                        title="展开大画板"
                        aria-label="展开大画板"
                        className="grid size-7 shrink-0 place-items-center rounded-full transition hover:bg-black/5 dark:hover:bg-white/10"
                        onClick={() => openSketchEditor(node.id)}
                    >
                        <Maximize2 className="size-3.5" />
                    </button>
                </div>
            ) : null}

            <SketchEditorDialog
                open={editorOpen}
                ctx={ctx}
                initialStrokes={strokesRef.current}
                initialBackground={background}
                initialStylusOnly={stylusOnly}
                onClose={closeSketchEditor}
                onSave={async (nextStrokes, nextBackground, options) => {
                    strokesRef.current = nextStrokes;
                    redoRef.current = [];
                    setStrokeCount(nextStrokes.length);
                    setRedoCount(0);
                    repaint(nextStrokes, nextBackground);
                    await persistSketch(nextStrokes, nextBackground, options);
                }}
            />
        </div>
    );
}

function SketchEditorDialog({
    open,
    ctx,
    initialStrokes,
    initialBackground,
    initialStylusOnly,
    onClose,
    onSave,
}: {
    open: boolean;
    ctx: CanvasNodeContext;
    initialStrokes: SketchStroke[];
    initialBackground: SketchBackground;
    initialStylusOnly: boolean;
    onClose: () => void;
    onSave: (
        strokes: SketchStroke[],
        background: SketchBackground,
        options: { traceImage?: HTMLImageElement | null; traceOpacity?: number; stylusOnly: boolean },
    ) => Promise<void>;
}) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const inkCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const strokesRef = useRef<SketchStroke[]>([]);
    const redoRef = useRef<SketchStroke[]>([]);
    const activeStrokeRef = useRef<{ pointerId: number; stroke: SketchStroke } | null>(null);

    const [tool, setTool] = useState<"pen" | "eraser">("pen");
    const [color, setColor] = useState<string>("#18181b");
    const [brushSize, setBrushSize] = useState<number>(10);
    const [background, setBackground] = useState<SketchBackground>(initialBackground);
    const [stylusOnly, setStylusOnly] = useState<boolean>(initialStylusOnly);
    const [historySize, setHistorySize] = useState(0);
    const [redoSize, setRedoSize] = useState(0);
    const [saving, setSaving] = useState<"save" | "generate" | null>(null);

    // 读取上游第一张图片作为可选描红底图。
    const upstreamImage = useMemo(() => {
        if (!open) return null;
        for (const source of ctx.getUpstream()) {
            const resource = readNodeResource(source, "render", ctx.scope);
            if (resource?.kind === "image" && (resource.storageKey || resource.url)) {
                return { storageKey: resource.storageKey, url: resource.url };
            }
        }
        return null;
    }, [ctx, open]);

    const [traceImage, setTraceImage] = useState<HTMLImageElement | null>(null);
    const [traceEnabled, setTraceEnabled] = useState(false);
    const [traceOpacity, setTraceOpacity] = useState(0.35);
    const [includeTraceOnExport, setIncludeTraceOnExport] = useState(false);

    const repaint = useCallback((
        list: readonly SketchStroke[],
        bg: SketchBackground,
        img: HTMLImageElement | null,
        showTrace: boolean,
        opacity: number,
    ) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        if (!inkCanvasRef.current) inkCanvasRef.current = document.createElement("canvas");
        renderSketchCanvas(
            canvas,
            list,
            bg,
            showTrace && img ? { traceImage: img, traceOpacity: opacity } : undefined,
            inkCanvasRef.current,
        );
    }, []);

    useEffect(() => {
        if (!open) return;
        const cloned = structuredClone(initialStrokes);
        strokesRef.current = cloned;
        redoRef.current = [];
        activeStrokeRef.current = null;
        setBackground(initialBackground);
        setStylusOnly(initialStylusOnly);
        setTool("pen");
        setColor(initialBackground === "dark" ? "#ffffff" : "#18181b");
        setHistorySize(cloned.length);
        setRedoSize(0);
        setSaving(null);
        setTraceEnabled(Boolean(upstreamImage));
        setIncludeTraceOnExport(false);
        requestAnimationFrame(() => repaint(cloned, initialBackground, null, false, traceOpacity));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    useEffect(() => {
        if (!open || !upstreamImage) {
            setTraceImage(null);
            return;
        }
        let cancelled = false;
        let objectUrl = "";
        void readImageBlob(upstreamImage.storageKey, upstreamImage.url, { signal: ctx.scope.signal })
            .then((blob) => {
                if (cancelled) return;
                objectUrl = URL.createObjectURL(blob);
                const img = new Image();
                img.onload = () => {
                    if (!cancelled) setTraceImage(img);
                };
                img.src = objectUrl;
            })
            .catch(() => {
                if (!cancelled) setTraceImage(null);
            });
        return () => {
            cancelled = true;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [ctx.scope.signal, open, upstreamImage]);

    useEffect(() => {
        if (!open) return;
        repaint(strokesRef.current, background, traceImage, traceEnabled, traceOpacity);
    }, [open, background, traceImage, traceEnabled, traceOpacity, repaint]);

    const undo = useCallback(() => {
        if (activeStrokeRef.current || !strokesRef.current.length) return;
        const popped = strokesRef.current.at(-1)!;
        strokesRef.current = strokesRef.current.slice(0, -1);
        redoRef.current = [...redoRef.current, popped];
        setHistorySize(strokesRef.current.length);
        setRedoSize(redoRef.current.length);
        repaint(strokesRef.current, background, traceImage, traceEnabled, traceOpacity);
    }, [background, repaint, traceEnabled, traceImage, traceOpacity]);

    const redo = useCallback(() => {
        if (activeStrokeRef.current || !redoRef.current.length) return;
        const restored = redoRef.current.at(-1)!;
        redoRef.current = redoRef.current.slice(0, -1);
        strokesRef.current = [...strokesRef.current, restored];
        setHistorySize(strokesRef.current.length);
        setRedoSize(redoRef.current.length);
        repaint(strokesRef.current, background, traceImage, traceEnabled, traceOpacity);
    }, [background, repaint, traceEnabled, traceImage, traceOpacity]);

    useEffect(() => {
        if (!open) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("input,textarea,[contenteditable='true']")) return;
            const key = event.key.toLowerCase();
            const modifier = (event.metaKey || event.ctrlKey) && !event.altKey;
            const isUndo = modifier && !event.shiftKey && key === "z";
            const isRedo = modifier && ((event.shiftKey && key === "z") || (!event.shiftKey && key === "y"));
            if (!isUndo && !isRedo) return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            if (isRedo) redo();
            else undo();
        };
        window.addEventListener("keydown", handleKeyDown, true);
        return () => window.removeEventListener("keydown", handleKeyDown, true);
    }, [open, redo, undo]);

    const startDraw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        if (event.button !== 0 || !event.isPrimary) return;
        if (stylusOnly && event.pointerType === "touch") return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        const point = readSketchPoint(event.currentTarget, event.clientX, event.clientY, event.pressure, event.pointerType);
        const stroke: SketchStroke = { id: nanoid(8), tool, color, size: brushSize, points: [point] };
        activeStrokeRef.current = { pointerId: event.pointerId, stroke };
        repaint([...strokesRef.current, stroke], background, traceImage, traceEnabled, traceOpacity);
    };

    const moveDraw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        const active = activeStrokeRef.current;
        if (!active || active.pointerId !== event.pointerId) return;
        event.preventDefault();
        const coalesced = typeof event.nativeEvent.getCoalescedEvents === "function" ? event.nativeEvent.getCoalescedEvents() : [];
        const events = coalesced.length ? coalesced : [event.nativeEvent];
        for (const item of events) {
            const point = readSketchPoint(event.currentTarget, item.clientX, item.clientY, item.pressure, item.pointerType);
            const last = active.stroke.points.at(-1);
            if (!last || Math.hypot(point[0] - last[0], point[1] - last[1]) >= 1) {
                active.stroke.points.push(point);
            }
        }
        repaint([...strokesRef.current, active.stroke], background, traceImage, traceEnabled, traceOpacity);
    };

    const stopDraw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        const active = activeStrokeRef.current;
        if (!active || active.pointerId !== event.pointerId) return;
        activeStrokeRef.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
        strokesRef.current = [...strokesRef.current, active.stroke];
        redoRef.current = [];
        setHistorySize(strokesRef.current.length);
        setRedoSize(0);
        repaint(strokesRef.current, background, traceImage, traceEnabled, traceOpacity);
    };

    const clearAll = () => {
        strokesRef.current = [];
        redoRef.current = [];
        setHistorySize(0);
        setRedoSize(0);
        repaint([], background, traceImage, traceEnabled, traceOpacity);
    };

    const commit = async (andGenerate: boolean) => {
        setSaving(andGenerate ? "generate" : "save");
        try {
            await onSave(strokesRef.current, background, {
                traceImage: includeTraceOnExport && traceEnabled ? traceImage : null,
                traceOpacity: includeTraceOnExport && traceEnabled ? traceOpacity : 0,
                stylusOnly,
            });
            onClose();
            if (andGenerate) await createImageNodeFromSketch(ctx);
        } catch (error) {
            if (!ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
        } finally {
            setSaving(null);
        }
    };

    const checkerboard = background === "transparent"
        ? {
            backgroundImage: "linear-gradient(45deg, rgba(128,128,128,0.14) 25%, transparent 25%), linear-gradient(-45deg, rgba(128,128,128,0.14) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.14) 75%), linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.14) 75%)",
            backgroundSize: "16px 16px",
            backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
        }
        : undefined;

    return (
        <CanvasDialog title="涂鸦草图画板" hideTitle open={open} onClose={onClose} width={1040}>
            <div className="grid gap-5 lg:grid-cols-[minmax(360px,1fr)_280px]" data-canvas-no-zoom>
                <div className="flex items-center justify-center rounded-xl border border-black/10 p-2 dark:border-white/10">
                    <div
                        className="relative aspect-[4/3] w-full max-h-[68vh] overflow-hidden rounded-lg border border-black/10 dark:border-white/10"
                        style={checkerboard}
                    >
                        <canvas
                            ref={canvasRef}
                            width={SKETCH_WIDTH}
                            height={SKETCH_HEIGHT}
                            className={`block h-full w-full cursor-crosshair select-none ${stylusOnly ? "touch-pan-x touch-pan-y" : "touch-none"}`}
                            onPointerDown={startDraw}
                            onPointerMove={moveDraw}
                            onPointerUp={stopDraw}
                            onPointerCancel={stopDraw}
                            onContextMenu={(event) => event.preventDefault()}
                        />
                    </div>
                </div>

                <div className="flex flex-col gap-4">
                    <div>
                        <h2 className="text-lg font-semibold">涂鸦草图画板</h2>
                        <div className="mt-1 text-xs opacity-60">{`${SKETCH_WIDTH} × ${SKETCH_HEIGHT}px · 手写笔自动支持压感 · Ctrl/Cmd+Z 撤回`}</div>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                        <Button type="button" size="sm" variant={tool === "pen" ? "default" : "outline"} aria-pressed={tool === "pen"} onClick={() => setTool("pen")}>
                            <Pen className="size-4" />画笔
                        </Button>
                        <Button type="button" size="sm" variant={tool === "eraser" ? "default" : "outline"} aria-pressed={tool === "eraser"} onClick={() => setTool("eraser")}>
                            <Eraser className="size-4" />橡皮
                        </Button>
                    </div>

                    <div className="space-y-2">
                        <div className="text-xs font-medium opacity-70">画笔颜色</div>
                        <div className="flex flex-wrap gap-2">
                            {SKETCH_COLORS.map((swatch) => (
                                <button
                                    key={swatch}
                                    type="button"
                                    aria-label={`选择颜色 ${swatch}`}
                                    className="grid size-7 place-items-center rounded-full border border-black/15 transition hover:scale-105 dark:border-white/20"
                                    style={{
                                        background: swatch,
                                        boxShadow: tool === "pen" && color === swatch ? "0 0 0 2px var(--canvas-node-activeStroke, #2f80ff)" : undefined,
                                    }}
                                    onClick={() => {
                                        setTool("pen");
                                        setColor(swatch);
                                    }}
                                />
                            ))}
                        </div>
                    </div>

                    <div className="space-y-2">
                        <div className="flex items-center justify-between text-xs">
                            <span className="font-medium opacity-70">{tool === "eraser" ? "橡皮大小" : "笔触粗细"}</span>
                            <span className="font-semibold tabular-nums">{brushSize}px</span>
                        </div>
                        <Slider.Root className="relative flex h-4 touch-none select-none items-center" min={2} max={48} step={1} value={[brushSize]} onValueChange={([value]) => setBrushSize(value)}>
                            <Slider.Track className="relative h-1 w-full rounded-full bg-muted"><Slider.Range className="absolute h-full rounded-full bg-primary" /></Slider.Track>
                            <Slider.Thumb aria-label="笔触粗细" aria-valuetext={`${brushSize}px`} className="block size-3.5 rounded-full border-2 border-primary bg-background focus-visible:outline-2 focus-visible:outline-(--workbench-button-focus)" />
                        </Slider.Root>
                    </div>

                    <div className="space-y-2">
                        <div className="text-xs font-medium opacity-70">画纸底色</div>
                        <div className="grid grid-cols-4 gap-1.5">
                            {SKETCH_BACKGROUNDS.map((item) => (
                                <Button
                                    key={item.value}
                                    type="button"
                                    size="xs"
                                    variant={background === item.value ? "default" : "outline"}
                                    onClick={() => {
                                        setBackground(item.value);
                                        if (item.value === "dark" && color === "#18181b") setColor("#ffffff");
                                        else if (item.value !== "dark" && color === "#ffffff") setColor("#18181b");
                                    }}
                                >
                                    {item.label}
                                </Button>
                            ))}
                        </div>
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-lg border border-black/10 px-3 py-2 text-xs dark:border-white/10">
                        <div>
                            <div className="font-medium">仅手写笔绘制</div>
                            <div className="text-[11px] opacity-60">平板防手掌误触</div>
                        </div>
                        <Switch checked={stylusOnly} onCheckedChange={setStylusOnly} aria-label="仅手写笔绘制" />
                    </div>

                    {traceImage ? (
                        <div className="space-y-2.5 rounded-lg border border-black/10 p-3 text-xs dark:border-white/10">
                            <div className="flex items-center justify-between gap-2">
                                <span className="inline-flex items-center gap-1.5 font-medium"><ImageIcon className="size-3.5" />上游底图描红</span>
                                <Switch checked={traceEnabled} onCheckedChange={setTraceEnabled} aria-label="上游底图描红" />
                            </div>
                            {traceEnabled ? (
                                <>
                                    <div className="flex items-center justify-between text-[11px] opacity-70">
                                        <span>底图不透明度</span>
                                        <span className="tabular-nums">{Math.round(traceOpacity * 100)}%</span>
                                    </div>
                                    <Slider.Root className="relative flex h-4 touch-none select-none items-center" min={0.1} max={0.9} step={0.05} value={[traceOpacity]} onValueChange={([value]) => setTraceOpacity(value)}>
                                        <Slider.Track className="relative h-1 w-full rounded-full bg-muted"><Slider.Range className="absolute h-full rounded-full bg-primary" /></Slider.Track>
                                        <Slider.Thumb aria-label="底图不透明度" className="block size-3 rounded-full border-2 border-primary bg-background" />
                                    </Slider.Root>
                                    <label className="flex cursor-pointer items-center justify-between gap-2 pt-0.5 text-[11px] opacity-80">
                                        <span>导出草图时包含底图</span>
                                        <Switch checked={includeTraceOnExport} onCheckedChange={setIncludeTraceOnExport} aria-label="导出草图时包含底图" />
                                    </label>
                                </>
                            ) : null}
                        </div>
                    ) : null}

                    <div className="flex items-center justify-between rounded-lg border border-black/10 px-2 py-1 dark:border-white/10">
                        <Button type="button" size="xs" variant="ghost" disabled={!historySize} onClick={undo}><Undo2 className="size-3.5" />撤销</Button>
                        <Button type="button" size="xs" variant="ghost" disabled={!redoSize} onClick={redo}><Redo2 className="size-3.5" />重做</Button>
                        <Button type="button" size="xs" variant="ghost" disabled={!historySize} onClick={clearAll}><RotateCcw className="size-3.5" />清空</Button>
                    </div>

                    <div className="mt-auto flex flex-wrap items-center justify-end gap-2 pt-2">
                        <Button type="button" size="sm" variant="outline" disabled={saving !== null} onClick={() => void commit(false)}>
                            {saving === "save" ? <LoaderCircle className="size-4 animate-spin" /> : null}保存草图
                        </Button>
                        <Button type="button" size="sm" disabled={saving !== null || (!historySize && !(includeTraceOnExport && traceEnabled && traceImage))} onClick={() => void commit(true)}>
                            {saving === "generate" ? <LoaderCircle className="size-4 animate-spin" /> : <WandSparkles className="size-4" />}保存并生图
                        </Button>
                    </div>
                </div>
            </div>
        </CanvasDialog>
    );
}
