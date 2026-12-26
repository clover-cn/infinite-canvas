import { useEffect, useState } from "react";
import { Puzzle } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import type { PluginLayoutProps } from "@infinite-canvas/plugin-sdk";
import { MobileNavDrawer } from "@workbench/components/layout/mobile-nav-drawer";
import { GuideBubblePopover, GuidePulseDot } from "@workbench/components/plugins/plugin-guide";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { usePluginGuideStore } from "@workbench/stores/use-plugin-guide-store";

export function AppTopNav({ items, brand, actions }: Pick<PluginLayoutProps, "items" | "brand" | "actions">) {
    const navigate = useNavigate();
    const discoverStep = usePluginGuideStore((state) => state.discoverStep);
    const launchTarget = usePluginGuideStore((state) => state.launchTarget);
    const openPluginsEntry = usePluginGuideStore((state) => state.openPluginsEntry);
    const dismissDiscover = usePluginGuideStore((state) => state.dismissDiscover);
    const clearLaunchTarget = usePluginGuideStore((state) => state.clearLaunchTarget);
    const isConfigOpen = useConfigStore((state) => state.isConfigOpen);
    const [showDesktopNav, setShowDesktopNav] = useState(() => (
        typeof window !== "undefined" && typeof window.matchMedia === "function"
            ? window.matchMedia("(min-width: 48rem)").matches
            : false
    ));

    useEffect(() => {
        if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
        const query = window.matchMedia("(min-width: 48rem)");
        const update = () => setShowDesktopNav(query.matches);
        update();
        query.addEventListener("change", update);
        return () => query.removeEventListener("change", update);
    }, []);

    const renderNavItem = (item: PluginLayoutProps["items"][number]) => {
        const isLaunchTarget = showDesktopNav && !isConfigOpen && launchTarget?.kind === "page" && launchTarget.pageId === item.id;
        const link = <Link key={item.id} to={item.to} aria-current={item.active ? "page" : undefined}
            onClick={isLaunchTarget ? clearLaunchTarget : undefined}
            className={cn("inline-flex shrink-0 items-center gap-2 whitespace-nowrap border-b text-sm [&_svg]:size-4",
                item.active ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                isLaunchTarget && "border-primary font-medium text-foreground")}>
            {item.label}
            {isLaunchTarget ? <GuidePulseDot /> : null}
        </Link>;
        if (!isLaunchTarget) return link;
        return <GuideBubblePopover
            key={item.id}
            open
            side="bottom"
            badge="新插件已就绪"
            title={`点这里打开「${launchTarget.pageTitle}」`}
            description="新安装的页面插件会自动出现在导航栏，点这里立即打开。"
            actionLabel="立即打开"
            dismissLabel="知道了"
            onAction={() => {
                clearLaunchTarget();
                navigate(item.to);
            }}
            onDismiss={clearLaunchTarget}
        >{link}</GuideBubblePopover>;
    };
    const firstPluginIndex = items.findIndex((item) => item.to.startsWith("/extensions/"));
    const builtinNavItems = firstPluginIndex === -1 ? items : items.slice(0, firstPluginIndex);
    const pluginNavItems = firstPluginIndex === -1 ? [] : items.slice(firstPluginIndex);
    const showDiscover = showDesktopNav && !isConfigOpen && !launchTarget && discoverStep === "discover";

    return <header className="sticky top-0 z-20 shrink-0 border-b border-border bg-background/90 backdrop-blur-xl">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-2 px-3 sm:gap-5 sm:px-6">
            {brand}
            {items.length > 0 && <MobileNavDrawer items={items} />}
            <nav aria-label="主导航" className="hide-scrollbar hidden h-full min-w-0 flex-1 items-stretch gap-6 overflow-x-auto md:flex">
                {builtinNavItems.map(renderNavItem)}
                <div role="separator" className="my-4 w-px shrink-0 bg-border" />
                {pluginNavItems.map(renderNavItem)}
                <div className="flex shrink-0 items-center">
                    <GuideBubblePopover
                        open={showDiscover}
                        side="bottom"
                        badge="发现插件"
                        title="按需开启插件，解锁更多玩法"
                        description="绘本、表情包工厂、全景图等扩展都在插件页中，点击即可浏览并开启。"
                        actionLabel="去看看插件"
                        onAction={() => openPluginsEntry("install")}
                        onDismiss={dismissDiscover}
                    >
                        <button
                            type="button"
                            aria-label="管理插件"
                            title="管理插件"
                            onClick={() => openPluginsEntry(pluginNavItems.length ? undefined : "install")}
                            className={cn("relative inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-dashed border-border/80 px-2.5 text-xs text-muted-foreground transition-colors hover:border-foreground/25 hover:bg-foreground/[0.045] hover:text-foreground",
                                showDiscover && "border-primary/40 bg-primary/10 font-medium text-foreground")}
                        >
                            <Puzzle className="size-3.5" />
                            <span>{pluginNavItems.length ? "管理插件" : "探索插件"}</span>
                            {showDiscover ? <GuidePulseDot /> : null}
                        </button>
                    </GuideBubblePopover>
                </div>
            </nav>
            <div className="hide-scrollbar ml-auto flex min-w-0 items-center overflow-x-auto">{actions}</div>
        </div>
    </header>;
}
