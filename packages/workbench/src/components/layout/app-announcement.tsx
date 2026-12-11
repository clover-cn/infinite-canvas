import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { Megaphone, X } from "lucide-react";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { fetchCloudAnnouncement, hasCloudService } from "@workbench/services/cloud-service";

const READ_ANNOUNCEMENT_KEY = "infinite-canvas:read-announcement";

function readSavedAnnouncementKey() {
    try {
        return localStorage.getItem(READ_ANNOUNCEMENT_KEY) ?? "";
    } catch {
        return "";
    }
}

function saveReadAnnouncementKey(key: string) {
    try {
        localStorage.setItem(READ_ANNOUNCEMENT_KEY, key);
    } catch {
        // 本地存储不可写时仅保留当前会话的已读状态
    }
}

export function AppAnnouncement({ compact, className, style }: { compact: boolean; className?: string; style?: CSSProperties }) {
    const enabled = hasCloudService();
    const trigger = useRef<HTMLButtonElement>(null);
    const centeredAnchor = useRef({
        getBoundingClientRect() {
            const button = trigger.current;
            if (!button) return new DOMRect();
            const { top, height } = button.getBoundingClientRect();
            return new DOMRect(button.ownerDocument.documentElement.clientWidth / 2, top, 0, height);
        },
    });
    const [open, setOpen] = useState(false);
    const [readKey, setReadKey] = useState(readSavedAnnouncementKey);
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

    const announcementKey = `${announcement.title}\n${announcement.content}`;
    const unread = readKey !== announcementKey;
    const label = `${unread ? "新公告" : "公告"}：${announcement.title}`;

    const handleOpenChange = (next: boolean) => {
        setOpen(next);
        if (next && unread) {
            setReadKey(announcementKey);
            saveReadAnnouncementKey(announcementKey);
        }
    };

    return <Popover open={open} onOpenChange={handleOpenChange}>
        {compact && <PopoverAnchor virtualRef={centeredAnchor} />}
        <PopoverTrigger asChild>
            <button
                ref={trigger}
                type="button"
                data-slot="app-announcement"
                style={style}
                title={label}
                aria-label={label}
                className={cn(className, "relative data-[state=open]:bg-accent data-[state=open]:text-accent-foreground")}
            >
                <Megaphone aria-hidden className="size-4" />
                {unread ? <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-rose-500" /> : null}
            </button>
        </PopoverTrigger>
        <PopoverContent
            aria-label="公告"
            align={compact ? "center" : "end"}
            sideOffset={8}
            className="w-[min(22rem,calc(100vw_-_1.5rem))] overflow-hidden rounded-xl border-border/80 bg-popover p-0 text-popover-foreground shadow-lg"
        >
            <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/35 px-3.5 py-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <Megaphone aria-hidden className="size-3.5 shrink-0" />
                    <span>公告</span>
                </div>
                <button
                    type="button"
                    aria-label="关闭公告"
                    onClick={() => setOpen(false)}
                    className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring"
                >
                    <X aria-hidden className="size-3.5" />
                </button>
            </div>
            <div className="max-h-[min(56dvh,24rem)] space-y-2 overflow-y-auto px-4 py-3.5 wrap-anywhere">
                <h2 className="text-sm font-semibold leading-snug text-popover-foreground">{announcement.title}</h2>
                <p className="text-[13px] leading-6 whitespace-pre-wrap text-muted-foreground">{announcement.content}</p>
            </div>
        </PopoverContent>
    </Popover>;
}
