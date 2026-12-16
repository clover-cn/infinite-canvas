import { peerLabels, type PeerRoute } from "@infinite-canvas/shared/peer";
import { Cloud, Loader2, Network, Wifi } from "lucide-react";

const icons = { cloud: Cloud, direct: Network, lan: Wifi, negotiating: Loader2 };

/** 通道是否可用和最近一次内容走哪条路径是两个独立事实。 */
export function TransferPath({ label, route }: { label: string; route: PeerRoute }) {
    const Icon = icons[route];
    const color = route === "cloud"
        ? "bg-sky-500/10 text-sky-800 dark:text-sky-300"
        : route === "negotiating"
            ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
            : "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300";
    return (
        <span className="inline-flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">{label}</span>
            <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 font-medium ${color}`}>
                <Icon aria-hidden className={route === "negotiating" ? "size-3.5 motion-safe:animate-spin" : "size-3.5"} />
                {peerLabels[route]}
            </span>
        </span>
    );
}
