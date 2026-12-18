import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Express, Request, Response } from "express";
import type { FsStorage } from "../storage/fs-storage.js";
import { sendAsset } from "./storage.js";

const DEFAULT_PROXY_LONG_SIDE = 720;
const DEFAULT_PROXY_FPS = 30;
const DEFAULT_PROXY_GOP = 15;
const DEFAULT_PROXY_BITRATE = "2500k";
const MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
const EXPORT_DISK_RESERVE_BYTES = 200 * 1024 * 1024;
const SAFE_CACHE_NAME = /^[a-zA-Z0-9._-]{1,128}$/;

type VideoEncoderInfo = { ffmpegPath: string; ffprobePath: string; encoder: string; hardware: boolean } | null;

type ExportJob = {
    id: string;
    status: "running" | "completed" | "failed" | "cancelled";
    progress: number;
    stage: string;
    message: string;
    outputKey: string | null;
    outputBytes: number;
    durationMs: number;
    width: number;
    height: number;
    error: string | null;
    process?: ChildProcess;
    tempFiles: string[];
    cancelled: boolean;
};

type ExportVideoClip = {
    storageKey: string;
    trimStartMs: number;
    trimEndMs: number;
    volume?: number;
    muted?: boolean;
};

type ExportAudioClip = {
    storageKey: string;
    startMs: number;
    trimStartMs: number;
    trimEndMs: number;
    volume?: number;
    fadeInMs?: number;
    fadeOutMs?: number;
};

type ExportSubtitleOverlay = {
    startMs: number;
    endMs: number;
    x: number;
    y: number;
    widthPx?: number;
    heightPx?: number;
    pngBase64: string;
};

type ExportTransition = {
    type: "crossfade" | "fade_black" | "slide_left" | "slide_right";
    durationMs: number;
};

let cachedToolchain: Promise<VideoEncoderInfo> | null = null;

function resolveBundledBinary(name: "ffmpeg" | "ffprobe") {
    const ext = process.platform === "win32" ? ".exe" : "";
    const envPath = name === "ffmpeg" ? process.env.CANVAS_FFMPEG_PATH : process.env.CANVAS_FFPROBE_PATH;
    if (envPath && existsSync(envPath)) return envPath;
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const candidates = [
        resourcesPath ? path.join(resourcesPath, "ffmpeg", `${name}${ext}`) : "",
        path.join(process.cwd(), "ffmpeg", `${name}${ext}`),
    ].filter(Boolean);
    for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
    }
    return `${name}${ext}`;
}

function runCommand(command: string, args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += String(chunk); });
        child.stderr.on("data", (chunk) => { stderr += String(chunk); });
        const abort = () => { child.kill("SIGKILL"); reject(new Error("任务已取消")); };
        signal?.addEventListener("abort", abort, { once: true });
        child.once("error", (err) => { signal?.removeEventListener("abort", abort); reject(err); });
        child.once("close", (code) => {
            signal?.removeEventListener("abort", abort);
            if (code === 0) resolve({ stdout, stderr });
            else reject(new Error(stderr.trim().split(/\r?\n/).slice(-3).join(" ") || `媒体处理退出码 ${code}`));
        });
    });
}

/** 探测本地可用的 FFmpeg 与优先硬件编码器（LGPL 优先调用系统硬编）。 */
async function detectToolchain(): Promise<VideoEncoderInfo> {
    const ffmpegPath = resolveBundledBinary("ffmpeg");
    const ffprobePath = resolveBundledBinary("ffprobe");
    try {
        const { stdout } = await runCommand(ffmpegPath, ["-hide_banner", "-encoders"]);
        const preferred = process.platform === "darwin"
            ? ["h264_videotoolbox", "libopenh264", "libx264"]
            : process.platform === "win32"
                ? ["h264_nvenc", "h264_qsv", "h264_mf", "libopenh264", "libx264"]
                : ["h264_nvenc", "h264_vaapi", "libopenh264", "libx264"];
        const matched = preferred.find((name) => new RegExp(`\\b${name}\\b`).test(stdout)) ?? "mpeg4";
        const hardware = ["h264_videotoolbox", "h264_nvenc", "h264_qsv", "h264_mf", "h264_vaapi"].includes(matched);
        return { ffmpegPath, ffprobePath, encoder: matched, hardware };
    } catch {
        return null;
    }
}

function getToolchain() {
    cachedToolchain ??= detectToolchain();
    return cachedToolchain;
}

function shortHash(value: string) {
    return createHash("sha256").update(value).digest("hex").slice(0, 20);
}

function makeEven(n: number) {
    return Math.max(2, Math.round(n) & ~1);
}

function fitLongSideEven(width: number, height: number, maxLongSide: number): [number, number] {
    const longSide = Math.max(width, height);
    if (longSide <= maxLongSide) return [makeEven(width), makeEven(height)];
    const scale = maxLongSide / longSide;
    return [makeEven(width * scale), makeEven(height * scale)];
}

function formatMb(bytes: number) {
    return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

function xfadeName(type: ExportTransition["type"]) {
    if (type === "fade_black") return "fadeblack";
    if (type === "slide_left") return "slideleft";
    if (type === "slide_right") return "slideright";
    return "fade";
}

function parseFrameRate(raw?: string) {
    if (!raw) return 30;
    const [num, den] = raw.split("/").map(Number);
    if (num > 0 && den > 0) return Math.min(120, Math.max(1, num / den));
    return Number(raw) > 0 ? Number(raw) : 30;
}

async function probeWithFfprobe(ffprobePath: string, filePath: string, mimeType: string, bytes: number) {
    const { stdout } = await runCommand(ffprobePath, [
        "-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
        format?: { duration?: string; bit_rate?: string };
        streams?: Array<{
            codec_type?: string; codec_name?: string; width?: number; height?: number;
            avg_frame_rate?: string; r_frame_rate?: string; sample_rate?: string; channels?: number;
            color_transfer?: string; tags?: { rotate?: string };
            side_data_list?: Array<{ rotation?: number }>;
        }>;
    };
    const streams = parsed.streams ?? [];
    const video = streams.find((s) => s.codec_type === "video");
    const audio = streams.find((s) => s.codec_type === "audio");
    const rotateTag = Number(video?.tags?.rotate ?? video?.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation ?? 0);
    const rotation = ((rotateTag % 360) + 360) % 360;
    const rawW = video?.width ?? 0;
    const rawH = video?.height ?? 0;
    const width = rotation === 90 || rotation === 270 ? rawH : rawW;
    const height = rotation === 90 || rotation === 270 ? rawW : rawH;
    const durationMs = Math.round((Number(parsed.format?.duration ?? 0) || 0) * 1000);
    const isHdr = ["smpte2084", "arib-std-b67"].includes((video?.color_transfer ?? "").toLowerCase());
    return {
        width,
        height,
        durationMs,
        fps: parseFrameRate(video?.avg_frame_rate || video?.r_frame_rate),
        bitrate: Number(parsed.format?.bit_rate ?? 0) || 0,
        rotation,
        hasVideo: Boolean(video),
        hasAudio: Boolean(audio),
        audioSampleRate: Number(audio?.sample_rate ?? 0) || 0,
        audioChannels: audio?.channels ?? 0,
        videoCodec: video?.codec_name ?? "",
        isHdr,
        mimeType,
        bytes,
    };
}

export function mountVideoEditor(app: Express, storage: FsStorage) {
    const cacheDir = path.join(storage.directory, "cache", "video-edit");
    const jobs = new Map<string, ExportJob>();

    async function ensureCacheDir() {
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    }

    async function listCacheEntries() {
        await ensureCacheDir();
        const names = await readdir(cacheDir).catch(() => [] as string[]);
        const rows: Array<{ name: string; filePath: string; bytes: number; mtimeMs: number }> = [];
        for (const name of names) {
            if (name.endsWith(".part") || name.endsWith(".tmp")) continue;
            const filePath = path.join(cacheDir, name);
            const info = await stat(filePath).catch(() => null);
            if (info?.isFile()) rows.push({ name, filePath, bytes: info.size, mtimeMs: info.mtimeMs });
        }
        return rows;
    }

    async function enforceCacheBudget(preserve: string[] = []) {
        const keep = new Set(preserve);
        const rows = (await listCacheEntries()).sort((a, b) => a.mtimeMs - b.mtimeMs);
        let total = rows.reduce((sum, item) => sum + item.bytes, 0);
        for (const row of rows) {
            if (total <= MAX_CACHE_BYTES) break;
            if (keep.has(row.name)) continue;
            await rm(row.filePath, { force: true });
            total -= row.bytes;
        }
    }

    async function readDiskFreeBytes() {
        try {
            const info = await statfs(storage.directory);
            return info.bavail * info.bsize;
        } catch {
            return 0;
        }
    }

    async function requireToolchain() {
        const tc = await getToolchain();
        if (!tc) throw new Error("未检测到本地 FFmpeg 媒体处理组件，请确认桌面安装包完整或在系统中安装 FFmpeg。");
        return tc;
    }

    function sendError(res: Response, error: unknown, status = 400) {
        const message = error instanceof Error ? error.message : "视频处理失败";
        res.status(status).json({ ok: false, error: message });
    }

    app.get("/api/video-editor/capabilities", async (_req, res) => {
        const tc = await getToolchain();
        const availableDiskBytes = await readDiskFreeBytes();
        res.json({
            platform: "desktop",
            engine: tc ? `ffmpeg:${tc.encoder}` : "unavailable",
            available: Boolean(tc),
            supports1080p: Boolean(tc),
            supports4k: Boolean(tc),
            supportsNativePicker: false,
            supportsProxy: Boolean(tc),
            supportsTransitionPrerender: Boolean(tc),
            supportsBenchmark: Boolean(tc),
            availableDiskBytes,
            reason: tc ? null : "未检测到可用的 FFmpeg 组件。Electron 桌面端请使用内置媒体包，CLI 模式请将 ffmpeg 加入系统 PATH。",
        });
    });

    app.post("/api/video-editor/probe", async (req, res) => {
        try {
            const tc = await requireToolchain();
            const key = String(req.body?.storageKey ?? "");
            const asset = await storage.resolveAssetPath("media", key);
            if (!asset) throw new Error("找不到原始媒体文件，请确认素材已保存到本地工作区。");
            res.json(await probeWithFfprobe(tc.ffprobePath, asset.filePath, asset.mime, asset.bytes));
        } catch (error) {
            sendError(res, error);
        }
    });

    app.post("/api/video-editor/proxy", async (req, res) => {
        try {
            const tc = await requireToolchain();
            await ensureCacheDir();
            const key = String(req.body?.storageKey ?? "");
            const maxLongSide = Number(req.body?.maxLongSide) || DEFAULT_PROXY_LONG_SIDE;
            const fps = Number(req.body?.fps) || DEFAULT_PROXY_FPS;
            const asset = await storage.resolveAssetPath("media", key);
            if (!asset) throw new Error("找不到需要生成代理的原始素材。");
            const probe = await probeWithFfprobe(tc.ffprobePath, asset.filePath, asset.mime, asset.bytes);
            const [targetW, targetH] = fitLongSideEven(Math.max(2, probe.width || 1280), Math.max(2, probe.height || 720), maxLongSide);
            const cacheFile = `proxy_${shortHash(key)}_${targetW}x${targetH}_${fps}.mp4`;
            const targetPath = path.join(cacheDir, cacheFile);
            const existing = await stat(targetPath).catch(() => null);
            if (existing?.isFile() && existing.size > 0) {
                return void res.json({
                    proxyUrl: `/api/video-editor/cache/${encodeURIComponent(cacheFile)}`,
                    cacheFile, width: targetW, height: targetH, bytes: existing.size, cached: true, elapsedMs: 0,
                });
            }
            const startedAt = Date.now();
            const tempPath = `${targetPath}.part`;
            const filters = [`scale=${targetW}:${targetH}:flags=fast_bilinear`, `fps=${fps}`, "format=yuv420p"];
            const args = [
                "-y", "-i", asset.filePath,
                "-vf", filters.join(","),
                "-c:v", tc.encoder, "-b:v", DEFAULT_PROXY_BITRATE,
                "-g", String(DEFAULT_PROXY_GOP), "-keyint_min", String(DEFAULT_PROXY_GOP),
                "-bf", "0", "-movflags", "+faststart",
                "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
                tempPath,
            ];
            try {
                await runCommand(tc.ffmpegPath, args);
                await rename(tempPath, targetPath);
            } catch (err) {
                await rm(tempPath, { force: true });
                throw err;
            }
            const finalStat = await stat(targetPath);
            await enforceCacheBudget([cacheFile]);
            res.json({
                proxyUrl: `/api/video-editor/cache/${encodeURIComponent(cacheFile)}`,
                cacheFile, width: targetW, height: targetH, bytes: finalStat.size, cached: false, elapsedMs: Date.now() - startedAt,
            });
        } catch (error) {
            sendError(res, error);
        }
    });

    app.post("/api/video-editor/thumbnails", async (req, res) => {
        try {
            const tc = await requireToolchain();
            await ensureCacheDir();
            const key = String(req.body?.storageKey ?? "");
            const asset = await storage.resolveAssetPath("media", key);
            if (!asset) throw new Error("找不到需要抽帧的原始素材。");
            const probe = await probeWithFfprobe(tc.ffprobePath, asset.filePath, asset.mime, asset.bytes);
            const durationMs = Math.max(1000, probe.durationMs || 1000);
            const intervalMs = Math.max(500, Number(req.body?.intervalMs) || (durationMs > 300_000 ? 3000 : 1000));
            const thumbW = Math.min(320, Math.max(64, Number(req.body?.width) || 160));
            const prefix = `thumb2_${shortHash(key)}_${intervalMs}_${thumbW}`;
            const startedAt = Date.now();
            const frames: Array<{ timeMs: number; url: string; cacheFile: string }> = [];
            const existingNames = new Set((await listCacheEntries()).map((r) => r.name));
            const pattern = path.join(cacheDir, `${prefix}_%05d.jpg`);
            if (![...existingNames].some((name) => name.startsWith(`${prefix}_`))) {
                const fpsExpr = (1000 / intervalMs).toFixed(4);
                await runCommand(tc.ffmpegPath, [
                    "-y", "-i", asset.filePath,
                    // 显式从 0s 向下对齐抽帧，避免 FFmpeg fps 滤镜默认半个周期（0.5s~1.5s）偏移。
                    "-vf", `fps=${fpsExpr}:start_time=0:round=down,scale=${thumbW}:-2`,
                    "-q:v", "6", pattern,
                ]);
            }
            const generated = (await listCacheEntries())
                .filter((r) => r.name.startsWith(`${prefix}_`) && r.name.endsWith(".jpg"))
                .sort((a, b) => a.name.localeCompare(b.name));
            generated.forEach((entry, idx) => {
                frames.push({
                    timeMs: Math.min(durationMs, idx * intervalMs),
                    url: `/api/video-editor/cache/${encodeURIComponent(entry.name)}`,
                    cacheFile: entry.name,
                });
            });
            await enforceCacheBudget();
            res.json({ intervalMs, frames, elapsedMs: Date.now() - startedAt });
        } catch (error) {
            sendError(res, error);
        }
    });

    app.post("/api/video-editor/waveform", async (req, res) => {
        try {
            const tc = await requireToolchain();
            await ensureCacheDir();
            const key = String(req.body?.storageKey ?? "");
            const bucketMs = Math.min(500, Math.max(50, Number(req.body?.bucketMs) || 100));
            const asset = await storage.resolveAssetPath("media", key);
            if (!asset) throw new Error("找不到需要提取波形的原始素材。");
            const cacheFile = `wave_${shortHash(key)}_${bucketMs}.json`;
            const targetPath = path.join(cacheDir, cacheFile);
            const cached = await stat(targetPath).catch(() => null);
            if (cached?.isFile() && cached.size > 0) {
                const content = await (await open(targetPath, "r")).readFile("utf8");
                return void res.json(JSON.parse(content));
            }
            // 解码为 8kHz 单声道 16-bit PCM 流，快速计算每 100ms 峰值。
            const sampleRate = 8000;
            const samplesPerBucket = Math.max(1, Math.round((sampleRate * bucketMs) / 1000));
            const peaks = await new Promise<number[]>((resolve) => {
                const child = spawn(tc.ffmpegPath, [
                    "-v", "error", "-i", asset.filePath, "-vn", "-ac", "1", "-ar", String(sampleRate), "-f", "s16le", "pipe:1",
                ], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
                const result: number[] = [];
                let count = 0;
                let maxAmp = 0;
                let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
                child.stdout.on("data", (chunk: Buffer) => {
                    const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
                    const usable = data.length - (data.length % 2);
                    for (let i = 0; i < usable; i += 2) {
                        const amp = Math.abs(data.readInt16LE(i));
                        if (amp > maxAmp) maxAmp = amp;
                        count += 1;
                        if (count >= samplesPerBucket) {
                            result.push(Math.round((maxAmp / 32768) * 1000) / 1000);
                            count = 0;
                            maxAmp = 0;
                        }
                    }
                    carry = data.subarray(usable);
                });
                child.once("close", () => {
                    if (count > 0) result.push(Math.round((maxAmp / 32768) * 1000) / 1000);
                    resolve(result);
                });
                child.once("error", () => resolve([]));
            });
            const payload = { bucketMs, peaks, cacheFile };
            await writeFile(targetPath, JSON.stringify(payload), "utf8");
            await enforceCacheBudget([cacheFile]);
            res.json(payload);
        } catch (error) {
            sendError(res, error);
        }
    });

    app.post("/api/video-editor/prerender-transition", async (req, res) => {
        try {
            const tc = await requireToolchain();
            await ensureCacheDir();
            const fromKey = String(req.body?.fromStorageKey ?? "");
            const toKey = String(req.body?.toStorageKey ?? "");
            const fromStartMs = Math.max(0, Number(req.body?.fromStartMs) || 0);
            const fromEndMs = Math.max(fromStartMs + 100, Number(req.body?.fromEndMs) || 1000);
            const toStartMs = Math.max(0, Number(req.body?.toStartMs) || 0);
            const toEndMs = Math.max(toStartMs + 100, Number(req.body?.toEndMs) || 1000);
            const type = (req.body?.type ?? "crossfade") as ExportTransition["type"];
            const durationMs = Math.max(100, Number(req.body?.durationMs) || 500);
            const width = makeEven(Number(req.body?.width) || 720);
            const height = makeEven(Number(req.body?.height) || 406);
            const fromAsset = await storage.resolveAssetPath("media", fromKey);
            const toAsset = await storage.resolveAssetPath("media", toKey);
            if (!fromAsset || !toAsset) throw new Error("找不到转场关联的原始素材。");
            const cacheFile = `tr_${shortHash(`${fromKey}:${fromStartMs}-${fromEndMs}|${toKey}:${toStartMs}-${toEndMs}|${type}|${durationMs}|${width}x${height}`)}.mp4`;
            const targetPath = path.join(cacheDir, cacheFile);
            const existing = await stat(targetPath).catch(() => null);
            if (existing?.isFile() && existing.size > 0) {
                return void res.json({ url: `/api/video-editor/cache/${encodeURIComponent(cacheFile)}`, cacheFile, cached: true });
            }
            const firstDurSec = (fromEndMs - fromStartMs) / 1000;
            const secondDurSec = (toEndMs - toStartMs) / 1000;
            const transSec = Math.min(durationMs / 1000, firstDurSec * 0.8, secondDurSec * 0.8);
            const offsetSec = Math.max(0, firstDurSec - transSec);
            const tempPath = `${targetPath}.part`;
            const filter = [
                `[0:v]trim=start=${(fromStartMs / 1000).toFixed(3)}:end=${(fromEndMs / 1000).toFixed(3)},setpts=PTS-STARTPTS,fps=${DEFAULT_PROXY_FPS},scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p[v0]`,
                `[1:v]trim=start=${(toStartMs / 1000).toFixed(3)}:end=${(toEndMs / 1000).toFixed(3)},setpts=PTS-STARTPTS,fps=${DEFAULT_PROXY_FPS},scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p[v1]`,
                `[v0][v1]xfade=transition=${xfadeName(type)}:duration=${transSec.toFixed(3)}:offset=${offsetSec.toFixed(3)}[vout]`,
            ].join(";");
            try {
                await runCommand(tc.ffmpegPath, [
                    "-y", "-i", fromAsset.filePath, "-i", toAsset.filePath,
                    "-filter_complex", filter, "-map", "[vout]",
                    "-c:v", tc.encoder, "-b:v", DEFAULT_PROXY_BITRATE, "-g", String(DEFAULT_PROXY_GOP), "-an", "-movflags", "+faststart",
                    tempPath,
                ]);
                await rename(tempPath, targetPath);
            } catch (err) {
                await rm(tempPath, { force: true });
                throw err;
            }
            await enforceCacheBudget([cacheFile]);
            res.json({ url: `/api/video-editor/cache/${encodeURIComponent(cacheFile)}`, cacheFile, cached: false });
        } catch (error) {
            sendError(res, error);
        }
    });

    app.post("/api/video-editor/export", async (req, res) => {
        try {
            const tc = await requireToolchain();
            await ensureCacheDir();
            const clientId = String(req.headers["x-canvas-client-id"] ?? "local-video-editor");
            const width = makeEven(Number(req.body?.width) || 1920);
            const height = makeEven(Number(req.body?.height) || 1080);
            const fps = Math.min(60, Math.max(24, Number(req.body?.fps) || 30));
            const fitMode = req.body?.fitMode === "cover" ? "cover" : "contain";
            const videoBitrate = Number(req.body?.videoBitrate) || (Math.max(width, height) >= 3840 ? 24_000_000 : 10_000_000);
            const estimatedBytes = Number(req.body?.estimatedBytes) || 64 * 1024 * 1024;
            const requiredBytes = estimatedBytes * 2 + EXPORT_DISK_RESERVE_BYTES;
            const availableBytes = await readDiskFreeBytes();
            if (availableBytes > 0 && availableBytes < requiredBytes) {
                throw new Error(`剩余磁盘空间不足：导出至少需要 ${formatMb(requiredBytes)}，当前可用 ${formatMb(availableBytes)}。`);
            }
            const videoClips = (req.body?.videoClips ?? []) as ExportVideoClip[];
            if (!videoClips.length) throw new Error("主视频轨为空，无法导出。");
            const audioClips = (req.body?.audioClips ?? []) as ExportAudioClip[];
            const transitions = (req.body?.transitions ?? []) as Array<ExportTransition | null>;
            const overlays = (req.body?.subtitleOverlays ?? []) as ExportSubtitleOverlay[];
            const jobId = String(req.body?.jobId || randomUUID());
            const tempFiles: string[] = [];
            const outputTemp = path.join(cacheDir, `export_${jobId}.mp4.tmp`);
            tempFiles.push(outputTemp);

            const job: ExportJob = {
                id: jobId, status: "running", progress: 0, stage: "preparing", message: "正在准备原始素材…",
                outputKey: null, outputBytes: 0, durationMs: 0, width, height, error: null, tempFiles, cancelled: false,
            };
            jobs.set(jobId, job);

            const args: string[] = ["-y", "-progress", "pipe:1", "-nostats"];
            const filterParts: string[] = [];
            let inputIndex = 0;

            // 1. 准备主视频轨输入与归一化滤镜（画幅适配、恒定帧率、音轨补齐）。
            const clipInfos: Array<{ durSec: number; vLabel: string; aLabel: string }> = [];
            for (let i = 0; i < videoClips.length; i++) {
                const clip = videoClips[i];
                const asset = await storage.resolveAssetPath("media", clip.storageKey);
                if (!asset) throw new Error("缺少原始视频素材，请先完成下载。");
                const probe = await probeWithFfprobe(tc.ffprobePath, asset.filePath, asset.mime, asset.bytes);
                const startSec = Math.max(0, clip.trimStartMs / 1000);
                const endSec = Math.max(startSec + 0.05, clip.trimEndMs / 1000);
                const durSec = endSec - startSec;
                const idx = inputIndex++;
                args.push("-ss", startSec.toFixed(3), "-t", durSec.toFixed(3), "-i", asset.filePath);
                const scaleExpr = fitMode === "cover"
                    ? `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`
                    : `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`;
                filterParts.push(`[${idx}:v]fps=${fps},${scaleExpr},setsar=1,format=yuv420p[vc${i}]`);
                const vol = clip.muted ? 0 : Math.min(2, Math.max(0, clip.volume ?? 1));
                if (probe.hasAudio && vol > 0.001) {
                    filterParts.push(`[${idx}:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${vol.toFixed(3)},asetpts=PTS-STARTPTS[ac${i}]`);
                } else {
                    filterParts.push(`anullsrc=r=48000:cl=stereo:d=${durSec.toFixed(3)}[ac${i}]`);
                }
                clipInfos.push({ durSec, vLabel: `[vc${i}]`, aLabel: `[ac${i}]` });
            }

            // 2. 按主轨顺序拼接并应用转场（画面 xfade + 声音 acrossfade）。
            let currentVideo = clipInfos[0].vLabel;
            let currentAudio = clipInfos[0].aLabel;
            let timelineSec = clipInfos[0].durSec;
            for (let i = 1; i < clipInfos.length; i++) {
                const next = clipInfos[i];
                const transition = transitions[i - 1];
                const nextV = `[vm${i}]`;
                const nextA = `[am${i}]`;
                if (transition && transition.durationMs > 0) {
                    const transSec = Math.min(transition.durationMs / 1000, timelineSec * 0.45, next.durSec * 0.45);
                    if (transSec >= 0.05) {
                        const offsetSec = Math.max(0, timelineSec - transSec);
                        filterParts.push(`${currentVideo}${next.vLabel}xfade=transition=${xfadeName(transition.type)}:duration=${transSec.toFixed(3)}:offset=${offsetSec.toFixed(3)}${nextV}`);
                        filterParts.push(`${currentAudio}${next.aLabel}acrossfade=d=${transSec.toFixed(3)}:c1=tri:c2=tri${nextA}`);
                        timelineSec = offsetSec + next.durSec;
                        currentVideo = nextV;
                        currentAudio = nextA;
                        continue;
                    }
                }
                filterParts.push(`${currentVideo}${next.vLabel}concat=n=2:v=1:a=0${nextV}`);
                filterParts.push(`${currentAudio}${next.aLabel}concat=n=2:v=0:a=1${nextA}`);
                timelineSec += next.durSec;
                currentVideo = nextV;
                currentAudio = nextA;
            }

            // 3. 叠加前端光栅化的透明 PNG 字幕贴图，确保四端所见即所得。
            for (let i = 0; i < overlays.length; i++) {
                const ov = overlays[i];
                const b64 = ov.pngBase64.includes("base64,") ? ov.pngBase64.split("base64,")[1] : ov.pngBase64;
                if (!b64) continue;
                const pngPath = path.join(cacheDir, `sub_${jobId}_${i}.png.tmp`);
                await writeFile(pngPath, Buffer.from(b64, "base64"));
                tempFiles.push(pngPath);
                const idx = inputIndex++;
                args.push("-loop", "1", "-i", pngPath);
                const startSec = Math.max(0, ov.startMs / 1000).toFixed(3);
                const endSec = Math.max(Number(startSec) + 0.05, ov.endMs / 1000).toFixed(3);
                const nextV = `[vs${i}]`;
                const xExpr = `(${Math.max(0, Math.min(1, ov.x)).toFixed(4)}*W-w/2)`;
                const yExpr = `(${Math.max(0, Math.min(1, ov.y)).toFixed(4)}*H-h/2)`;
                filterParts.push(`${currentVideo}[${idx}:v]overlay=x='${xExpr}':y='${yExpr}':shortest=1:enable='between(t,${startSec},${endSec})'${nextV}`);
                currentVideo = nextV;
            }

            // 4. 混合配乐音轨（延迟定位 + 音量 + 淡入淡出）。
            const audioMixInputs = [currentAudio];
            for (let i = 0; i < audioClips.length; i++) {
                const clip = audioClips[i];
                const asset = await storage.resolveAssetPath("media", clip.storageKey);
                if (!asset) continue;
                const startSec = Math.max(0, clip.trimStartMs / 1000);
                const endSec = Math.max(startSec + 0.05, clip.trimEndMs / 1000);
                const durSec = endSec - startSec;
                const idx = inputIndex++;
                args.push("-ss", startSec.toFixed(3), "-t", durSec.toFixed(3), "-i", asset.filePath);
                const chain: string[] = ["aformat=sample_rates=48000:channel_layouts=stereo"];
                const fadeInSec = Math.min(durSec / 2, Math.max(0, (clip.fadeInMs ?? 0) / 1000));
                const fadeOutSec = Math.min(durSec / 2, Math.max(0, (clip.fadeOutMs ?? 0) / 1000));
                if (fadeInSec > 0.01) chain.push(`afade=t=in:st=0:d=${fadeInSec.toFixed(3)}`);
                if (fadeOutSec > 0.01) chain.push(`afade=t=out:st=${Math.max(0, durSec - fadeOutSec).toFixed(3)}:d=${fadeOutSec.toFixed(3)}`);
                const vol = Math.min(2, Math.max(0, clip.volume ?? 1));
                chain.push(`volume=${vol.toFixed(3)}`);
                const delayMs = Math.max(0, Math.round(clip.startMs));
                if (delayMs > 0) chain.push(`adelay=${delayMs}|${delayMs}`);
                const label = `[bg${i}]`;
                filterParts.push(`[${idx}:a]${chain.join(",")}${label}`);
                audioMixInputs.push(label);
            }
            if (audioMixInputs.length > 1) {
                filterParts.push(`${audioMixInputs.join("")}amix=inputs=${audioMixInputs.length}:duration=first:dropout_transition=0:normalize=0[aout]`);
                currentAudio = "[aout]";
            }

            args.push(
                "-filter_complex", filterParts.join(";"),
                "-map", currentVideo, "-map", currentAudio,
                "-c:v", tc.encoder, "-b:v", String(videoBitrate),
                "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                "-t", timelineSec.toFixed(3),
                outputTemp,
            );

            job.stage = "encoding";
            job.message = "正在编码原始素材…";
            job.durationMs = Math.round(timelineSec * 1000);
            const totalUs = Math.max(1, timelineSec * 1_000_000);
            const child = spawn(tc.ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
            job.process = child;
            let stderrTail = "";
            child.stdout.on("data", (chunk) => {
                const lines = String(chunk).split(/\r?\n/);
                for (const line of lines) {
                    if (line.startsWith("out_time_us=")) {
                        const us = Number(line.slice("out_time_us=".length));
                        if (Number.isFinite(us) && us >= 0) {
                            const pct = Math.min(0.99, us / totalUs);
                            job.progress = pct;
                            job.message = `正在编码 ${Math.round(pct * 100)}%`;
                        }
                    }
                }
            });
            child.stderr.on("data", (chunk) => { stderrTail = (stderrTail + String(chunk)).slice(-2000); });
            child.once("close", (code) => {
                void (async () => {
                    try {
                        if (job.cancelled) return;
                        if (code !== 0) {
                            job.status = "failed";
                            job.error = stderrTail.trim().split(/\r?\n/).slice(-2).join(" ") || `编码失败（退出码 ${code}）`;
                            return;
                        }
                        const outStat = await stat(outputTemp);
                        const outputKey = `video_edit_${Date.now()}_${randomUUID().slice(0, 8)}`;
                        await storage.saveAsset("media", outputKey, createReadStream(outputTemp), "video/mp4", clientId);
                        job.status = "completed";
                        job.progress = 1;
                        job.stage = "completed";
                        job.message = "导出完成";
                        job.outputKey = outputKey;
                        job.outputBytes = outStat.size;
                    } catch (err) {
                        if (!job.cancelled) {
                            job.status = "failed";
                            job.error = err instanceof Error ? err.message : "保存导出成片失败";
                        }
                    } finally {
                        for (const file of job.tempFiles) await rm(file, { force: true });
                    }
                })();
            });
            res.json(serializeJob(job));
        } catch (error) {
            sendError(res, error);
        }
    });

    app.get("/api/video-editor/jobs/:id", (req, res) => {
        const job = jobs.get(req.params.id);
        if (!job) return void res.status(404).json({ ok: false, error: "找不到导出任务" });
        res.json(serializeJob(job));
    });

    app.post("/api/video-editor/jobs/:id/cancel", async (req, res) => {
        const job = jobs.get(req.params.id);
        if (!job) return void res.json({ cancelled: false });
        job.cancelled = true;
        job.status = "cancelled";
        job.message = "已取消";
        job.process?.kill("SIGKILL");
        for (const file of job.tempFiles) await rm(file, { force: true });
        res.json({ cancelled: true });
    });

    app.get("/api/video-editor/cache", async (_req, res) => {
        const rows = await listCacheEntries();
        res.json({ files: rows.length, bytes: rows.reduce((sum, item) => sum + item.bytes, 0), limitBytes: MAX_CACHE_BYTES });
    });

    app.post("/api/video-editor/cache/clear", async (req, res) => {
        const preserve = new Set<string>(Array.isArray(req.body?.preserveFiles) ? req.body.preserveFiles : []);
        const rows = await listCacheEntries();
        let files = 0;
        let bytes = 0;
        for (const row of rows) {
            if (preserve.has(row.name)) continue;
            await rm(row.filePath, { force: true });
            files += 1;
            bytes += row.bytes;
        }
        res.json({ files, bytes });
    });

    app.get("/api/video-editor/source/:key", async (req, res) => {
        const asset = await storage.openAsset("media", req.params.key).catch(() => null);
        if (!asset) return void res.sendStatus(404);
        await sendAsset(req, res, asset, { inline: true });
    });

    app.get("/api/video-editor/cache/:name", async (req, res) => {
        const name = req.params.name;
        if (!SAFE_CACHE_NAME.test(name)) return void res.sendStatus(404);
        const filePath = path.join(cacheDir, name);
        try {
            const handle = await open(filePath, "r");
            const mime = name.endsWith(".mp4") ? "video/mp4" : name.endsWith(".jpg") ? "image/jpeg" : name.endsWith(".png") ? "image/png" : "application/json";
            await sendAsset(req, res, { handle, mime }, { inline: true });
        } catch {
            res.sendStatus(404);
        }
    });
}

function serializeJob(job: ExportJob) {
    return {
        id: job.id,
        status: job.status,
        progress: job.progress,
        stage: job.stage,
        message: job.message,
        outputKey: job.outputKey,
        outputBytes: job.outputBytes,
        durationMs: job.durationMs,
        width: job.width,
        height: job.height,
        error: job.error,
    };
}
