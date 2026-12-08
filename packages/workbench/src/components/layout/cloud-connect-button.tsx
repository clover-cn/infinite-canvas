import { useState, type ComponentProps } from "react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";

/** 确认绑定到打开弹窗时展示的清理代际，而不是点击确认时的最新代际。 */
export function CloudConnectButton({ resetGeneration = 0, onConnect, children, ...props }:
    Omit<ComponentProps<typeof Button>, "onClick"> & { resetGeneration?: number; onConnect: (generation: number) => void }) {
    const [confirmation, setConfirmation] = useState<number | null>(null);
    return <>
        <Button {...props} onClick={() => resetGeneration > 0 ? setConfirmation(resetGeneration) : onConnect(0)}>
            {children}
        </Button>
        <Dialog.Root open={confirmation !== null} onOpenChange={(open) => { if (!open) setConfirmation(null); }}>
            <Dialog.Portal>
                <Dialog.Overlay className="fixed inset-0 z-[1210] bg-black/45" />
                <Dialog.Content className="fixed left-1/2 top-1/2 z-[1210] w-[min(400px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 space-y-3 rounded-xl border bg-popover p-4 text-popover-foreground shadow-xl">
                    <Dialog.Title className="text-sm font-semibold">允许重新上传本机内容？</Dialog.Title>
                    <Dialog.Description className="text-sm text-muted-foreground">这个工作区的云端副本已被清理。重新连接后，本机保留的画布和素材可能再次上传。取消不会删除本机内容。</Dialog.Description>
                    <div className="flex justify-end gap-2">
                        <Dialog.Close asChild><Button type="button" variant="outline" size="sm">取消</Button></Dialog.Close>
                        <Button type="button" size="sm" disabled={props.disabled} onClick={() => {
                            const expected = confirmation;
                            setConfirmation(null);
                            if (expected !== null) onConnect(expected);
                        }}>确认重新连接</Button>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    </>;
}
