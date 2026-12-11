import { useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type ClipboardEvent, type DragEvent, type FormEvent } from "react";
import { ChevronDown, ChevronRight, ImagePlus, Loader2, MessageSquarePlus, Trash2, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import {
    CLOUD_FEEDBACK_IMAGE_MIME_TYPES,
    CLOUD_FEEDBACK_MAX_CONTACT_LENGTH,
    CLOUD_FEEDBACK_MAX_CONTENT_LENGTH,
    CLOUD_FEEDBACK_MAX_IMAGES,
    CLOUD_FEEDBACK_MAX_IMAGE_BYTES,
    type CloudFeedbackCategory,
    type CloudFeedbackDeviceInfo,
    type CloudFeedbackImageInput,
} from "@infinite-canvas/shared/cloud-service";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { collectFeedbackDeviceInfo, submitCloudFeedback } from "@workbench/services/cloud-service";
import { getLanSyncStatus, subscribeLanSyncStatus } from "@workbench/services/storage/lan-sync";

type AllowedMimeType = (typeof CLOUD_FEEDBACK_IMAGE_MIME_TYPES)[number];

type PendingImage = {
    id: string;
    file: File;
    mimeType: AllowedMimeType;
    previewUrl: string;
};

const CATEGORY_OPTIONS: { value: CloudFeedbackCategory; label: string }[] = [
    { value: "bug", label: "问题反馈" },
    { value: "feature", label: "功能建议" },
    { value: "other", label: "其他" },
];

const ACCEPTED_IMAGE_SET = new Set<string>(CLOUD_FEEDBACK_IMAGE_MIME_TYPES);
const IMAGE_ACCEPT_ATTR = CLOUD_FEEDBACK_IMAGE_MIME_TYPES.join(",");
const PLATFORM_LABELS: Record<string, string> = {
    web: "Web",
    desktop: "桌面版",
    cli: "CLI",
    android: "Android",
    harmony: "鸿蒙",
};

const DEVICE_INFO_FIELDS: [keyof CloudFeedbackDeviceInfo, string][] = [
    ["platform", "运行平台"],
    ["appVersion", "应用版本"],
    ["releaseChannel", "发行渠道"],
    ["webBuildId", "Web 构建标识"],
    ["versionCode", "版本代码"],
    ["formFactor", "设备形态"],
    ["osName", "操作系统"],
    ["osVersion", "系统版本"],
    ["osArch", "系统架构"],
    ["manufacturer", "厂商"],
    ["brand", "品牌"],
    ["marketName", "设备名称"],
    ["model", "设备型号"],
    ["apiLevel", "API 级别"],
    ["nodeVersion", "Node 版本"],
    ["electronVersion", "Electron 版本"],
    ["syncMode", "同步模式"],
    ["screen", "屏幕分辨率"],
    ["viewport", "视口尺寸"],
    ["devicePixelRatio", "像素比"],
    ["language", "系统语言"],
    ["timeZone", "时区"],
    ["userAgent", "User-Agent"],
];

function inferImageMimeType(file: File): AllowedMimeType | null {
    const normalized = file.type.trim().toLowerCase();
    if (normalized === "image/jpg") return "image/jpeg";
    if (ACCEPTED_IMAGE_SET.has(normalized)) return normalized as AllowedMimeType;
    const ext = file.name.split(".").pop()?.toLowerCase();
    if (ext === "png") return "image/png";
    if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
    if (ext === "gif") return "image/gif";
    if (ext === "webp") return "image/webp";
    if (ext === "avif") return "image/avif";
    return null;
}

function readFileAsBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = typeof reader.result === "string" ? reader.result : "";
            const comma = result.indexOf(",");
            if (comma < 0) reject(new Error("图片读取失败，请重新选择图片。"));
            else resolve(result.slice(comma + 1));
        };
        reader.onerror = () => reject(new Error("图片读取失败，请重新选择图片。"));
        reader.readAsDataURL(file);
    });
}

function formatImageSize(bytes: number) {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${bytes} B`;
}

function formatDeviceValue(key: keyof CloudFeedbackDeviceInfo, value: unknown) {
    if (key === "platform") return PLATFORM_LABELS[String(value)] ?? String(value);
    if (key === "formFactor") return { web: "桌面/网页", phone: "手机", tablet: "平板" }[String(value)] ?? String(value);
    if (key === "syncMode") return { none: "未启用", lan: "局域网同步", cloud: "云端协同" }[String(value)] ?? String(value);
    return String(value);
}

type FeedbackDialogProps = {
    className?: string;
    style?: CSSProperties;
    /** 外部受控开关状态，用于移动端收进「更多」菜单后在外层持久挂载弹窗。 */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** 隐藏触发按钮，仅保留弹窗本体。 */
    hideTrigger?: boolean;
};

export function FeedbackDialog({ className, style, open: controlledOpen, onOpenChange, hideTrigger = false }: FeedbackDialogProps) {
    const lanSync = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const fileInputId = useId();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const submitAbortRef = useRef<AbortController | null>(null);
    const imagesRef = useRef<PendingImage[]>([]);

    const [innerOpen, setInnerOpen] = useState(false);
    const open = controlledOpen ?? innerOpen;
    const [category, setCategory] = useState<CloudFeedbackCategory>("bug");
    const [content, setContent] = useState("");
    const [contact, setContact] = useState("");
    const [images, setImages] = useState<PendingImage[]>([]);
    const [deviceInfo, setDeviceInfo] = useState<CloudFeedbackDeviceInfo | null>(null);
    const [deviceExpanded, setDeviceExpanded] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState("");

    imagesRef.current = images;

    const changeOpen = (next: boolean) => {
        if (!next && submitting) return;
        if (controlledOpen === undefined) setInnerOpen(next);
        onOpenChange?.(next);
    };

    const clearImages = () => {
        for (const item of imagesRef.current) URL.revokeObjectURL(item.previewUrl);
        setImages([]);
    };

    useEffect(() => {
        if (!open) return;
        setError("");
        setDeviceInfo(collectFeedbackDeviceInfo());
    }, [open]);

    useEffect(() => () => {
        submitAbortRef.current?.abort();
        for (const item of imagesRef.current) URL.revokeObjectURL(item.previewUrl);
    }, []);

    const appendFiles = (incoming: FileList | File[]) => {
        const files = Array.from(incoming);
        if (!files.length) return;
        setError("");
        const remaining = CLOUD_FEEDBACK_MAX_IMAGES - images.length;
        if (remaining <= 0) {
            setError(`最多只能上传 ${CLOUD_FEEDBACK_MAX_IMAGES} 张图片。`);
            return;
        }
        const nextItems: PendingImage[] = [];
        let firstError = "";
        for (const file of files) {
            if (nextItems.length >= remaining) {
                firstError ||= `最多只能上传 ${CLOUD_FEEDBACK_MAX_IMAGES} 张图片，超出部分未添加。`;
                break;
            }
            const mimeType = inferImageMimeType(file);
            if (!mimeType) {
                firstError ||= `不支持的文件格式（${file.name || "图片"}），请使用 PNG、JPEG、GIF、WebP 或 AVIF。`;
                continue;
            }
            if (file.size <= 0) {
                firstError ||= `图片内容为空（${file.name || "未命名"}）。`;
                continue;
            }
            if (file.size > CLOUD_FEEDBACK_MAX_IMAGE_BYTES) {
                firstError ||= `图片「${file.name || "未命名"}」超过 5 MB 上限。`;
                continue;
            }
            nextItems.push({
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                file,
                mimeType,
                previewUrl: URL.createObjectURL(file),
            });
        }
        if (nextItems.length) setImages((prev) => [...prev, ...nextItems]);
        if (firstError) setError(firstError);
    };

    const removeImage = (id: string) => {
        setImages((prev) => {
            const target = prev.find((item) => item.id === id);
            if (target) URL.revokeObjectURL(target.previewUrl);
            return prev.filter((item) => item.id !== id);
        });
    };

    const handlePaste = (event: ClipboardEvent) => {
        if (submitting) return;
        const pastedFiles = Array.from(event.clipboardData?.items ?? [])
            .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
            .map((item) => item.getAsFile())
            .filter((file): file is File => Boolean(file));
        if (!pastedFiles.length) return;
        event.preventDefault();
        appendFiles(pastedFiles);
    };

    const handleDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        setDragging(false);
        if (submitting) return;
        if (event.dataTransfer?.files?.length) appendFiles(event.dataTransfer.files);
    };

    const submitFeedback = async () => {
        const trimmedContent = content.trim();
        if (!trimmedContent) {
            setError("请填写反馈内容。");
            return;
        }
        if (trimmedContent.length > CLOUD_FEEDBACK_MAX_CONTENT_LENGTH) {
            setError(`反馈内容不能超过 ${CLOUD_FEEDBACK_MAX_CONTENT_LENGTH} 字。`);
            return;
        }
        if (contact.trim().length > CLOUD_FEEDBACK_MAX_CONTACT_LENGTH) {
            setError(`联系方式不能超过 ${CLOUD_FEEDBACK_MAX_CONTACT_LENGTH} 字。`);
            return;
        }

        setSubmitting(true);
        setError("");
        const controller = new AbortController();
        submitAbortRef.current = controller;
        try {
            const encodedImages: CloudFeedbackImageInput[] = await Promise.all(
                images.map(async (item) => ({
                    name: item.file.name ? item.file.name.slice(0, 120) : undefined,
                    mimeType: item.mimeType,
                    dataBase64: await readFileAsBase64(item.file),
                })),
            );
            const latestDevice = deviceInfo ?? collectFeedbackDeviceInfo();
            await submitCloudFeedback({
                category,
                content: trimmedContent,
                contact: contact.trim() || undefined,
                images: encodedImages,
                deviceInfo: latestDevice,
            }, controller.signal);

            toast.success("感谢反馈，我们已收到你的意见。", workbenchMessageOptions.success);
            setCategory("bug");
            setContent("");
            setContact("");
            setDeviceExpanded(false);
            clearImages();
            if (controlledOpen === undefined) setInnerOpen(false);
            onOpenChange?.(false);
        } catch (reason) {
            if (controller.signal.aborted) return;
            setError(reason instanceof Error ? reason.message : "提交失败，请重试。");
        } finally {
            if (submitAbortRef.current === controller) submitAbortRef.current = null;
            setSubmitting(false);
        }
    };

    const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!submitting) void submitFeedback();
    };

    const deviceRows = deviceInfo
        ? DEVICE_INFO_FIELDS.filter(([key]) => deviceInfo[key] !== undefined && deviceInfo[key] !== "")
        : [];
    const deviceSummary = deviceInfo
        ? [
            PLATFORM_LABELS[deviceInfo.platform] ?? deviceInfo.platform,
            deviceInfo.osName ? `${deviceInfo.osName}${deviceInfo.osVersion ? ` ${deviceInfo.osVersion}` : ""}` : "",
            deviceInfo.marketName || deviceInfo.model || "",
            `v${deviceInfo.appVersion}`,
        ].filter(Boolean).join(" · ")
        : "";
    const accountUsername = lanSync.cloudAccount?.username;

    return <Dialog.Root open={open} onOpenChange={changeOpen}>
        {!hideTrigger && (
            <Dialog.Trigger asChild>
                <button
                    type="button"
                    className={className}
                    style={style}
                    aria-label="意见反馈"
                    title="意见反馈"
                >
                    <MessageSquarePlus className="size-4" />
                </button>
            </Dialog.Trigger>
        )}
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1000] bg-black/45" />
            <Dialog.Content
                onPaste={handlePaste}
                onEscapeKeyDown={(event) => { if (submitting) event.preventDefault(); }}
                onPointerDownOutside={(event) => { if (submitting) event.preventDefault(); }}
                className="workbench-dialog fixed left-1/2 top-1/2 z-[1000] flex max-h-[calc(100dvh_-_16px)] w-[calc(100%_-_16px)] max-w-[540px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-border bg-(--workbench-elevated-panel) text-(--workbench-elevated-text) shadow-xl outline-none"
            >
                <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border/70 px-5 py-4">
                    <div className="min-w-0">
                        <Dialog.Title className="text-base font-semibold leading-6">意见反馈</Dialog.Title>
                        <Dialog.Description className="mt-0.5 text-xs text-muted-foreground">
                            问题、建议或使用体验都可以直接告诉我们，系统会附带当前设备信息协助定位。
                        </Dialog.Description>
                    </div>
                    <Dialog.Close
                        aria-label="关闭"
                        disabled={submitting}
                        className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-accent-foreground disabled:cursor-not-allowed disabled:opacity-40"
                    >
                        <X aria-hidden className="size-4" />
                    </Dialog.Close>
                </header>

                <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
                    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
                        <div className="space-y-1.5">
                            <span className="text-xs font-medium text-muted-foreground">反馈类型</span>
                            <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="反馈类型">
                                {CATEGORY_OPTIONS.map((option) => {
                                    const active = category === option.value;
                                    return (
                                        <button
                                            key={option.value}
                                            type="button"
                                            role="radio"
                                            aria-checked={active}
                                            disabled={submitting}
                                            onClick={() => setCategory(option.value)}
                                            className={cn(
                                                "h-9 cursor-pointer rounded-lg border text-xs font-medium transition-colors",
                                                active
                                                    ? "border-primary bg-primary/10 text-foreground"
                                                    : "border-border bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground",
                                            )}
                                        >
                                            {option.label}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>

                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                                <label htmlFor="feedback-content-input" className="text-xs font-medium text-muted-foreground">
                                    反馈内容 <span className="text-destructive">*</span>
                                </label>
                                <span className="text-[11px] tabular-nums text-muted-foreground">
                                    {content.length} / {CLOUD_FEEDBACK_MAX_CONTENT_LENGTH}
                                </span>
                            </div>
                            <Textarea
                                id="feedback-content-input"
                                value={content}
                                maxLength={CLOUD_FEEDBACK_MAX_CONTENT_LENGTH}
                                rows={5}
                                disabled={submitting}
                                placeholder="请描述你遇到的问题、复现步骤或希望改进的地方（支持直接粘贴截图）"
                                onChange={(event) => {
                                    setContent(event.target.value);
                                    if (error) setError("");
                                }}
                                onKeyDown={(event) => {
                                    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !submitting) {
                                        event.preventDefault();
                                        void submitFeedback();
                                    }
                                }}
                                className="min-h-28 resize-y text-sm"
                            />
                        </div>

                        <div className="space-y-2">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-medium text-muted-foreground">
                                    上传图片（选填，最多 {CLOUD_FEEDBACK_MAX_IMAGES} 张，单张不超过 5 MB）
                                </span>
                                <span className="text-[11px] tabular-nums text-muted-foreground">
                                    {images.length} / {CLOUD_FEEDBACK_MAX_IMAGES}
                                </span>
                            </div>
                            <input
                                id={fileInputId}
                                ref={fileInputRef}
                                type="file"
                                accept={IMAGE_ACCEPT_ATTR}
                                multiple
                                disabled={submitting || images.length >= CLOUD_FEEDBACK_MAX_IMAGES}
                                className="hidden"
                                onChange={(event) => {
                                    if (event.target.files) appendFiles(event.target.files);
                                    event.target.value = "";
                                }}
                            />
                            <div
                                onDragOver={(event) => { event.preventDefault(); if (!submitting) setDragging(true); }}
                                onDragLeave={() => setDragging(false)}
                                onDrop={handleDrop}
                                className={cn(
                                    "rounded-lg border border-dashed p-3 transition-colors",
                                    dragging ? "border-primary bg-primary/5" : "border-border/80 bg-muted/20",
                                )}
                            >
                                {images.length > 0 && (
                                    <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                                        {images.map((item) => (
                                            <div key={item.id} className="group relative overflow-hidden rounded-md border border-border bg-muted/40">
                                                <img
                                                    src={item.previewUrl}
                                                    alt={item.file.name || "反馈截图"}
                                                    className="aspect-square w-full object-cover"
                                                />
                                                <button
                                                    type="button"
                                                    disabled={submitting}
                                                    aria-label={`移除图片 ${item.file.name || ""}`}
                                                    onClick={() => removeImage(item.id)}
                                                    className="absolute right-1 top-1 grid size-6 cursor-pointer place-items-center rounded-full bg-black/65 text-white transition hover:bg-black/85 disabled:opacity-40"
                                                >
                                                    <Trash2 className="size-3.5" />
                                                </button>
                                                <div className="truncate bg-black/55 px-1.5 py-0.5 text-[10px] text-white">
                                                    {formatImageSize(item.file.size)}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                                {images.length < CLOUD_FEEDBACK_MAX_IMAGES ? (
                                    <button
                                        type="button"
                                        disabled={submitting}
                                        onClick={() => fileInputRef.current?.click()}
                                        className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-md py-2 text-xs text-muted-foreground transition hover:bg-accent hover:text-accent-foreground disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                        <ImagePlus className="size-4" />
                                        <span>选择、拖拽或粘贴截图（PNG / JPEG / GIF / WebP / AVIF）</span>
                                    </button>
                                ) : null}
                            </div>
                        </div>

                        <div className="space-y-1.5">
                            <label htmlFor="feedback-contact-input" className="text-xs font-medium text-muted-foreground">
                                联系方式（选填）
                            </label>
                            <Input
                                id="feedback-contact-input"
                                value={contact}
                                maxLength={CLOUD_FEEDBACK_MAX_CONTACT_LENGTH}
                                disabled={submitting}
                                placeholder="邮箱、微信号或 QQ，方便需要时联系你"
                                onChange={(event) => setContact(event.target.value)}
                            />
                            {accountUsername ? (
                                <p className="text-[11px] text-muted-foreground">
                                    当前已登录云账号 <span className="font-medium text-foreground">{accountUsername}</span>，提交时将一并附带。
                                </p>
                            ) : null}
                        </div>

                        <div className="rounded-lg border border-border/80 bg-muted/25">
                            <button
                                type="button"
                                onClick={() => setDeviceExpanded((value) => !value)}
                                aria-expanded={deviceExpanded}
                                className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs text-muted-foreground transition hover:text-foreground"
                            >
                                <span className="min-w-0 truncate">
                                    将附带设备信息：{deviceSummary || "正在读取…"}
                                </span>
                                {deviceExpanded ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
                            </button>
                            {deviceExpanded && deviceRows.length > 0 && (
                                <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 border-t border-border/70 px-3 py-2.5 text-[11px] sm:grid-cols-2">
                                    {deviceRows.map(([key, label]) => (
                                        <div key={key} className={cn("min-w-0", key === "userAgent" && "sm:col-span-2")}>
                                            <dt className="text-muted-foreground">{label}</dt>
                                            <dd className="break-all font-mono text-foreground">
                                                {formatDeviceValue(key, deviceInfo?.[key])}
                                            </dd>
                                        </div>
                                    ))}
                                </dl>
                            )}
                        </div>

                        {error ? (
                            <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
                                {error}
                            </p>
                        ) : null}
                    </div>

                    <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border/70 px-5 py-3.5">
                        <Button type="button" variant="outline" disabled={submitting} onClick={() => changeOpen(false)}>
                            取消
                        </Button>
                        <Button type="submit" disabled={submitting || !content.trim()}>
                            {submitting ? <><Loader2 className="mr-1.5 size-4 animate-spin" />提交中…</> : "提交反馈"}
                        </Button>
                    </footer>
                </form>
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>;
}
