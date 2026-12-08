import { z } from "zod";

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
}).strict();

export function cloudUsageDay(date = new Date()) {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
