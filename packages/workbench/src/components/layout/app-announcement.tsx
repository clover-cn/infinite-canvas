import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Megaphone } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { fetchCloudAnnouncement, hasCloudService } from "@workbench/services/cloud-service";

export function AppAnnouncement({ className }: { className?: string }) {
    const enabled = hasCloudService();
    const { data: announcement, refetch } = useQuery({
        queryKey: ["cloud-announcement"],
        queryFn: ({ signal }) => fetchCloudAnnouncement(signal),
        enabled,
        refetchOnMount: "always",
        refetchOnWindowFocus: "always",
        refetchOnReconnect: "always",
    });
    useEffect(() => {
        if (!enabled) return;
        const refresh = () => { void refetch({ cancelRefetch: false }); };
        window.addEventListener("focus", refresh);
        return () => window.removeEventListener("focus", refresh);
    }, [enabled, refetch]);
    if (!announcement) return null;

    return <div data-slot="app-announcement" className={className}>
        <Popover>
            <PopoverTrigger asChild>
                <button type="button" className="inline-flex min-w-0 max-w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring">
                    <Megaphone aria-hidden className="size-3.5 shrink-0" />
                    <span className="truncate" aria-live="polite">{announcement.title}</span>
                    <ChevronDown aria-hidden className="size-3 shrink-0 opacity-70" />
                </button>
            </PopoverTrigger>
            <PopoverContent aria-label="公告" className="max-h-[60dvh] w-[min(30rem,calc(100vw_-_2rem))] space-y-2 overflow-y-auto wrap-anywhere p-4">
                <h2 className="text-sm font-semibold">{announcement.title}</h2>
                <p className="text-sm leading-relaxed whitespace-pre-wrap text-muted-foreground">{announcement.content}</p>
            </PopoverContent>
        </Popover>
    </div>;
}
