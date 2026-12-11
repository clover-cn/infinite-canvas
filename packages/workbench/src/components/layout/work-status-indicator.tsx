import type { ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import type { WorkIndicatorStatus } from "@workbench/stores/use-work-status-store";

/** 列表项前的工作状态指示：进行中转圈，完成后绿点，有失败红点。 */
export function WorkStatusIndicator({ status, fallback = null, className }: {
    status?: WorkIndicatorStatus;
    fallback?: ReactNode;
    className?: string;
}) {
    if (status === "running") {
        return <LoaderCircle className={cn("size-3.5 shrink-0 animate-spin text-muted-foreground", className)} aria-label="生成中" />;
    }
    if (status === "success") {
        return (
            <span className={cn("inline-flex size-3.5 shrink-0 items-center justify-center", className)} title="已完成" aria-label="已完成">
                <span className="size-2 rounded-full bg-emerald-500" />
            </span>
        );
    }
    if (status === "error") {
        return (
            <span className={cn("inline-flex size-3.5 shrink-0 items-center justify-center", className)} title="生成失败" aria-label="生成失败">
                <span className="size-2 rounded-full bg-destructive" />
            </span>
        );
    }
    return <>{fallback}</>;
}
