import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@infinite-canvas/plugin-sdk/ui/tooltip";
import { CanvasDialog } from "./canvas-dialog";
import { ArrowUpToLine, Ellipsis, GripVertical, Image as ImageIcon, Settings2 } from "lucide-react";

import type { CanvasNodeToolbarItem } from "@infinite-canvas/plugin-sdk";
import { isImageToolbarToolVisible } from "./canvas-image-toolbar-preferences";

type PreviewTool = Omit<CanvasNodeToolbarItem, "onClick">;

type PreviewScroll = {
    left: number;
    max: number;
    viewport: number;
    content: number;
};

type ImageToolSettingsModalProps = {
    open: boolean;
    tools: CanvasNodeToolbarItem[];
    onOrderChange: (order: string[]) => void;
    visibility: Record<string, boolean>;
    showLabels: boolean;
    onToggle: (id: string, visible: boolean) => void;
    onShowLabelsChange: (value: boolean) => void;
    onCancel: () => void;
    onSave: () => void;
};

export function ImageToolSettingsModal({ open, tools, visibility, showLabels, onOrderChange, onToggle, onShowLabelsChange, onCancel, onSave }: ImageToolSettingsModalProps) {

    const previewToolbarRef = useRef<HTMLDivElement>(null);
    const gridRef = useRef<HTMLDivElement>(null);
    const [dragging, setDragging] = useState<string | null>(null);
    const drag = useRef<{ id: string; pointer: number; card: HTMLElement; dx: number; dy: number; order: string[] } | null>(null);
    const positions = useRef(new Map<HTMLElement, DOMRect>());

    function capturePositions() {
        gridRef.current?.querySelectorAll<HTMLElement>("[data-tool-card]").forEach(card => {
            positions.current.set(card, card.getBoundingClientRect());
        });
    }

    // 外层格子始终用于命中检测，只有内层工具卡片参与位移动画。
    useLayoutEffect(() => {
        if (!open) {
            drag.current = null;
            positions.current.clear();
            setDragging(null);
            return;
        }
        if (!positions.current.size) return;
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const moves = Array.from(positions.current, ([card, before]) => {
            const slot = card.parentElement?.getBoundingClientRect();
            return { card, x: before.left - (slot?.left ?? before.left), y: before.top - (slot?.top ?? before.top) };
        });
        positions.current.clear();
        for (const { card, x, y } of moves) {
            if (card === drag.current?.card) continue;
            card.style.transition = "none";
            card.style.transform = !reduced && (x || y) ? `translate3d(${x}px, ${y}px, 0)` : "";
        }
        gridRef.current?.getBoundingClientRect();
        for (const { card } of moves) {
            if (card === drag.current?.card || !card.style.transform) continue;
            card.style.transition = "transform 240ms cubic-bezier(0.22, 1, 0.36, 1)";
            card.style.transform = "";
        }
    }, [open, tools, dragging]);

    function finishDrag(pointer: number, cancel = false) {
        const current = drag.current;
        if (!current || pointer !== current.pointer) return;
        capturePositions();
        current.card.style.width = "";
        current.card.style.translate = "";
        drag.current = null;
        setDragging(null);
        if (cancel) onOrderChange(current.order);
    }

    function move(id: string, to: number) {
        const order = tools.map(tool => tool.id);
        const from = order.indexOf(id);
        if (from < 0 || from === to || to < 0 || to >= order.length) return;
        capturePositions();
        order.splice(from, 1);
        order.splice(to, 0, id);
        onOrderChange(order);
        if (to === 0 && previewToolbarRef.current) previewToolbarRef.current.scrollLeft = 0;
    }
    const scrollbarTrackRef = useRef<HTMLInputElement>(null);
    const [previewScroll, setPreviewScroll] = useState<PreviewScroll>({ left: 0, max: 0, viewport: 1, content: 1 });
    const selectedTools = useMemo(() => tools.filter((tool) => isImageToolbarToolVisible(tool, visibility)), [tools, visibility]);
    const previewTools: PreviewTool[] = [
        ...selectedTools,
        { id: "more", title: "配置快捷工具", label: "更多", icon: <Ellipsis className="size-4" />, active: true },
    ];

    const syncPreviewScroll = useCallback(() => {
        const toolbar = previewToolbarRef.current;
        if (!toolbar) return;
        setPreviewScroll({
            left: toolbar.scrollLeft,
            max: Math.max(0, toolbar.scrollWidth - toolbar.clientWidth),
            viewport: Math.max(1, toolbar.clientWidth),
            content: Math.max(1, toolbar.scrollWidth),
        });
    }, []);

    const setPreviewScrollLeft = useCallback(
        (left: number) => {
            const toolbar = previewToolbarRef.current;
            if (!toolbar) return;
            toolbar.scrollLeft = left;
            syncPreviewScroll();
        },
        [syncPreviewScroll],
    );

    useEffect(() => {
        if (!open) return;
        const toolbar = previewToolbarRef.current;
        const sync = () => syncPreviewScroll();
        const frames: number[] = [];
        const firstFrame = window.requestAnimationFrame(() => {
            sync();
            frames.push(window.requestAnimationFrame(sync));
        });
        frames.push(firstFrame);
        const timer = window.setTimeout(sync, 120);
        const resizeObserver = typeof ResizeObserver !== "undefined" && toolbar ? new ResizeObserver(sync) : null;
        if (resizeObserver && toolbar) {
            resizeObserver.observe(toolbar);
            toolbar.childNodes.forEach((child) => {
                if (child instanceof Element) resizeObserver.observe(child);
            });
        }
        sync();
        window.addEventListener("resize", syncPreviewScroll);
        return () => {
            frames.forEach((frame) => window.cancelAnimationFrame(frame));
            window.clearTimeout(timer);
            resizeObserver?.disconnect();
            window.removeEventListener("resize", syncPreviewScroll);
        };
    }, [open, selectedTools, showLabels, previewTools.length, syncPreviewScroll]);

    const scrollbarWidth = scrollbarTrackRef.current?.clientWidth || previewScroll.viewport;
    const scrollbarThumbWidth = previewScroll.max > 0 ? Math.min(scrollbarWidth, Math.max(64, (previewScroll.viewport / previewScroll.content) * scrollbarWidth)) : scrollbarWidth;

    return (
        <CanvasDialog title="自定义工具栏" open={open} width={760} onClose={onCancel}>
            <p className="mb-4 text-sm text-muted-foreground">勾选要显示的工具，拖动左侧手柄调整顺序，或点击右侧箭头移到最前。</p>
            <section className="mb-4 overflow-hidden rounded-lg border border-border text-sm">
                <h3 className="flex items-center gap-1.5 border-b border-border px-3 py-2 font-semibold"><Settings2 className="size-4" />节点预览</h3>
                <div className="relative m-3 flex justify-center pt-20 pb-9">
                    <div
                        ref={previewToolbarRef}
                        className="hide-scrollbar absolute left-2 right-2 top-3 z-10 flex h-12 items-center overflow-x-auto rounded-[18px] border border-border bg-(--workbench-elevated-panel) px-1 text-[13px] shadow-lg"
                        onScroll={syncPreviewScroll}
                    >
                        {previewTools.map((tool) => (
                            <PreviewToolbarItem key={tool.id} tool={tool} showLabels={showLabels} />
                        ))}
                    </div>
                    <div
                        className="flex h-20 w-full max-w-[360px] flex-col items-center justify-center rounded-xl border border-border bg-muted/50 text-muted-foreground"
                    >
                        <ImageIcon className="mb-2 size-8" />
                        <span>图片节点</span>
                    </div>
                    <input
                        ref={scrollbarTrackRef}
                        type="range"
                        aria-label="预览工具栏滚动位置"
                        min={0}
                        max={Math.max(previewScroll.max, 1)}
                        value={Math.min(previewScroll.left, Math.max(previewScroll.max, 1))}
                        disabled={previewScroll.max <= 0}
                        className="absolute bottom-4 left-10 right-10 h-2.5 cursor-pointer appearance-none bg-transparent disabled:cursor-default [&::-moz-range-thumb]:h-2.5 [&::-moz-range-thumb]:w-[var(--preview-scrollbar-thumb-width)] [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-[#8d9498] [&::-moz-range-track]:h-2.5 [&::-moz-range-track]:rounded-full [&::-moz-range-track]:bg-[#bdc4c8] [&::-webkit-slider-runnable-track]:h-2.5 [&::-webkit-slider-runnable-track]:rounded-full [&::-webkit-slider-runnable-track]:bg-[#bdc4c8] [&::-webkit-slider-thumb]:h-2.5 [&::-webkit-slider-thumb]:w-[var(--preview-scrollbar-thumb-width)] [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-[#8d9498]"
                        style={{ "--preview-scrollbar-thumb-width": `${scrollbarThumbWidth}px` } as CSSProperties}
                        onInput={(event) => setPreviewScrollLeft(Number(event.currentTarget.value))}
                        onChange={(event) => setPreviewScrollLeft(Number(event.target.value))}
                    />
                </div>
            </section>
            <fieldset className="mb-4">
                <legend className="mb-2 flex w-full items-center gap-2 text-sm">快捷工具 <span className="rounded border border-border px-1.5 text-xs">{selectedTools.length}/{tools.length}</span>
                    <button type="button" className="ml-auto text-xs text-muted-foreground hover:text-foreground" onClick={() => {
                        capturePositions();
                        onOrderChange([]);
                        setPreviewScrollLeft(0);
                    }}>恢复默认顺序</button>
                </legend>
                <div ref={gridRef} className={`grid w-full gap-1 sm:grid-cols-2 md:grid-cols-3 ${dragging ? "cursor-grabbing select-none" : ""}`}
                    onPointerUp={event => finishDrag(event.pointerId)}
                    onLostPointerCapture={event => finishDrag(event.pointerId, true)}
                    onPointerCancel={event => finishDrag(event.pointerId, true)}
                    onPointerMove={event => {
                        const current = drag.current;
                        if (!current || current.pointer !== event.pointerId) return;
                        current.card.style.translate = `${event.clientX - current.dx}px ${event.clientY - current.dy}px`;
                        const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-tool-index]");
                        if (target && event.currentTarget.contains(target)) move(current.id, Number(target.dataset.toolIndex));
                    }}>
                    {tools.map((tool, index) => <div key={tool.id} data-tool-index={index}
                        className={`h-9 min-w-0 rounded-md ${dragging === tool.id ? "bg-accent/50 outline-dashed -outline-offset-1 outline-1 outline-foreground/40" : ""}`}>
                        <div data-tool-card className={`flex h-9 items-center rounded-md text-sm ${dragging ? "pointer-events-none" : "hover:bg-accent/50"} ${dragging === tool.id ? "fixed top-0 left-0 z-10 bg-popover text-popover-foreground shadow-lg ring-1 ring-foreground/25 motion-safe:rotate-[1.2deg] motion-safe:scale-[1.045]" : ""}`}>
                        <button type="button" aria-label={`调整${tool.label}顺序，当前位置 ${index + 1}`} title="拖动排序，或用左右方向键移动"
                            className="grid size-9 shrink-0 touch-none cursor-grab place-items-center rounded text-muted-foreground hover:text-foreground"
                            onPointerDown={event => {
                                if (!event.isPrimary || event.button !== 0 || drag.current) return;
                                const card = event.currentTarget.parentElement!;
                                const rect = card.getBoundingClientRect();
                                drag.current = { id: tool.id, pointer: event.pointerId, card, dx: event.clientX - rect.left, dy: event.clientY - rect.top, order: tools.map(item => item.id) };
                                card.style.transition = "scale 160ms ease-out, rotate 160ms ease-out";
                                card.style.transform = "";
                                card.style.width = `${rect.width}px`;
                                card.style.translate = `${rect.left}px ${rect.top}px`;
                                gridRef.current?.setPointerCapture(event.pointerId);
                                setDragging(tool.id);
                            }}
                            onKeyDown={event => {
                                const positions: Record<string, number> = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tools.length - 1 };
                                if (!(event.key in positions)) return;
                                event.preventDefault();
                                move(tool.id, positions[event.key]);
                            }}>
                            <GripVertical className="size-4" />
                        </button>
                        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 select-none [&_svg]:shrink-0">
                            <input type="checkbox" checked={isImageToolbarToolVisible(tool, visibility)} onChange={event => onToggle(tool.id, event.target.checked)} />
                            {tool.icon}<span className="truncate">{tool.label}</span>
                        </label>
                        <button type="button" title="移到最前" aria-label={`将${tool.label}移到最前`} disabled={!index}
                            className="grid size-9 shrink-0 place-items-center rounded text-muted-foreground hover:text-foreground disabled:opacity-20"
                            onClick={() => move(tool.id, 0)}><ArrowUpToLine className="size-4" /></button>
                        </div>
                    </div>)}
                </div>
            </fieldset>
            <footer className="flex items-center justify-between gap-3">
                <label className="flex items-center gap-2 text-sm">显示按钮文字<Switch checked={showLabels} onCheckedChange={onShowLabelsChange} /></label>
                <div className="flex gap-2">
                    <Button type="button" variant="outline" size="sm" onClick={onCancel}>取消</Button>
                    <Button type="button" size="sm" onClick={onSave}>保存</Button>
                </div>
            </footer>
        </CanvasDialog>
    );
}

function PreviewToolbarItem({ tool, showLabels }: { tool: PreviewTool; showLabels: boolean }) {
    return (
        <Tooltip><TooltipTrigger asChild>
            <span className="flex h-12 shrink-0 items-center px-1.5" style={{ color: tool.danger ? "#ef4444" : undefined }}>
                <span className={`flex h-9 items-center rounded-lg px-2 ${showLabels ? "gap-2" : "justify-center"}`}>
                    {tool.icon}
                    {showLabels ? <span className="whitespace-nowrap">{tool.label}</span> : null}
                </span>
            </span>
        </TooltipTrigger><TooltipContent className="z-[1100]">{tool.title}</TooltipContent></Tooltip>
    );
}
