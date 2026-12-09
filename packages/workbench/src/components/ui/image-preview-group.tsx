import { useHarmonyAiMedia } from "@workbench/hooks/use-harmony-ai-media";
import type { ReactElement, ReactNode } from "react";
import Image from "@rc-component/image";
import { useState } from "react";
import { ArrowLeftRight, ArrowUpDown, ChevronLeft, ChevronRight, RotateCcw, RotateCw, X, ZoomIn, ZoomOut } from "lucide-react";

const icons = {
    close: <X role="img" aria-label="关闭" />,
    prev: <ChevronLeft role="img" aria-label="上一张" />,
    next: <ChevronRight role="img" aria-label="下一张" />,
    flipY: <ArrowUpDown />,
    flipX: <ArrowLeftRight />,
    rotateLeft: <RotateCcw />,
    rotateRight: <RotateCw />,
    zoomOut: <ZoomOut />,
    zoomIn: <ZoomIn />,
};

type ImagePreviewGroupProps = {
    items: { src?: string; alt: string; aiContentId?: string; storageKey?: string }[];
    current: number;
    open: boolean;
    onChange: (index: number) => void;
    onOpenChange: (open: boolean) => void;
};

export function ImagePreviewGroup({ items, current, open, onChange, onOpenChange }: ImagePreviewGroupProps) {
    const image = items[current];
    const marked = useHarmonyAiMedia(image ? { kind: "image", storageKey: image.storageKey } : undefined, image?.aiContentId);
    return <Image.PreviewGroup items={items.map(({ src, alt }) => ({ src, alt }))} icons={icons} classNames={{ popup: { root: "workbench-image-preview" } }}
        preview={{ current, open, onChange, onOpenChange, alt: image?.alt,
            ...(marked && markedPreview),
            ...(image && image.src === undefined && {
                imageRender: () => <span role="status" className="text-sm text-(--preview-ink)">正在读取图片…</span>,
                actionsRender: () => null,
            }),
        }} />;
}

const markedPreview = {
    actionsRender: (actions: ReactNode) => <div className="flex flex-col items-center gap-1 text-sm text-white"><span className="rounded bg-black/75 px-2">AI生成</span>{actions}</div>,
    imageRender: (original: ReactElement) => <div className="contents" onContextMenu={(event) => event.preventDefault()}>{original}</div>,
};

export function ImagePreview({ src, alt, storageKey, aiContentId, container, onClose }: { storageKey?: string; aiContentId?: string; src: string; alt: string; container?: HTMLElement; onClose: () => void }) {
    const [open, setOpen] = useState(true);
    const marked = useHarmonyAiMedia({ kind: "image", storageKey }, aiContentId);
    return <Image src={src} alt={alt} styles={{ root: { display: "none" } }} classNames={{ popup: { root: "workbench-image-preview" } }}
        preview={{ ...(marked && markedPreview), open, alt, icons, zIndex: container ? 1101 : 1080, getContainer: container, onOpenChange: setOpen, afterOpenChange: (visible) => { if (!visible) onClose(); } }} />;
}
