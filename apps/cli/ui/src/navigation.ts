import { FileText, Images, Maximize2, MessageSquare, Network } from "lucide-react";
import { getLanWorkspace } from "@infinite-canvas/workbench/services/lan-workspace";

export const navigationTools = [
    {
        slug: "canvas",
        label: "画布",
        icon: Maximize2,
    },
    {
        slug: "create",
        label: "创作",
        icon: MessageSquare,
    },
    {
        slug: "assets",
        label: "资产",
        icon: Images,
    },
    ...(getLanWorkspace().remote ? [] : [
        { slug: "prompts", label: "素材", icon: FileText },
        { slug: "lan", label: "局域网", icon: Network },
    ]),
] as const;
