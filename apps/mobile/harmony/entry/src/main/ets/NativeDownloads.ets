import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { fileIo, picker } from '@kit.CoreFileKit';
import { debugImageLabelOptionEnabled, markGeneratedImage } from './AigcImageExport';
import { markGeneratedVideo } from './AigcVideoExport';
import { audioSuffix, markGeneratedAudio } from './AigcAudioExport';
import { MediaTarget, NativeMedia, validMediaTarget } from './NativeMedia';

interface ExportRequest extends MediaTarget {
  name: string;
}

interface GeneratedRequest extends ExportRequest {
  kind: string;
  contentId: string;
  debugOmitVisibleLabel?: boolean;
}

interface AigcFields {
  Label: string;
  ContentProducer: string;
  ProduceID: string;
  ReservedCode1: string;
  ContentPropagator: string;
  PropagateID: string;
  ReservedCode2: string;
}

function labelMetadata(provider: string, contentId: string): string {
  const fields: AigcFields = { Label: '1', ContentProducer: provider, ProduceID: contentId, ReservedCode1: '',
    ContentPropagator: provider, PropagateID: contentId, ReservedCode2: '' };
  // tEXt requires Latin-1; JSON Unicode escapes preserve the real provider name for every container.
  return JSON.stringify(fields).replace(/[^\x20-\x7e]/g, (ch: string) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

interface Download {
  item: webview.WebDownloadItem;
  path: string;
  name: string;
}

export class NativeDownloads {
  private delegate: webview.WebDownloadDelegate = new webview.WebDownloadDelegate();
  private pending: Map<string, Download> = new Map<string, Download>();
  private running: Set<string> = new Set<string>();
  private completed: Map<string, string> = new Map<string, string>();
  private wakeExport: ((requestId: string, outcome: string) => void) | undefined = undefined;
  private saving: Promise<void> = Promise.resolve();
  private closed: boolean = false;
  private context: common.UIAbilityContext;
  private notify: (message: string) => void;
  private media: NativeMedia;

  constructor(context: common.UIAbilityContext, media: NativeMedia, notify: (message: string) => void) {
    this.context = context;
    this.media = media;
    this.notify = notify;
  }

  attach(controller: webview.WebviewController, origin: string, allowLocalExport: boolean = true): void {
    this.delegate.onBeforeDownload((item: webview.WebDownloadItem) => {
      const id = item.getGuid();
      if (this.closed || !item.getUrl().startsWith('blob:' + origin) || !/^[a-fA-F0-9-]+$/.test(id)) {
        this.cancel(item);
        return;
      }
      const name = item.getSuggestedFileName().replace(/[\\/:*?"<>|]/g, '_').trim() || '下载文件';
      const path = this.context.cacheDir + '/canvas-download-' + id;
      this.pending.set(id, { item, path, name });
      try {
        // 先让 ArkWeb 直接写入应用缓存，再由系统选择器授权要保存的位置。
        item.start(path);
      } catch (error) {
        this.pending.delete(id);
        this.cancel(item);
        void this.remove(path);
        console.error('启动下载失败', error);
        this.notify('下载失败，请重试');
      }
    });
    this.delegate.onDownloadFinish((item: webview.WebDownloadItem) => {
      const id = item.getGuid();
      const download = this.pending.get(id);
      if (!download) return;
      this.pending.delete(id);
      this.saving = this.saving.then(async () => {
        try { await this.save(download.path, download.name); }
        finally { await this.remove(download.path); }
      });
    });
    this.delegate.onDownloadFailed((item: webview.WebDownloadItem) => {
      const id = item.getGuid();
      const download = this.pending.get(id);
      if (!download) return;
      this.pending.delete(id);
      void this.remove(download.path);
      console.error('ArkWeb 下载失败，错误码 ' + item.getLastErrorCode());
      if (!this.closed) this.notify('下载失败，请重试');
    });
    controller.setDownloadDelegate(this.delegate);
    if (allowLocalExport) {
      const permission = '{"javascriptProxyPermission":{"urlPermissionList":[{"scheme":"https","host":"canvas-preview.invalid","port":"","path":""}]}}';
      this.wakeExport = (requestId: string, outcome: string): void => {
        try {
          if (!this.closed && controller.getUrl().startsWith(origin)) {
            const detail = JSON.stringify([requestId, outcome]);
            void controller.runJavaScript("window.dispatchEvent(new CustomEvent('canvas-generated-export',{detail:" + detail + '}))')
              .catch(() => {}); // The page can still take the result on resume.
          }
        } catch {} // The controller may already be detached.
      };
      const methods: string[] = ['saveFile', 'startGeneratedExport', 'takeGeneratedExportResult'];
      if (debugImageLabelOptionEnabled) methods.push('supportsDebugImageLabelOption');
      controller.registerJavaScriptProxy(this, 'CanvasNativeFileExport', methods, [], permission);
    }
  }

  supportsDebugImageLabelOption(): boolean {
    return !this.closed && debugImageLabelOptionEnabled;
  }

  saveFile(payload: string): boolean {
    try {
      const request = JSON.parse(payload) as ExportRequest;
      if (this.closed || !validMediaTarget(request) || typeof request.name !== 'string') return false;
      const name = request.name.replace(/[\\/:*?"<>|]/g, '_').trim() || '下载文件';
      this.saving = this.saving.then(async () => {
        try {
          if (this.closed) return;
          const entry = await this.media.find(request);
          if (!entry) throw new Error('素材已不存在');
          await this.save(entry.path, name);
        } catch {
          if (!this.closed) this.notify('保存失败，请重试');
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  // ArkWeb's asynchronous proxy list is fire-and-forget. A synchronous ack is *not* a saved file.
  startGeneratedExport(payload: string, requestId: string): boolean {
    if (this.closed || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId) ||
      this.running.size >= 32 || this.running.has(requestId) || this.completed.has(requestId)) return false;
    this.running.add(requestId);
    this.saving = this.saving.then(async () => {
      const result = await this.exportGenerated(payload, requestId);
      this.running.delete(requestId);
      if (this.closed) return;
      if (this.completed.size >= 128) {
        for (const oldest of this.completed.keys()) { this.completed.delete(oldest); break; }
      }
      this.completed.set(requestId, result);
      if (result !== 'saved' && result !== 'cancelled') console.warn('[generated-export] ' + result);
      this.wakeExport?.(requestId, result);
    });
    return true;
  }

  takeGeneratedExportResult(requestId: string): string {
    if (this.running.has(requestId)) return 'pending';
    const result = this.completed.get(requestId);
    if (!result) return 'unknown';
    this.completed.delete(requestId);
    return result;
  }

  private async exportGenerated(payload: string, requestId: string): Promise<string> {
    let temporarySource: MediaTarget | undefined;
    let failure = 'AIGC_INVALID_REQUEST';
    try {
      const request = JSON.parse(payload) as GeneratedRequest;
      if (!request || !validMediaTarget(request)) return failure;
      if (request.key === '__native_request_ref__:export:' + requestId) temporarySource = request;
      if (this.closed) return 'cancelled';
      if (typeof request.name !== 'string' || typeof request.contentId !== 'string' ||
        !/^[A-Za-z0-9_.:-]+$/.test(request.contentId) || (request.kind !== 'image' && request.kind !== 'video' && request.kind !== 'audio') ||
        (request.kind === 'image' ? request.collection !== 'images' : request.collection !== 'media')) return failure;

      failure = 'AIGC_SOURCE_UNAVAILABLE';
      const entry = await this.media.find(request);
      if (!entry) return failure;
      const safeName = request.name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'AI生成';
      let suffix = '.mp4';
      if (request.kind === 'audio') {
        failure = 'AIGC_AUDIO_MARK_FAILED';
        suffix = await audioSuffix(entry.path, entry.info.mimeType, safeName);
        if (!suffix) {
          failure = 'AIGC_DESTINATION_FAILED';
          return await this.chooseAndCopy(entry.path, safeName);
        }
      }
      failure = 'AIGC_PROVIDER_UNCONFIGURED';
      const provider = this.context.resourceManager.getStringByNameSync('aigc_service_provider_code').trim();
      if (!provider || /[\u0000-\u001f\u007f]/.test(provider)) return failure;
      const metadata = labelMetadata(provider, request.contentId);
      failure = request.kind === 'audio' ? 'AIGC_AUDIO_MARK_FAILED' :
        request.kind === 'image' ? 'AIGC_IMAGE_MARK_FAILED' : 'AIGC_VIDEO_UNAVAILABLE';
      const output = this.media.temporary();
      try {
        if (request.kind === 'image') suffix = await markGeneratedImage(entry.path, output, metadata, request.debugOmitVisibleLabel === true && debugImageLabelOptionEnabled);
        else if (request.kind === 'audio') await markGeneratedAudio(entry.path, output, suffix, metadata);
        else await markGeneratedVideo(entry.path, output, metadata);
        const name = safeName.replace(/\.[^.]+$/, '') || 'AI生成';
        failure = 'AIGC_DESTINATION_FAILED';
        return await this.chooseAndCopy(output, name + suffix);
      } finally {
        await this.remove(output);
      }
    } catch (error) {
      // Never expose an arbitrary SDK message (paths, content and account information may be present).
      if (failure === 'AIGC_IMAGE_MARK_FAILED' && error instanceof Error &&
        (error.message === 'AIGC_IMAGE_TOO_SMALL' || error.message === 'AIGC_IMAGE_FORMAT_UNSUPPORTED' ||
          error.message === 'AIGC_UPSTREAM_METADATA' || error.message === 'AIGC_SIGNED_SOURCE' ||
          error.message === 'AIGC_METADATA_UNSUPPORTED')) return error.message;
      if (failure === 'AIGC_AUDIO_MARK_FAILED' && error instanceof Error &&
        error.message === 'AIGC_AUDIO_METADATA_UNSUPPORTED') return error.message;
      return failure;
    } finally {
      if (temporarySource) {
        try { await this.media.discardExportSource(temporarySource, requestId); }
        catch { console.warn('[generated-export] TEMP_SOURCE_CLEANUP_FAILED'); }
      }
    }
  }

  close(): void {
    this.closed = true;
    this.wakeExport = undefined;
    this.completed.clear();
    for (const download of this.pending.values()) {
      this.cancel(download.item);
      void this.remove(download.path);
    }
    this.pending.clear();
  }

  private cancel(item: webview.WebDownloadItem): void {
    try { item.cancel(); } catch {
      // 下载可能已结束。
    }
  }

  private async save(path: string, name: string): Promise<void> {
    try {
      if (await this.chooseAndCopy(path, name) === 'saved' && !this.closed) this.notify('文件已保存');
    } catch (error) {
      console.error('保存下载文件失败', error);
      if (!this.closed) this.notify('保存失败，请重试');
    }
  }

  private async chooseAndCopy(path: string, name: string): Promise<string> {
    if (this.closed) return 'cancelled';
    const options = new picker.DocumentSaveOptions();
    options.newFileNames = [name];
    const destinations = await new picker.DocumentViewPicker(this.context).save(options);
    if (!destinations[0] || this.closed) return 'cancelled';
    const file = await fileIo.open(destinations[0], fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
    let complete = false;
    try {
      await fileIo.copyFile(path, file.fd);
      if ((await fileIo.stat(file.fd)).size !== (await fileIo.stat(path)).size) throw new Error('目标文件写入未完成。');
      complete = true;
    } finally {
      if (complete) {
        await fileIo.close(file);
      } else {
        // 清空未写完的文件，清理失败也不能覆盖原始写入异常。
        try { await fileIo.truncate(file.fd, 0); } catch {}
        try { await fileIo.close(file); } catch {}
      }
    }
    return 'saved';
  }

  private async remove(path: string): Promise<void> {
    try { await fileIo.unlink(path); } catch {
      // ArkWeb 可能已经清理临时文件。
    }
  }
}
