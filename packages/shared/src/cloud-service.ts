import { z } from "zod";
import { audioReferenceModes, modelCapabilities } from "./models.js";

export const cloudPlatformSchema = z.enum(["web", "android", "harmony", "cli", "desktop"]);
export const releaseChannelSchema = z.enum(["stable", "preview"]);
export const releaseVersionSchema = z.string().regex(/^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/).transform((value) => value.replace(/^v/, ""));
const buildId = z.string().regex(/^[a-zA-Z0-9._-]+$/);
const versionCode = z.number().int().positive().safe();
const httpsUrl = z.string().url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
});
const releaseBase = { channel: releaseChannelSchema, version: releaseVersionSchema, changelog: z.string() };

export const cloudReleaseSchema = z.discriminatedUnion("platform", [
    z.object({ ...releaseBase, platform: z.literal("web"), buildId }).strict(),
    z.object({ ...releaseBase, platform: z.literal("android"), versionCode, apkUrl: httpsUrl, sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
    z.object({ ...releaseBase, platform: z.literal("harmony"), versionCode }).strict(),
    z.object({ ...releaseBase, platform: z.literal("cli"), downloadUrl: httpsUrl.optional() }).strict(),
    z.object({ ...releaseBase, platform: z.literal("desktop"), downloadUrl: httpsUrl.optional() }).strict(),
]);
export type CloudRelease = z.infer<typeof cloudReleaseSchema>;

export const CLOUD_ANNOUNCEMENT_PATH = "/v1/announcement";
export const cloudAnnouncementSchema = z.object({
    title: z.string().trim().min(1),
    content: z.string().trim().min(1),
}).strict();

export const cloudUsageSchema = z.object({
    platform: cloudPlatformSchema,
    version: releaseVersionSchema,
    dailyId: z.string().uuid(),
    cloudEnabled: z.boolean(),
    channel: releaseChannelSchema.optional(),
    buildId: buildId.optional(),
    versionCode: versionCode.optional(),
}).strict();

export const CLOUD_FEEDBACK_PATH = "/v1/feedback";
export const CLOUD_FEEDBACK_MAX_IMAGES = 4;
export const CLOUD_FEEDBACK_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const CLOUD_FEEDBACK_MAX_CONTENT_LENGTH = 2000;
export const CLOUD_FEEDBACK_MAX_CONTACT_LENGTH = 100;
export const CLOUD_FEEDBACK_IMAGE_MIME_TYPES = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
] as const;

const maxImageBase64Length = Math.ceil(CLOUD_FEEDBACK_MAX_IMAGE_BYTES / 3) * 4;

export const cloudFeedbackCategorySchema = z.enum(["bug", "feature", "other"]);
export type CloudFeedbackCategory = z.infer<typeof cloudFeedbackCategorySchema>;

export const cloudFeedbackStatusSchema = z.enum(["open", "in_progress", "resolved", "closed"]);
export type CloudFeedbackStatus = z.infer<typeof cloudFeedbackStatusSchema>;

export const cloudFeedbackImageInputSchema = z.object({
    name: z.string().trim().max(120).optional(),
    mimeType: z.enum(CLOUD_FEEDBACK_IMAGE_MIME_TYPES),
    dataBase64: z.string().min(1).max(maxImageBase64Length),
}).strict();
export type CloudFeedbackImageInput = z.infer<typeof cloudFeedbackImageInputSchema>;

const optionalShortText = (max = 128) => z.string().trim().max(max).optional();

export const cloudFeedbackDeviceSchema = z.object({
    platform: cloudPlatformSchema,
    appVersion: z.string().trim().min(1).max(64),
    releaseChannel: releaseChannelSchema.optional(),
    webBuildId: optionalShortText(128),
    versionCode: z.number().int().positive().safe().optional(),
    formFactor: z.enum(["web", "phone", "tablet"]).optional(),
    syncMode: z.enum(["none", "lan", "cloud"]).optional(),
    syncPhase: optionalShortText(32),
    userAgent: optionalShortText(512),
    browserPlatform: optionalShortText(128),
    osName: optionalShortText(64),
    osVersion: optionalShortText(128),
    osArch: optionalShortText(64),
    manufacturer: optionalShortText(128),
    brand: optionalShortText(128),
    model: optionalShortText(128),
    marketName: optionalShortText(128),
    deviceType: optionalShortText(64),
    apiLevel: z.number().int().positive().safe().optional(),
    abis: optionalShortText(160),
    nodeVersion: optionalShortText(64),
    electronVersion: optionalShortText(64),
    language: optionalShortText(64),
    timeZone: optionalShortText(64),
    screen: optionalShortText(32),
    viewport: optionalShortText(32),
    devicePixelRatio: z.number().positive().max(16).optional(),
    hardwareConcurrency: z.number().int().positive().max(1024).optional(),
    deviceMemoryGb: z.number().positive().max(4096).optional(),
    maxTouchPoints: z.number().int().min(0).max(256).optional(),
    online: z.boolean().optional(),
}).strict();
export type CloudFeedbackDeviceInfo = z.infer<typeof cloudFeedbackDeviceSchema>;

export const cloudFeedbackSubmitSchema = z.object({
    category: cloudFeedbackCategorySchema,
    content: z.string().trim().min(1).max(CLOUD_FEEDBACK_MAX_CONTENT_LENGTH),
    contact: z.string().trim().max(CLOUD_FEEDBACK_MAX_CONTACT_LENGTH).optional(),
    accountUsername: z.string().trim().max(64).optional(),
    platform: cloudPlatformSchema,
    appVersion: z.string().trim().min(1).max(64),
    deviceInfo: cloudFeedbackDeviceSchema,
    images: z.array(cloudFeedbackImageInputSchema).max(CLOUD_FEEDBACK_MAX_IMAGES).default([]),
}).strict();
export type CloudFeedbackSubmitInput = z.infer<typeof cloudFeedbackSubmitSchema>;

export const cloudFeedbackAdminUpdateSchema = z.object({
    status: cloudFeedbackStatusSchema,
    adminNote: z.string().trim().max(1000).optional(),
}).strict();
export type CloudFeedbackAdminUpdate = z.infer<typeof cloudFeedbackAdminUpdateSchema>;

export const CLOUD_CALL_SCRIPTS_PATH = "/v1/call-scripts";

const cloudCallScriptLogoDataUrl = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml|avif);base64,[A-Za-z0-9+/]+={0,2}$/;

const cloudCallScriptLogoSchema = z.string().trim().refine(
    (value) => value === "" || cloudCallScriptLogoDataUrl.test(value),
    { message: "图标仅支持 PNG、JPEG、GIF、WebP、SVG 或 AVIF 的 base64 data URL" },
).transform((value) => (value || undefined));

export const cloudCallScriptInputSchema = z.object({
    name: z.string().trim().min(1),
    description: z.string().default(""),
    capability: z.enum(modelCapabilities),
    audioReference: z.enum(audioReferenceModes).optional(),
    source: z.string().refine((value) => value.trim().length > 0, { message: "脚本源码不能为空" }),
    logo: cloudCallScriptLogoSchema.optional(),
    invertInDark: z.boolean().optional(),
}).strict();
export type CloudCallScriptInput = z.infer<typeof cloudCallScriptInputSchema>;

export const cloudCallScriptSchema = z.object({
    id: z.string().min(1),
    name: z.string().trim().min(1),
    description: z.string(),
    capability: z.enum(modelCapabilities),
    audioReference: z.enum(audioReferenceModes).optional(),
    source: z.string().min(1),
    logo: z.string().optional(),
    invertInDark: z.boolean().optional(),
    updatedAt: z.string(),
}).strict();
export type CloudCallScript = z.infer<typeof cloudCallScriptSchema>;

export function cloudUsageDay(date = new Date()) {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
