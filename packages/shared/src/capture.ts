import type { CanvasNodeImage } from "./canvas/schema/canvas.js";

export type CaptureDevice = { id: string; name: string };
export type CaptureTarget = { clientId: string; projectId: string; captureSessionId: string; title: string };
export type CaptureTransfer = { transferId: string; captureSessionId: string; text: string; keys: string[] };
export type CaptureReceipt = { transferId: string; nodeIds: string[] };
export type CaptureResult = { id: string; projectId: string; nodeId: string; title: string; status: "success" | "partial" | "error";
    images: CanvasNodeImage[]; video?: string; createdAt: number };
export type CaptureSelection = { resultId: string; imageId: string };
