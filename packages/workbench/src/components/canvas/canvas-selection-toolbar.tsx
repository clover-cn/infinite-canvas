import { AlignHorizontalJustifyStart, AlignHorizontalJustifyCenter, AlignHorizontalJustifyEnd, AlignVerticalJustifyStart, AlignVerticalJustifyCenter, AlignVerticalJustifyEnd, AlignHorizontalSpaceBetween, AlignVerticalSpaceBetween, Puzzle, Share2 } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { alignNodes, layoutRoots } from "@infinite-canvas/shared/canvas/ops/layout";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@infinite-canvas/plugin-sdk/ui/tooltip";
import type { PluginMenuItem } from "@infinite-canvas/plugin-sdk";

import { nodeBounds } from "@infinite-canvas/shared/canvas/ops/groups";
import { usePluginMenu } from "@workbench/hooks/use-plugin-menu";
import type { CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { ViewportTransform } from "@workbench/types/canvas";

const SELECTION_PAD = 14;

const alignment = [
    ["左对齐", "x", 0, AlignHorizontalJustifyStart], ["顶对齐", "y", 0, AlignVerticalJustifyStart],
    ["水平居中", "x", 0.5, AlignHorizontalJustifyCenter], ["垂直居中", "y", 0.5, AlignVerticalJustifyCenter],
    ["右对齐", "x", 1, AlignHorizontalJustifyEnd], ["底对齐", "y", 1, AlignVerticalJustifyEnd],
    ["水平等距", "x", "space", AlignHorizontalSpaceBetween], ["垂直等距", "y", "space", AlignVerticalSpaceBetween],
] as const;

export function CanvasSelectionToolbar({ nodes, viewport, showToolbar, size, onArrange, onShare }: {
    onShare: () => void;
    nodes: CanvasNodeData[]; viewport: ViewportTransform; showToolbar: boolean;
    size: { width: number; height: number }; onArrange: (items: ReturnType<typeof alignNodes>) => void;
}) {
    const { items, theme, execute, renderItemContent } = usePluginMenu({ location: "canvas.selectionToolbar", nodeIds: nodes.map((node) => node.id) }, []);
    if (nodes.length < 2) return null;

    const bounds = nodeBounds(nodes);
    const left = viewport.x + bounds.left * viewport.k - SELECTION_PAD;
    const top = viewport.y + bounds.top * viewport.k - SELECTION_PAD;
    const width = (bounds.right - bounds.left) * viewport.k + SELECTION_PAD * 2;
    const height = (bounds.bottom - bounds.top) * viewport.k + SELECTION_PAD * 2;
    const count = layoutRoots(nodes).length;
    const showActions = showToolbar && left < size.width && top < size.height && left + width > 0 && top + height > 0;
    const margin = Math.min(240, size.width / 2);

    return (
        <>
            <svg className="pointer-events-none absolute z-[65] overflow-visible" style={{ left, top, width, height }}>
                <rect
                    x={1}
                    y={1}
                    width={Math.max(width - 2, 0)}
                    height={Math.max(height - 2, 0)}
                    rx={16}
                    ry={16}
                    fill={theme.canvas.selectionFill}
                    stroke={theme.canvas.selectionStroke}
                    strokeOpacity={0.55}
                    strokeWidth={1.5}
                    strokeDasharray="7 5"
                    strokeLinecap="round"
                />
            </svg>
            {showActions ? (
                <div
                    data-canvas-no-zoom
                    className="absolute z-[70] flex h-12 max-w-[calc(100%_-_16px)] -translate-x-1/2 -translate-y-full items-center overflow-x-auto rounded-[18px] border text-[15px] shadow-[0_8px_28px_rgba(15,23,42,.12)] [&>*]:shrink-0"
                    style={{ left: Math.max(margin, Math.min(size.width - margin, left + width / 2)), top: Math.max(56, top - 8), background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.item }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                >
                    <DropdownMenu.Root modal={false}>
                        <DropdownMenu.Trigger disabled={count < 2} aria-label="对齐与分布" title="对齐与分布" className="mx-1.5 grid size-9 place-items-center rounded-lg hover:bg-black/5 disabled:opacity-40 dark:hover:bg-white/10">
                            <AlignHorizontalJustifyStart className="size-4" />
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Portal>
                            <DropdownMenu.Content data-canvas-no-zoom data-canvas-shortcuts-ignore sideOffset={6} collisionPadding={8} className="z-[1100] grid grid-cols-2 gap-1 rounded-xl border p-1.5 shadow-md" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.item }}>
                                {alignment.map(([label, axis, anchor, Icon]) => (
                                    <DropdownMenu.Item key={label} disabled={anchor === "space" && count < 3} onSelect={() => onArrange(alignNodes(nodes, axis, anchor))}
                                        className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2.5 text-sm outline-none data-disabled:opacity-40 data-highlighted:bg-accent">
                                        <Icon className="size-4" />{label}
                                    </DropdownMenu.Item>
                                ))}
                            </DropdownMenu.Content>
                        </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                    <button type="button" className="mr-1.5 grid size-9 place-items-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10" title="拼图与导出选区" aria-label="拼图与导出选区" onClick={onShare}>
                        <Share2 className="size-4" />
                    </button>
                    <TooltipProvider delayDuration={200} skipDelayDuration={0}>{items.map((item) => item.type === "separator"
                        ? <div key={item.id} role="separator" className="mx-1 h-5 border-l" style={{ borderColor: theme.toolbar.border }} />
                        : item.type === "content" ? <div key={item.id} className="inline-flex min-w-0 items-center" data-canvas-content={item.id}>{renderItemContent(item)}</div>
                        : <SelectionAction key={item.id} item={item} onClick={() => execute(item)} />)}</TooltipProvider>
                </div>
            ) : null}
        </>
    );
}

function SelectionAction({ item, onClick }: { item: Extract<PluginMenuItem, { type: "action" }>; onClick: () => void }) {
    const label = item.tooltip ?? item.title;
    const button = <button type="button" className="group relative flex h-12 items-center whitespace-nowrap px-1.5 disabled:pointer-events-none disabled:opacity-40" onClick={onClick} disabled={item.disabled} aria-label={label} aria-pressed={item.active} data-canvas-action={item.id} style={{ color: item.danger ? "var(--destructive)" : undefined }}>
        <span className="flex h-9 items-center gap-2 rounded-lg px-2.5 transition group-hover:bg-black/5 group-aria-pressed:bg-black/5 dark:group-hover:bg-white/10 dark:group-aria-pressed:bg-white/10 [&>svg]:size-4">
            {item.icon ?? <Puzzle className="size-4" />}
            {item.showLabel !== false ? <span>{item.title}</span> : null}
        </span>
    </button>;
    return (
        <Tooltip>
            <TooltipTrigger asChild data-canvas-no-zoom>
                {item.disabled ? <span role="button" tabIndex={0} aria-disabled aria-label={label} aria-pressed={item.active} className="inline-flex cursor-not-allowed rounded-lg">{button}</span> : button}
            </TooltipTrigger>
            <TooltipContent side="top" className="z-[1100] text-[13px] font-medium" data-canvas-no-zoom>{label}</TooltipContent>
        </Tooltip>
    );
}
