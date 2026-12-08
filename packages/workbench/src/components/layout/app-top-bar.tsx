import type { ReactNode } from "react";
import { AppAnnouncement } from "./app-announcement";

export function AppTopBar({ actions }: { actions: ReactNode }) {
    return <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border bg-background/90 px-4 backdrop-blur-xl">
        <div className="flex min-w-0 flex-1 justify-center">
            <AppAnnouncement className="flex min-w-0 max-w-md" />
        </div>
        <div className="flex shrink-0 items-center">{actions}</div>
    </header>;
}
