import { contribute, definePlugin } from "@infinite-canvas/plugin-sdk";
import { menus, nodeTools, settings } from "@infinite-canvas/plugin-sdk/builtin";
import { canvasModalHostMenu } from "./menus/canvas-modal";
import { imageToolsNodeTool } from "./nodeTools/extract";
import { imageToolsSettings } from "./settings/settings";
import { setup } from "./setup";
import "./styles/image-tools.css";

export default definePlugin({
    setup,
    contributions: [
        contribute(nodeTools, { id: "image-tools:extract", value: imageToolsNodeTool }),
        contribute(menus, { id: canvasModalHostMenu.id, value: canvasModalHostMenu }),
        contribute(settings, { id: imageToolsSettings.id, value: imageToolsSettings }),
    ],
});
