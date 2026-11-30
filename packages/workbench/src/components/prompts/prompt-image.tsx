import { FileText } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { network, requestNetwork } from "@workbench/services/network/runtime";

type ImageResult = { url: string; src?: string; status: "fetched" | "loaded" | "failed" };

export function PromptImage({ url, alt, className, imageClassName, style, lazy = false, fallbackTitle }: {
    url: string;
    alt: string;
    className?: string;
    imageClassName?: string;
    style?: CSSProperties;
    lazy?: boolean;
    fallbackTitle?: string;
}) {
    const target = useRef<HTMLSpanElement>(null);
    const [result, setResult] = useState<ImageResult>();
    const native = network?.kind === "mobile" && /^https?:\/\//i.test(url);
    const current = result?.url === url ? result : undefined;
    const source = native ? current?.src : url;
    const failed = !url || current?.status === "failed";
    const loaded = current?.status === "loaded";

    useEffect(() => {
        if (!native || !target.current) return;
        const controller = new AbortController();
        const { signal } = controller;
        let objectUrl: string | undefined;
        const load = async () => {
            try {
                const response = await requestNetwork(url, { signal });
                if (!response.ok) throw new Error("提示词图片请求失败");
                const blob = await response.blob();
                signal.throwIfAborted();
                objectUrl = URL.createObjectURL(blob);
                setResult({ url, src: objectUrl, status: "fetched" });
            } catch {
                if (!signal.aborted) setResult({ url, status: "failed" });
            }
        };
        // 原生下载从图片进入可见区域时开始，避免一次请求整页封面。
        let observer: IntersectionObserver | undefined;
        if (lazy && typeof IntersectionObserver !== "undefined") {
            observer = new IntersectionObserver((entries) => {
                if (signal.aborted || !entries.some((entry) => entry.isIntersecting)) return;
                observer?.disconnect();
                void load();
            });
            observer.observe(target.current);
        } else void load();
        return () => {
            observer?.disconnect();
            controller.abort();
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [lazy, native, url]);

    return <span ref={target} className={cn("relative block overflow-hidden", className)}>
        {!failed && source ? <img src={source} alt={alt} loading={lazy && !native ? "lazy" : undefined}
            className={cn("block w-full object-cover", !fallbackTitle && "h-full", imageClassName, !loaded && "absolute inset-0 opacity-0")}
            onLoad={() => setResult({ url, src: source, status: "loaded" })}
            onError={() => setResult({ url, status: "failed" })} /> : null}
        {!loaded && <span style={style} className={cn("grid place-items-center bg-muted text-muted-foreground",
            fallbackTitle ? "aspect-[3/4] w-full" : "absolute inset-0", !failed && "animate-pulse")}>
            {failed && (fallbackTitle
                ? <span className="flex min-w-0 flex-col items-center gap-2 px-4 text-center">
                    <FileText aria-hidden className="size-8 shrink-0" />
                    <span className="line-clamp-3 break-words text-sm">{fallbackTitle}</span>
                </span>
                : <FileText aria-hidden className="size-4" />)}
        </span>}
    </span>;
}
