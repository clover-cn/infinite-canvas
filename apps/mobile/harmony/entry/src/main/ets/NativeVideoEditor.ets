import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { webview, WebNetErrorList } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo, picker, statfs } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { media } from '@kit.MediaKit';
import { MediaTarget, NativeMedia } from './NativeMedia';

const BLOCK_SIZE = 256 * 1024;
const DEFAULT_PROXY_LONG_SIDE = 720;
const DEFAULT_PROXY_BITRATE = 2_500_000;
const MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
const EXPORT_DISK_RESERVE_BYTES = 200 * 1024 * 1024;

interface EditorCommand {
  requestId: string;
  action: string;
  storageKey?: string;
  accept?: string;
  maxLongSide?: number;
  fps?: number;
  bitrate?: number;
  intervalMs?: number;
  width?: number;
  height?: number;
  videoBitrate?: number;
  estimatedBytes?: number;
  title?: string;
  jobId?: string;
  test4k?: boolean;
  preserveFiles?: string[];
  videoClips?: ExportVideoClip[];
  audioClips?: ExportAudioClip[];
  subtitleOverlays?: ExportSubtitleOverlay[];
  transitions?: ExportTransition[];
}

interface ExportVideoClip {
  storageKey: string;
  trimStartMs?: number;
  trimEndMs?: number;
  volume?: number;
  muted?: boolean;
}

interface ExportAudioClip {
  storageKey: string;
  startMs?: number;
  trimStartMs?: number;
  trimEndMs?: number;
  volume?: number;
}

interface ExportSubtitleOverlay {
  startMs?: number;
  endMs?: number;
}

interface ExportTransition {
  type?: string;
  durationMs?: number;
}

interface ProbeResult {
  width: number;
  height: number;
  durationMs: number;
  fps: number;
  bitrate: number;
  rotation: number;
  hasVideo: boolean;
  hasAudio: boolean;
  audioSampleRate: number;
  audioChannels: number;
  videoCodec: string;
  isHdr: boolean;
  mimeType: string;
  bytes: number;
}

interface ProxyResult {
  proxyUrl: string;
  cacheFile: string;
  width: number;
  height: number;
  bytes: number;
  cached: boolean;
  elapsedMs: number;
}

interface ThumbnailFrame {
  timeMs: number;
  url: string;
  cacheFile: string;
}

interface ThumbnailResult {
  intervalMs: number;
  frames: ThumbnailFrame[];
  elapsedMs: number;
}

interface CacheUsageResult {
  files: number;
  bytes: number;
  limitBytes: number;
}

interface ClearCacheResult {
  files: number;
  bytes: number;
}

interface CancelJobResult {
  cancelled: boolean;
}

interface CapabilitiesResult {
  platform: string;
  engine: string;
  available: boolean;
  supports1080p: boolean;
  supports4k: boolean;
  supportsNativePicker: boolean;
  supportsProxy: boolean;
  supportsTransitionPrerender: boolean;
  supportsBenchmark: boolean;
  availableDiskBytes: number;
  reason: string | null;
}

interface JobSnapshot {
  id: string;
  status: string;
  progress: number;
  stage: string;
  message: string;
  outputKey: string | null;
  outputBytes: number;
  durationMs: number;
  width: number;
  height: number;
  error: string | null;
}

interface JobRecord {
  snapshot: JobSnapshot;
  transcoder?: media.AVTranscoder;
  tempOutput?: string;
  cancelled: boolean;
}

interface PickedMediaResult {
  storageKey: string;
  name: string;
  mimeType: string;
  bytes: number;
  mediaUrl: string;
  probe?: ProbeResult;
}

interface BenchmarkResult {
  platform: string;
  probe: ProbeResult;
  proxyElapsedMs: number;
  proxyBytes: number;
  thumbnailCount: number;
  thumbnailElapsedMs: number;
  waveformPoints: number;
  waveformElapsedMs: number;
  export1080pElapsedMs: number;
  export4kElapsedMs: number;
  supports4k: boolean;
  memoryPssMb: number;
  cache: CacheUsageResult;
}

interface ReplyEnvelope {
  requestId: string;
  ok: boolean;
  data?: object | null;
  error?: string;
}

interface CacheFileStat {
  name: string;
  path: string;
  bytes: number;
  mtime: number;
}

/**
 * 鸿蒙原生视频剪辑与性能验证处理器。
 * 单文件探针、抽帧与代理转码直接调用系统 MediaKit 硬件加速；大文件流式落盘与 Range 访问均不经过 ArkWeb JS 内存。
 */
export class NativeVideoEditor {
  private context: common.UIAbilityContext;
  private mediaStore: NativeMedia;
  private cacheDir: string;
  private jobs: Map<string, JobRecord> = new Map();
  private activeRequests: Set<webview.WebSchemeHandlerRequest> = new Set();
  private replyEmitter: ((payload: string) => void) | undefined = undefined;
  private closed: boolean = false;

  constructor(context: common.UIAbilityContext, mediaStore: NativeMedia) {
    this.context = context;
    this.mediaStore = mediaStore;
    this.cacheDir = context.cacheDir + '/video-edit-cache';
  }

  attach(controller: webview.WebviewController, origin: string, permission: string): void {
    this.replyEmitter = (payload: string): void => {
      if (this.closed) return;
      try {
        if (controller.getUrl().startsWith(origin)) {
          void controller.runJavaScript("window.dispatchEvent(new CustomEvent('canvas-video-editor',{detail:" + JSON.stringify(payload) + '}))').catch(() => {});
        }
      } catch {
        // 页面已销毁时忽略。
      }
    };
    controller.registerJavaScriptProxy(this, 'CanvasNativeVideoEditor', ['postMessage'], [], permission);
  }

  /** 由前端通过 CanvasNativeVideoEditor.postMessage(json) 调用。 */
  postMessage(raw: string): void {
    if (this.closed) return;
    let command: EditorCommand;
    try {
      command = JSON.parse(raw) as EditorCommand;
    } catch {
      return;
    }
    if (!command.requestId || !command.action) return;
    void this.dispatch(command);
  }

  stopRequest(request: webview.WebSchemeHandlerRequest): void {
    this.activeRequests.delete(request);
  }

  close(): void {
    this.closed = true;
    this.jobs.forEach((record: JobRecord) => {
      if (record.snapshot.status === 'running') {
        void this.cancelJob(record.snapshot.id);
      }
    });
    this.activeRequests.clear();
  }

  /** 为 ArkWeb 提供本地剪辑缓存的 HTTP Range 流式读取。 */
  async handleCache(request: webview.WebSchemeHandlerRequest, handler: webview.WebResourceHandler, name: string): Promise<void> {
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(name)) {
      this.finishEmpty(handler, 404, 'Not Found');
      return;
    }
    const path = this.cacheDir + '/' + name;
    if (!fileIo.accessSync(path)) {
      this.finishEmpty(handler, 404, 'Not Found');
      return;
    }
    this.activeRequests.add(request);
    try {
      const stat = await fileIo.stat(path);
      const total = stat.size;
      const rangeHeader = this.getHeader(request, 'range');
      const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      let start = 0;
      let end = Math.max(0, total - 1);
      let status = 200;
      let contentRange = '';
      if (rangeHeader) {
        if (!rangeMatch || total <= 0) {
          this.finishEmpty(handler, 416, 'Range Not Satisfiable', 'bytes */' + total);
          return;
        }
        const firstText = rangeMatch[1];
        const lastText = rangeMatch[2];
        if (!firstText) {
          const suffix = Number(lastText);
          if (!Number.isFinite(suffix) || suffix <= 0) {
            this.finishEmpty(handler, 416, 'Range Not Satisfiable', 'bytes */' + total);
            return;
          }
          start = Math.max(0, total - suffix);
        } else {
          start = Number(firstText);
          end = lastText ? Math.min(total - 1, Number(lastText)) : total - 1;
        }
        if (start > end || start >= total) {
          this.finishEmpty(handler, 416, 'Range Not Satisfiable', 'bytes */' + total);
          return;
        }
        status = 206;
        contentRange = `bytes ${start}-${end}/${total}`;
      }
      const length = total === 0 ? 0 : (end - start + 1);
      const mime = name.endsWith('.mp4') ? 'video/mp4' : name.endsWith('.jpg') ? 'image/jpeg' : name.endsWith('.png') ? 'image/png' : 'application/octet-stream';
      const response = new webview.WebSchemeHandlerResponse();
      response.setNetErrorCode(WebNetErrorList.NET_OK);
      response.setStatus(status);
      response.setStatusText(status === 206 ? 'Partial Content' : 'OK');
      response.setMimeType(mime);
      response.setHeaderByName('Content-Type', mime, false);
      response.setHeaderByName('Content-Length', String(length), false);
      response.setHeaderByName('Accept-Ranges', 'bytes', false);
      response.setHeaderByName('Cache-Control', 'no-store', false);
      response.setHeaderByName('X-Content-Type-Options', 'nosniff', false);
      if (contentRange) response.setHeaderByName('Content-Range', contentRange, false);
      handler.didReceiveResponse(response);
      if (request.getRequestMethod() !== 'HEAD' && length > 0) {
        const file = await fileIo.open(path, fileIo.OpenMode.READ_ONLY);
        try {
          let offset = start;
          let remaining = length;
          while (remaining > 0 && this.activeRequests.has(request)) {
            const chunk = Math.min(BLOCK_SIZE, remaining);
            const buffer = new ArrayBuffer(chunk);
            const readBytes = await fileIo.read(file.fd, buffer, { offset, length: chunk });
            if (readBytes <= 0) break;
            handler.didReceiveResponseBody(readBytes === chunk ? buffer : buffer.slice(0, readBytes));
            offset += readBytes;
            remaining -= readBytes;
          }
        } finally {
          await fileIo.close(file);
        }
      }
      if (this.activeRequests.has(request)) handler.didFinish();
    } catch (error) {
      console.error('读取视频剪辑缓存失败', error);
      if (this.activeRequests.has(request)) handler.didFail(WebNetErrorList.ERR_FAILED);
    } finally {
      this.activeRequests.delete(request);
    }
  }

  private async dispatch(command: EditorCommand): Promise<void> {
    try {
      await this.ensureCacheDir();
      let data: object | null = null;
      if (command.action === 'capabilities') data = await this.inspectCapabilities();
      else if (command.action === 'probe') data = await this.probeMedia(command.storageKey ?? '');
      else if (command.action === 'proxy') data = await this.ensureProxy(command);
      else if (command.action === 'thumbnails') data = await this.extractThumbnails(command);
      else if (command.action === 'pickMedia') data = await this.pickLocalMedia(command.accept ?? 'video/*');
      else if (command.action === 'startExport') data = await this.startExport(command);
      else if (command.action === 'getJob') data = this.getJob(command.jobId ?? '');
      else if (command.action === 'cancelJob') data = await this.cancelJob(command.jobId ?? '');
      else if (command.action === 'cacheUsage') data = await this.cacheUsage();
      else if (command.action === 'clearCache') data = await this.clearCache(command.preserveFiles ?? []);
      else if (command.action === 'benchmark') data = await this.runBenchmark(command);
      else throw new Error('不支持的剪辑操作: ' + command.action);
      this.send({ requestId: command.requestId, ok: true, data });
    } catch (error) {
      const message = error instanceof Error ? error.message : '鸿蒙媒体处理失败';
      this.send({ requestId: command.requestId, ok: false, error: message });
    }
  }

  private send(envelope: ReplyEnvelope): void {
    this.replyEmitter?.(JSON.stringify(envelope));
  }

  private async ensureCacheDir(): Promise<void> {
    if (!await fileIo.access(this.cacheDir)) {
      await fileIo.mkdir(this.cacheDir);
    }
  }

  private async inspectCapabilities(): Promise<CapabilitiesResult> {
    const canTranscode = canIUse('SystemCapability.Multimedia.Media.AVTranscoder');
    let availableDiskBytes = 0;
    try {
      availableDiskBytes = await statfs.getFreeSize(this.context.filesDir);
    } catch {
      availableDiskBytes = 0;
    }
    return {
      platform: 'harmony',
      engine: 'harmony-mediakit',
      available: canTranscode,
      supports1080p: canTranscode,
      supports4k: canTranscode,
      supportsNativePicker: true,
      supportsProxy: canTranscode,
      supportsTransitionPrerender: false,
      supportsBenchmark: canTranscode,
      availableDiskBytes,
      reason: canTranscode ? null : '当前鸿蒙设备系统能力不包含 AVTranscoder 硬件转码接口。'
    };
  }

  private async probeMedia(storageKey: string): Promise<ProbeResult> {
    const target: MediaTarget = { collection: 'media', key: storageKey };
    const entry = await this.mediaStore.find(target);
    if (!entry) throw new Error('找不到原始媒体文件，请确认素材已下载到本地');
    return this.probePath(entry.path, entry.info.mimeType, entry.info.bytes);
  }

  private async probePath(path: string, mimeType: string, bytes: number): Promise<ProbeResult> {
    const extractor = await media.createAVMetadataExtractor();
    const file = await fileIo.open(path, fileIo.OpenMode.READ_ONLY);
    try {
      extractor.fdSrc = { fd: file.fd };
      const meta = await extractor.fetchMetadata();
      const rawW = Number(meta.videoWidth ?? '0') || 0;
      const rawH = Number(meta.videoHeight ?? '0') || 0;
      const rotation = Number(meta.videoOrientation ?? '0') || 0;
      const width = (rotation === 90 || rotation === 270) ? rawH : rawW;
      const height = (rotation === 90 || rotation === 270) ? rawW : rawH;
      const durationMs = Number(meta.duration ?? '0') || 0;
      const hasVideo = meta.hasVideo === 'yes' || (width > 0 && height > 0);
      const hasAudio = meta.hasAudio === 'yes' || mimeType.startsWith('audio/');
      const isHdr = meta.hdrType !== undefined && meta.hdrType !== media.HdrType.AV_HDR_TYPE_NONE;
      return {
        width,
        height,
        durationMs,
        fps: 30,
        bitrate: 0,
        rotation,
        hasVideo,
        hasAudio,
        audioSampleRate: 48000,
        audioChannels: hasAudio ? 2 : 0,
        videoCodec: meta.mimeType ?? mimeType,
        isHdr,
        mimeType,
        bytes
      };
    } finally {
      await extractor.release();
      await fileIo.close(file);
    }
  }

  /** 使用鸿蒙原生 AVTranscoder 硬件加速将 4K 原片转为 720px / 2.5Mbps 代理文件。 */
  private async ensureProxy(command: EditorCommand): Promise<ProxyResult> {
    const storageKey = command.storageKey ?? '';
    const maxLongSide = command.maxLongSide ?? DEFAULT_PROXY_LONG_SIDE;
    const bitrate = command.bitrate ?? DEFAULT_PROXY_BITRATE;
    const entry = await this.mediaStore.find({ collection: 'media', key: storageKey });
    if (!entry) throw new Error('未找到需要生成代理的原始素材');
    const probe = await this.probePath(entry.path, entry.info.mimeType, entry.info.bytes);
    const size = fitLongSideEven(Math.max(2, probe.width || 1280), Math.max(2, probe.height || 720), maxLongSide);
    const cacheName = `proxy_${simpleHash(storageKey)}_${size[0]}x${size[1]}.mp4`;
    const cachedPath = this.cacheDir + '/' + cacheName;
    if (await fileIo.access(cachedPath)) {
      const st = await fileIo.stat(cachedPath);
      if (st.size > 0) {
        return {
          proxyUrl: '/_native/video-edit/cache/' + cacheName,
          cacheFile: cacheName,
          width: size[0],
          height: size[1],
          bytes: st.size,
          cached: true,
          elapsedMs: 0
        };
      }
    }
    const startedAt = Date.now();
    const tempPath = cachedPath + '.part';
    await this.safeUnlink(tempPath);
    await this.transcodeFile(entry.path, tempPath, size[0], size[1], bitrate);
    await fileIo.rename(tempPath, cachedPath);
    const st = await fileIo.stat(cachedPath);
    await this.enforceCacheBudget([cacheName]);
    return {
      proxyUrl: '/_native/video-edit/cache/' + cacheName,
      cacheFile: cacheName,
      width: size[0],
      height: size[1],
      bytes: st.size,
      cached: false,
      elapsedMs: Date.now() - startedAt
    };
  }

  /** 使用鸿蒙原生 AVImageGenerator 按需抽取 160px JPEG 缩略图。 */
  private async extractThumbnails(command: EditorCommand): Promise<ThumbnailResult> {
    const storageKey = command.storageKey ?? '';
    const entry = await this.mediaStore.find({ collection: 'media', key: storageKey });
    if (!entry) throw new Error('未找到需要抽帧的素材');
    const probe = await this.probePath(entry.path, entry.info.mimeType, entry.info.bytes);
    const durationMs = Math.max(1000, probe.durationMs || 1000);
    const defaultInterval = durationMs > 300_000 ? 3000 : 1000;
    const intervalMs = Math.max(500, command.intervalMs ?? defaultInterval);
    const thumbW = Math.min(320, Math.max(64, command.width ?? 160));
    const ratio = (probe.height || 9) / Math.max(1, probe.width || 16);
    const thumbH = Math.max(32, Math.round(thumbW * ratio));
    const prefix = `thumb_${simpleHash(storageKey)}_${intervalMs}_${thumbW}`;
    const frames: ThumbnailFrame[] = [];
    const startedAt = Date.now();
    const generator = await media.createAVImageGenerator();
    const packer = image.createImagePacker();
    const file = await fileIo.open(entry.path, fileIo.OpenMode.READ_ONLY);
    try {
      generator.fdSrc = { fd: file.fd };
      let timeMs = 0;
      while (timeMs <= durationMs) {
        const fileName = `${prefix}_${timeMs}.jpg`;
        const filePath = this.cacheDir + '/' + fileName;
        if (!await fileIo.access(filePath)) {
          try {
            const pixelMap = await generator.fetchFrameByTime(
              timeMs * 1000,
              media.AVImageQueryOptions.AV_IMAGE_QUERY_CLOSEST_SYNC,
              { width: thumbW, height: thumbH }
            );
            try {
              const out = await fileIo.open(filePath, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
              try {
                // 使用 API 11+ 的 packToFile 直写文件，兼容 5.0.0(12) 并避免额外内存拷贝。
                await packer.packToFile(pixelMap, out.fd, { format: 'image/jpeg', quality: 72 });
              } finally {
                await fileIo.close(out);
              }
            } finally {
              await pixelMap.release();
            }
          } catch {
            // 单帧抽取失败时跳过，由前端用邻近帧兜底。
          }
        }
        if (await fileIo.access(filePath)) {
          frames.push({ timeMs, url: '/_native/video-edit/cache/' + fileName, cacheFile: fileName });
        }
        if (timeMs === durationMs) break;
        timeMs = Math.min(durationMs, timeMs + intervalMs);
      }
    } finally {
      await generator.release();
      await packer.release();
      await fileIo.close(file);
    }
    await this.enforceCacheBudget([]);
    return { intervalMs, frames, elapsedMs: Date.now() - startedAt };
  }

  /** 调用鸿蒙系统文件选择器直选音视频并流式写入 NativeMedia，不经过 ArkWeb 内存。 */
  private async pickLocalMedia(accept: string): Promise<PickedMediaResult | null> {
    const docPicker = new picker.DocumentViewPicker(this.context);
    const options = new picker.DocumentSelectOptions();
    options.maxSelectNumber = 1;
    options.fileSuffixFilters = accept.startsWith('audio/')
      ? ['音频|.mp3,.m4a,.wav,.aac,.ogg']
      : ['视频|.mp4,.mov,.mkv,.webm'];
    const uris = await docPicker.select(options);
    if (!uris || uris.length === 0) return null;
    const uri = uris[0];
    const name = decodeURIComponent(uri.slice(uri.lastIndexOf('/') + 1)) || '本地素材';
    const mimeType = accept.startsWith('audio/') ? 'audio/mpeg' : 'video/mp4';
    const temp = this.mediaStore.temporary();
    const src = await fileIo.open(uri, fileIo.OpenMode.READ_ONLY);
    const dst = await fileIo.open(temp, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    try {
      const buf = new ArrayBuffer(BLOCK_SIZE);
      while (true) {
        const read = await fileIo.read(src.fd, buf);
        if (read <= 0) break;
        await fileIo.write(dst.fd, read === BLOCK_SIZE ? buf : buf.slice(0, read));
      }
      await fileIo.fsync(dst.fd);
    } finally {
      await fileIo.close(src);
      await fileIo.close(dst);
    }
    const key = `media_${Date.now()}_${util.generateRandomUUID().slice(0, 8)}`;
    const info = await this.mediaStore.commit({ collection: 'media', key }, temp, name, mimeType);
    const entry = await this.mediaStore.find({ collection: 'media', key });
    const probe = entry ? await this.probePath(entry.path, info.mimeType, info.bytes) : undefined;
    return {
      storageKey: info.key,
      name: info.name,
      mimeType: info.mimeType,
      bytes: info.bytes,
      mediaUrl: '/_native/media/media/' + encodeURIComponent(info.key),
      probe
    };
  }

  /** 启动原片导出任务（含磁盘空间 2x+200MB 预检）。 */
  private async startExport(command: EditorCommand): Promise<JobSnapshot> {
    const jobId = command.jobId ?? util.generateRandomUUID();
    const width = makeEven(command.width ?? 1920);
    const height = makeEven(command.height ?? 1080);
    const bitrate = command.videoBitrate ?? (Math.max(width, height) >= 3840 ? 24_000_000 : 10_000_000);
    const estimatedBytes = command.estimatedBytes ?? 64 * 1024 * 1024;
    const requiredBytes = estimatedBytes * 2 + EXPORT_DISK_RESERVE_BYTES;
    const freeBytes = await statfs.getFreeSize(this.context.filesDir);
    if (freeBytes < requiredBytes) {
      throw new Error(`剩余存储空间不足：导出至少需要 ${formatMb(requiredBytes)}，当前可用 ${formatMb(freeBytes)}。`);
    }
    const clips = command.videoClips ?? [];
    if (clips.length === 0) throw new Error('主视频轨为空，无法导出');
    const needsMultiTrackEngine = clips.length > 1 ||
      (command.audioClips?.length ?? 0) > 0 ||
      (command.subtitleOverlays?.length ?? 0) > 0 ||
      (command.transitions?.length ?? 0) > 0;
    if (needsMultiTrackEngine) {
      throw new Error('鸿蒙端多片段拼接、转场、贴图字幕与配乐混音需要集成精简 LGPL FFmpeg 原生编排库后再启用，当前仅支持单片段硬件转码导出与真机基准验证。');
    }
    const firstClip = clips[0];
    const entry = await this.mediaStore.find({ collection: 'media', key: firstClip.storageKey });
    if (!entry) throw new Error('缺少原始视频素材，请先完成下载');
    const tempPath = this.mediaStore.temporary();
    const snapshot: JobSnapshot = {
      id: jobId,
      status: 'running',
      progress: 0,
      stage: 'encoding',
      message: '正在调用鸿蒙硬件转码…',
      outputKey: null,
      outputBytes: 0,
      durationMs: 0,
      width,
      height,
      error: null
    };
    const record: JobRecord = { snapshot, tempOutput: tempPath, cancelled: false };
    this.jobs.set(jobId, record);
    void this.runSingleClipExport(record, entry.path, tempPath, width, height, bitrate, command.title ?? '剪辑成片');
    return snapshot;
  }

  private async runSingleClipExport(
    record: JobRecord,
    inputPath: string,
    tempPath: string,
    width: number,
    height: number,
    bitrate: number,
    title: string
  ): Promise<void> {
    try {
      await this.transcodeFile(inputPath, tempPath, width, height, bitrate, (progress: number) => {
        record.snapshot.progress = Math.min(1, Math.max(0, progress / 100));
        record.snapshot.message = `正在硬件转码 ${Math.round(progress)}%`;
      }, (transcoder: media.AVTranscoder) => {
        record.transcoder = transcoder;
      });
      if (record.cancelled) {
        await this.safeUnlink(tempPath);
        return;
      }
      const outputKey = `video_edit_${Date.now()}_${util.generateRandomUUID().slice(0, 8)}`;
      const info = await this.mediaStore.commit({ collection: 'media', key: outputKey }, tempPath, title + '.mp4', 'video/mp4');
      const probe = await this.probeMedia(info.key);
      record.snapshot.status = 'completed';
      record.snapshot.progress = 1;
      record.snapshot.stage = 'completed';
      record.snapshot.message = '导出完成';
      record.snapshot.outputKey = info.key;
      record.snapshot.outputBytes = info.bytes;
      record.snapshot.durationMs = probe.durationMs;
    } catch (error) {
      await this.safeUnlink(tempPath);
      if (!record.cancelled) {
        record.snapshot.status = 'failed';
        record.snapshot.error = error instanceof Error ? error.message : '鸿蒙硬件转码失败';
      }
    }
  }

  private getJob(jobId: string): JobSnapshot {
    const record = this.jobs.get(jobId);
    if (!record) throw new Error('找不到导出任务');
    return record.snapshot;
  }

  private async cancelJob(jobId: string): Promise<CancelJobResult> {
    const record = this.jobs.get(jobId);
    if (!record) return { cancelled: false };
    record.cancelled = true;
    record.snapshot.status = 'cancelled';
    record.snapshot.message = '已取消';
    try {
      await record.transcoder?.cancel();
      await record.transcoder?.release();
    } catch {
      // 转码器已结束时忽略。
    }
    if (record.tempOutput) await this.safeUnlink(record.tempOutput);
    return { cancelled: true };
  }

  /** 第一阶段鸿蒙真机性能验证：探针 + 代理硬件转码 + 抽帧 + 1080p/4K 硬件转码基准。 */
  private async runBenchmark(command: EditorCommand): Promise<BenchmarkResult> {
    const storageKey = command.storageKey ?? '';
    const entry = await this.mediaStore.find({ collection: 'media', key: storageKey });
    if (!entry) throw new Error('素材不存在');
    const probe = await this.probePath(entry.path, entry.info.mimeType, entry.info.bytes);
    const proxy = await this.ensureProxy({ requestId: command.requestId, action: 'proxy', storageKey });
    const thumbs = await this.extractThumbnails({ requestId: command.requestId, action: 'thumbnails', storageKey });
    const export1080Start = Date.now();
    const bench1080 = this.cacheDir + `/bench_1080_${Date.now()}.mp4`;
    try {
      await this.transcodeFile(entry.path, bench1080, 1920, 1080, 10_000_000);
    } finally {
      await this.safeUnlink(bench1080);
    }
    const export1080pElapsedMs = Date.now() - export1080Start;
    let export4kElapsedMs = -1;
    if (command.test4k !== false) {
      const bench4k = this.cacheDir + `/bench_4k_${Date.now()}.mp4`;
      const start4k = Date.now();
      try {
        await this.transcodeFile(entry.path, bench4k, 3840, 2160, 24_000_000);
        export4kElapsedMs = Date.now() - start4k;
      } catch {
        export4kElapsedMs = -1;
      } finally {
        await this.safeUnlink(bench4k);
      }
    }
    return {
      platform: 'harmony',
      probe,
      proxyElapsedMs: proxy.elapsedMs,
      proxyBytes: proxy.bytes,
      thumbnailCount: thumbs.frames.length,
      thumbnailElapsedMs: thumbs.elapsedMs,
      waveformPoints: 0,
      waveformElapsedMs: 0,
      export1080pElapsedMs,
      export4kElapsedMs,
      supports4k: export4kElapsedMs >= 0,
      memoryPssMb: 0,
      cache: await this.cacheUsage()
    };
  }

  private async transcodeFile(
    inputPath: string,
    outputPath: string,
    width: number,
    height: number,
    videoBitrate: number,
    onProgress?: (pct: number) => void,
    onCreated?: (transcoder: media.AVTranscoder) => void
  ): Promise<void> {
    const transcoder = await media.createAVTranscoder();
    onCreated?.(transcoder);
    const src = await fileIo.open(inputPath, fileIo.OpenMode.READ_ONLY);
    const dst = await fileIo.open(outputPath, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    try {
      const srcStat = await fileIo.stat(inputPath);
      transcoder.fdSrc = { fd: src.fd, offset: 0, length: srcStat.size };
      transcoder.fdDst = dst.fd;
      const config: media.AVTranscoderConfig = {
        audioBitrate: 128_000,
        audioCodec: media.CodecMimeType.AUDIO_AAC,
        fileFormat: media.ContainerFormatType.CFT_MPEG_4,
        videoBitrate,
        videoCodec: media.CodecMimeType.VIDEO_AVC,
        videoFrameWidth: makeEven(width),
        videoFrameHeight: makeEven(height)
      };
      await new Promise<void>((resolve: () => void, reject: (reason?: Error) => void) => {
        transcoder.on('progressUpdate', (progress: number) => onProgress?.(progress));
        transcoder.on('complete', () => resolve());
        transcoder.on('error', (err: BusinessError) => reject(new Error(err?.message ?? 'AVTranscoder 转码失败')));
        void transcoder.prepare(config)
          .then(() => transcoder.start())
          .catch((err: BusinessError) => reject(new Error(err?.message ?? 'AVTranscoder 转码失败')));
      });
    } finally {
      try { await transcoder.release(); } catch {}
      await fileIo.close(src);
      await fileIo.close(dst);
    }
  }

  private async cacheUsage(): Promise<CacheUsageResult> {
    const list = await this.listCacheFiles();
    let bytes = 0;
    for (const item of list) bytes += item.bytes;
    return { files: list.length, bytes, limitBytes: MAX_CACHE_BYTES };
  }

  private async clearCache(preserveFiles: string[]): Promise<ClearCacheResult> {
    const preserve = new Set<string>(preserveFiles);
    const list = await this.listCacheFiles();
    let files = 0;
    let bytes = 0;
    for (const item of list) {
      if (preserve.has(item.name)) continue;
      await this.safeUnlink(item.path);
      files += 1;
      bytes += item.bytes;
    }
    return { files, bytes };
  }

  private async enforceCacheBudget(preserveFiles: string[]): Promise<void> {
    const preserve = new Set<string>(preserveFiles);
    const list = await this.listCacheFiles();
    list.sort((a: CacheFileStat, b: CacheFileStat) => a.mtime - b.mtime);
    let total = 0;
    for (const item of list) total += item.bytes;
    for (const item of list) {
      if (total <= MAX_CACHE_BYTES) break;
      if (preserve.has(item.name)) continue;
      await this.safeUnlink(item.path);
      total -= item.bytes;
    }
  }

  private async listCacheFiles(): Promise<CacheFileStat[]> {
    await this.ensureCacheDir();
    const names = await fileIo.listFile(this.cacheDir);
    const result: CacheFileStat[] = [];
    for (const name of names) {
      if (name.endsWith('.part')) continue;
      const path = this.cacheDir + '/' + name;
      try {
        const st = await fileIo.stat(path);
        if (st.isFile()) result.push({ name, path, bytes: st.size, mtime: st.mtime });
      } catch {
        // 忽略并发删除的缓存文件。
      }
    }
    return result;
  }

  private async safeUnlink(path: string): Promise<void> {
    try { await fileIo.unlink(path); } catch {}
  }

  private getHeader(request: webview.WebSchemeHandlerRequest, key: string): string {
    return request.getHeader().find((h: webview.WebHeader) => h.headerKey.toLowerCase() === key)?.headerValue ?? '';
  }

  private finishEmpty(handler: webview.WebResourceHandler, status: number, text: string, contentRange: string = ''): void {
    const response = new webview.WebSchemeHandlerResponse();
    response.setNetErrorCode(WebNetErrorList.NET_OK);
    response.setStatus(status);
    response.setStatusText(text);
    response.setMimeType('text/plain');
    response.setHeaderByName('Cache-Control', 'no-store', false);
    if (contentRange) response.setHeaderByName('Content-Range', contentRange, false);
    handler.didReceiveResponse(response);
    handler.didFinish();
  }
}

function makeEven(value: number): number {
  return Math.max(2, value & ~1);
}

function fitLongSideEven(width: number, height: number, maxLongSide: number): [number, number] {
  const longSide = Math.max(width, height);
  if (longSide <= maxLongSide) return [makeEven(width), makeEven(height)];
  const scale = maxLongSide / longSide;
  return [makeEven(Math.round(width * scale)), makeEven(Math.round(height * scale))];
}

function simpleHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function formatMb(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}
