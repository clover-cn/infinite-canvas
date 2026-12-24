import { contribute, definePlugin } from "@infinite-canvas/plugin-sdk";
import { pages } from "@infinite-canvas/plugin-sdk/builtin";
import { stickerPage } from "./pages/studio";
import { setup } from "./setup";
import css from "./styles/studio.css?inline";

export default definePlugin({
    setup,
    css,
    contributions: [contribute(pages, { id: stickerPage.id, value: stickerPage })],
});
