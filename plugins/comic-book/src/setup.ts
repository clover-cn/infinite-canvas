import type { PluginContext } from "@infinite-canvas/plugin-sdk";
import { createStudio } from "./lib/studio";

export let studio: ReturnType<typeof createStudio>;

export function setup(ctx: PluginContext) {
    studio = createStudio(ctx);
    void studio.load();
    return studio.dispose;
}
