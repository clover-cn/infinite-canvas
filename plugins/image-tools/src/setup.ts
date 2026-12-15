import type { PluginContext } from "@infinite-canvas/plugin-sdk";
import { pages } from "@infinite-canvas/plugin-sdk/builtin";
import {
    getImageToolsSettings,
    initImageToolsState,
    resetImageToolsState,
    subscribeImageToolsSettings,
} from "./lib/state";
import { studioPage } from "./pages/studio";

export async function setup(ctx: PluginContext) {
    await initImageToolsState(ctx);
    let releasePage: (() => void) | undefined;

    const syncSidebarPage = () => {
        if (ctx.signal.aborted) return;
        const show = getImageToolsSettings().showInSidebar;
        if (show && !releasePage) {
            releasePage = ctx.extensions.contribute(pages, { id: studioPage.id, value: studioPage });
        } else if (!show && releasePage) {
            releasePage();
            releasePage = undefined;
        }
    };

    syncSidebarPage();
    const unsubscribe = subscribeImageToolsSettings(syncSidebarPage);

    return () => {
        unsubscribe();
        releasePage?.();
        releasePage = undefined;
        resetImageToolsState();
    };
}
