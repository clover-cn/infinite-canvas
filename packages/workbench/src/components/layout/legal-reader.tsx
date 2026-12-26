import { Dialog } from "radix-ui";
import { ChevronRight, X } from "lucide-react";
import { agreementVersion, legalDocuments, legalNotice, type LegalId } from "@infinite-canvas/shared/legal";

export function LegalReader({ id, row = false }: { id: LegalId; row?: boolean }) {
    const doc = legalDocuments[id];
    return <Dialog.Root>
        <Dialog.Trigger type="button" className={row
            ? "flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm hover:bg-accent"
            : "inline text-primary underline underline-offset-4 hover:opacity-80"}>
            {row ? <>{doc.title}<ChevronRight className="size-4 text-muted-foreground" /></> : "《" + doc.title + "》"}
        </Dialog.Trigger>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1500] bg-black/45" />
            <Dialog.Content className="fixed top-1/2 left-1/2 z-[1501] flex max-h-[85dvh] w-[min(640px,94vw)] -translate-1/2 flex-col overflow-hidden rounded-2xl border bg-popover text-popover-foreground shadow-xl">
                <header className="flex items-center justify-between gap-2 border-b px-5 py-3">
                    <Dialog.Title className="font-semibold">{doc.title}</Dialog.Title>
                    <Dialog.Close type="button" aria-label="关闭协议" className="rounded-lg p-2 hover:bg-accent"><X className="size-4" /></Dialog.Close>
                </header>
                <div tabIndex={0} className="space-y-5 overflow-y-auto overscroll-contain px-5 py-5 text-sm leading-7 wrap-anywhere sm:px-8">
                    <Dialog.Description className="text-xs leading-5 text-muted-foreground">星序画布 · {agreementVersion} · {legalNotice}</Dialog.Description>
                    {doc.sections.map(([heading, body]) => <section key={heading}><h3 className="font-semibold">{heading}</h3><p>{body}</p></section>)}
                </div>
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>;
}
