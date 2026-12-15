import { Stamp } from "lucide-react";
import type { PluginPage } from "@infinite-canvas/plugin-sdk";
import { ImageToolsWorkspace } from "../components/workspace";

export const studioPage: PluginPage = {
    id: "image-tools:studio",
    title: "图像工具",
    icon: <Stamp className="size-4" />,
    navigation: true,
    Content: () => <ImageToolsWorkspace mode="page" />,
};
