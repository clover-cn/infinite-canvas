import { contribute, definePlugin } from "@infinite-canvas/plugin-sdk";
import { pages } from "@infinite-canvas/plugin-sdk/builtin";
import { stickerPage } from "./pages/studio";
import css from "./styles/studio.css?inline";

export default definePlugin({
    css,
    contributions: [contribute(pages, { id: stickerPage.id, value: stickerPage })],
});
