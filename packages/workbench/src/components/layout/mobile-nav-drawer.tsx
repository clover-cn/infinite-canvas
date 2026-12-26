import { useEffect, useRef, useState } from "react";
import { History, Menu, Puzzle, X } from "lucide-react";
import { Link } from "react-router-dom";
import type { PluginLayoutProps } from "@infinite-canvas/plugin-sdk";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { GuidePulseDot } from "@workbench/components/plugins/plugin-guide";
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@workbench/components/ui/sheet";
import { usePluginGuideStore } from "@workbench/stores/use-plugin-guide-store";

export function MobileNavDrawer({ items }: { items: PluginLayoutProps["items"] }) {
    const [open, setOpen] = useState(false);
    const content = useRef<HTMLDivElement>(null);
    const discoverStep = usePluginGuideStore((state) => state.discoverStep);
    const launchTarget = usePluginGuideStore((state) => state.launchTarget);
    const openPluginsEntry = usePluginGuideStore((state) => state.openPluginsEntry);
    const clearLaunchTarget = usePluginGuideStore((state) => state.clearLaunchTarget);
    useEffect(() => {
        if (!open) return;
        const desktop = window.matchMedia("(min-width: 48rem)");
        const closeOnDesktop = () => { if (desktop.matches) setOpen(false); };
        closeOnDesktop();
        desktop.addEventListener("change", closeOnDesktop);
        return () => desktop.removeEventListener("change", closeOnDesktop);
    }, [open]);
    const renderNavItem = (item: PluginLayoutProps["items"][number]) => {
        const isLaunchTarget = launchTarget?.kind === "page" && launchTarget.pageId === item.id;
        return <SheetClose key={item.id} asChild>
            <Link to={item.to} aria-current={item.active ? "page" : undefined}
                onClick={isLaunchTarget ? clearLaunchTarget : undefined}
                className={cn("flex items-center gap-3 rounded-lg px-3 py-3 text-base text-inherit transition hover:bg-muted [&_svg]:size-5",
                    item.active && "font-medium",
                    isLaunchTarget && "bg-primary/10 font-medium ring-1 ring-primary/35")}>
                {item.label}
                {isLaunchTarget ? <span className="ml-auto rounded-full bg-primary/15 px-2 py-0.5 text-xs font-medium text-primary">新安装</span> : null}
            </Link>
        </SheetClose>;
    };
    const firstPluginIndex = items.findIndex((item) => item.to.startsWith("/extensions/"));
    const builtinNavItems = firstPluginIndex === -1 ? items : items.slice(0, firstPluginIndex);
    const pluginNavItems = firstPluginIndex === -1 ? [] : items.slice(firstPluginIndex);

    return <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
            <button type="button" className="relative inline-flex size-8 shrink-0 items-center justify-center text-muted-foreground md:hidden" aria-label="打开导航菜单">
                <Menu className="size-5" />
                {launchTarget?.kind === "page" ? <GuidePulseDot className="absolute right-0.5 top-0.5" /> : null}
            </button>
        </SheetTrigger>
        <SheetContent side="left" ref={content} tabIndex={-1} aria-describedby={undefined} showCloseButton={false}
            onOpenAutoFocus={(event) => { event.preventDefault(); content.current?.focus({ preventScroll: true }); }}
            className="max-w-full gap-0 bg-(--workbench-elevated-panel) text-(--workbench-elevated-text) outline-none data-[side=left]:w-[280px] data-[side=left]:border-0"
            overlayClassName="bg-black/45 supports-backdrop-filter:backdrop-blur-none">
            <SheetHeader className="h-[57px] shrink-0 flex-row items-center gap-2 border-b px-6 py-4">
                <SheetClose className="grid size-6 place-items-center rounded text-current/50 hover:bg-muted hover:text-current" aria-label="关闭">
                    <X className="size-4" />
                </SheetClose>
                <SheetTitle className="text-base font-semibold text-inherit">导航</SheetTitle>
            </SheetHeader>
            <nav aria-label="主导航" className="min-h-0 flex-1 space-y-1 overflow-y-auto p-6">
                {builtinNavItems.map(renderNavItem)}
                <SheetClose asChild>
                    <button
                        type="button"
                        onClick={openPluginsEntry}
                        className={cn("flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-3 text-left text-base text-inherit transition hover:bg-muted [&_svg]:size-5",
                            discoverStep === "discover" && !launchTarget && "bg-primary/10 font-medium ring-1 ring-primary/35")}
                    >
                        <Puzzle className="size-5" />
                        <span>插件</span>
                        {discoverStep === "discover" && !launchTarget ? <GuidePulseDot className="ml-auto" /> : null}
                    </button>
                </SheetClose>
                {pluginNavItems.map(renderNavItem)}
                <SheetClose asChild>
                    <Link to="/create/history" className="flex items-center gap-3 rounded-lg px-3 py-3 text-base hover:bg-muted">
                        <History className="size-5" />创作历史
                    </Link>
                </SheetClose>
            </nav>
        </SheetContent>
    </Sheet>;
}
