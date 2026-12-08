import type { ReactNode } from "react";

export function AppTopBar({ actions }: { actions: ReactNode }) {
    return <header className="flex h-11 shrink-0 items-center justify-end border-b border-border bg-background/90 px-4 backdrop-blur-xl">
        <div className="flex shrink-0 items-center">{actions}</div>
    </header>;
}
