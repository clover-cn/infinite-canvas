import { deviceInfo } from '@kit.BasicServicesKit';
import { url, util } from '@kit.ArkTS';
import { rcp } from '@kit.RemoteCommunicationKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { fileIo } from '@kit.CoreFileKit';
import { MediaTarget, NativeMedia, validMediaTarget } from './NativeMedia';
import { CloudCipherSpec, copyCloudCipher, validCloudCipher } from './CloudCipher';

const modelHeaders: string[] = [
  'accept', 'content-type', 'authorization', 'x-canvas-request-id', 'api-key', 'x-api-key', 'x-goog-api-key',
  'anthropic-version', 'anthropic-beta', 'anthropic-dangerous-direct-browser-access', 'x-dashscope-async'
];
const syncHeaders: string[] = ['authorization', 'content-type', 'x-canvas-client-id'];
const cloudSyncHeaders: string[] = ['authorization', 'content-type', 'x-canvas-epoch', 'x-canvas-reset-generation'];

function responseHeader(headers: rcp.ResponseHeaders, name: string): string | undefined {
  const value: string | string[] | undefined = headers[name];
  return typeof value === 'string' ? value : value?.[0];
}

function isSyncHost(host: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  const parts = host.split('.').map((item: string) => Number(item));
  return parts.every((part: number) => part <= 255) &&
    (parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168));
}

/** 仅对同步接口匹配配对信息中的服务端证书。 */
async function verifySyncCertificate(host: string, fingerprint: string, certificate: rcp.ValidationContext): Promise<boolean> {
  if (!certificate.x509Certs[0] || (certificate.host !== host && certificate.ip !== host)) return false;
  try {
    const data = (await certificate.x509Certs[0].getEncoded()).data;
    const digest = cryptoFramework.createMd('SHA256');
    await digest.update({ data });
    const hash = Array.from((await digest.digest()).data).map((byte: number) => byte.toString(16).padStart(2, '0')).join('');
    return hash === fingerprint;
  } catch (_) { return false; }
}

interface RequestDescriptor {
  id: string;
  url: string;
  purpose: string;
  method: string;
  headers: string[][];
  body: string | null;
  parts?: BodyPart[];
  destination?: MediaTarget;
  lanFingerprint?: string;
  cloudCipher?: CloudCipherSpec;
}

interface BodyPart {
  text?: string;
  file?: MediaTarget;
  base64?: boolean;
}

function validCloudSync(request: RequestDescriptor, endpoint: url.URL): boolean {
  if (!endpoint.pathname.includes('/v1/sync/') || request.destination || request.parts) return false;
  // 清理代际必须与服务端的非负 integer 列一致，不能把无效值丢弃后当作初始代际发送。
  for (const field of request.headers) {
    if (field[0] === 'x-canvas-reset-generation' &&
      (typeof field[1] !== 'string' || !/^(0|[1-9]\d{0,9})$/.test(field[1]) || Number(field[1]) > 2147483647)) return false;
  }
  if (!endpoint.search) return ['GET', 'POST', 'PUT', 'DELETE'].includes(request.method);
  // 仅记录清单翻页允许查询串；云服务可能部署在子路径。
  return request.method === 'GET' &&
    /\/v1\/sync\/workspaces\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/records\/page$/.test(endpoint.pathname) &&
    /^\?after=[0-9a-f]{64}$/.test(endpoint.search);
}

function respond(response: WebResourceResponse, status: number, body: string | ArrayBuffer,
  contentType: string = 'application/octet-stream', marker: string = '', retryAfter?: string): void {
  const headers: Header[] = [
    { headerKey: 'Cache-Control', headerValue: 'no-store' },
    { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' }
  ];
  if (marker) headers.push({ headerKey: marker, headerValue: '1' });
  if (status === 429 && retryAfter && /^[1-9]\d*$/.test(retryAfter) && Number(retryAfter) * 1000 <= 2147483647) {
    headers.push({ headerKey: 'Retry-After', headerValue: retryAfter });
  }
  const supported = (status >= 200 && status < 300) || (status >= 400 && status < 600);
  response.setResponseHeader(headers);
  response.setResponseMimeType(contentType.split(';')[0]);
  response.setResponseEncoding('utf-8');
  response.setResponseCode(supported ? status : 502);
  response.setReasonMessage(supported && status < 300 ? 'OK' : 'Request Failed');
  response.setResponseData(supported ? body : '');
  response.setResponseIsReady(true);
}

class RequestTicket {
  private status: number = 0;
  private contentType: string | undefined = undefined;
  private retryAfter: string | undefined = undefined;
  private head: WebResourceResponse | undefined = undefined;
  private waiting: WebResourceResponse | undefined = undefined;
  private chunk: ArrayBuffer | undefined = undefined;
  private acknowledge: (() => void) | undefined = undefined;
  private session: rcp.Session | undefined = undefined;
  private rcpRequest: rcp.Request | undefined = undefined;
  private ownSession: boolean = false;
  private finished: boolean = false;
  private failed: boolean = false;
  private cancelled: boolean = false;
  private request: RequestDescriptor;
  private media: NativeMedia;
  private getSharedSession: () => rcp.Session;
  private remove: () => void;

  private started: boolean = false;

  constructor(request: RequestDescriptor, media: NativeMedia, getSharedSession: () => rcp.Session, remove: () => void) {
    this.request = request;
    this.media = media;
    this.getSharedSession = getSharedSession;
    this.remove = remove;
  }

  reply(response: WebResourceResponse): void {
    if (this.started) {
      respond(response, 404, '');
      return;
    }
    this.started = true;
    this.head = response;
    void this.run();
  }

  next(response: WebResourceResponse): void {
    if (!this.started || this.waiting || this.head) {
      respond(response, 409, '');
      return;
    }
    if (this.chunk) {
      const data = this.chunk;
      const acknowledge = this.acknowledge;
      this.chunk = undefined;
      this.acknowledge = undefined;
      respond(response, 200, data);
      acknowledge?.();
    } else if (this.finished) {
      respond(response, this.failed ? 502 : 204, '');
      this.remove();
    } else {
      this.waiting = response;
    }
  }

  cancel(): void {
    this.cancelled = true;
    this.end(true);
    if (this.session) {
      if (this.ownSession) this.session.cancel();
      else if (this.rcpRequest) this.session.cancel(this.rcpRequest);
    }
  }

  private cloudRetryAfter(headers: rcp.ResponseHeaders): string | undefined {
    if (this.request.purpose !== 'cloud-sync') return undefined;
    return responseHeader(headers, 'retry-after') ?? responseHeader(headers, 'Retry-After');
  }

  private sendHead(): void {
    if (!this.head || this.status < 200 || this.contentType === undefined) return;
    const head = this.head;
    this.head = undefined;
    respond(head, this.status, '', this.contentType, 'x-canvas-native-stream', this.retryAfter);
  }

  private receive(data: ArrayBuffer): void | Promise<void> {
    if (this.cancelled) return;
    if (this.waiting) {
      const waiting = this.waiting;
      this.waiting = undefined;
      respond(waiting, 200, data);
      return;
    }
    // WebView 取走上一块数据后才让 RCP 继续读取。
    return new Promise<void>((resolve) => {
      this.chunk = data;
      this.acknowledge = () => resolve();
    });
  }

  private end(failed: boolean): void {
    this.finished = true;
    this.failed = failed;
    if (this.head) {
      respond(this.head, 502, '', 'text/plain', 'x-canvas-native-network-error');
      this.head = undefined;
      this.remove();
    }
    if (this.waiting) {
      respond(this.waiting, failed ? 502 : 204, '');
      this.waiting = undefined;
      this.remove();
    }
    if (failed) {
      this.chunk = undefined;
      const acknowledge = this.acknowledge;
      this.acknowledge = undefined;
      acknowledge?.();
    }
  }

  private async writeBody(parts: BodyPart[], path: string): Promise<void> {
    const output = await fileIo.open(path, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    const encoder = new util.Base64Helper();
    // 每块长度可被 3 整除，仅最后一块写 Base64 填充。
    const blockSize = 3 * Math.floor(256 * 1024 / 3);
    try {
      for (const part of parts) {
        if (this.cancelled) throw new Error('请求已取消');
        if (part.text !== undefined) {
          if (part.text.length > 0) await fileIo.write(output.fd, part.text);
          continue;
        }
        const entry = part.file ? await this.media.find(part.file) : undefined;
        if (!entry) throw new Error('参考素材不存在');
        const source = await fileIo.open(entry.path, fileIo.OpenMode.READ_ONLY);
        try {
          let remaining = entry.info.bytes;
          while (remaining > 0) {
            if (this.cancelled) throw new Error('请求已取消');
            const buffer = new ArrayBuffer(Math.min(blockSize, remaining));
            let filled = 0;
            while (filled < buffer.byteLength) {
              const chunk = new ArrayBuffer(buffer.byteLength - filled);
              const count = await fileIo.read(source.fd, chunk);
              if (count <= 0) throw new Error('参考素材读取未完成');
              new Uint8Array(buffer).set(new Uint8Array(chunk, 0, count), filled);
              filled += count;
            }
            if (part.base64) await fileIo.write(output.fd, encoder.encodeToStringSync(new Uint8Array(buffer)));
            else if (await fileIo.write(output.fd, buffer) !== buffer.byteLength) throw new Error('请求写入未完成');
            remaining -= filled;
          }
        } finally {
          await fileIo.close(source);
        }
      }
    } finally {
      await fileIo.close(output);
    }
  }

  private async run(): Promise<void> {
    let upload: string | undefined = undefined;
    let download: string | undefined = undefined;
    let decrypted: string | undefined = undefined;
    try {
      if (this.request.parts || this.request.destination) await this.media.ready();
      const headers: rcp.RequestHeaders = { 'accept': '*/*' };
      for (const field of this.request.headers) {
        const name = field[0];
        if ((this.request.purpose === 'lan-sync' || this.request.purpose === 'lan-capture') ? syncHeaders.includes(name)
          : this.request.purpose === 'cloud-sync' ? cloudSyncHeaders.includes(name)
          : this.request.purpose === 'object-upload' || this.request.purpose === 'usage' || this.request.purpose === 'feedback' ? name === 'content-type' : modelHeaders.includes(name)) headers[name] = field[1];
      }
      const method: rcp.HttpMethod = this.request.method === 'POST' ? 'POST' : this.request.method === 'PUT' ? 'PUT' : this.request.method === 'DELETE' ? 'DELETE' : this.request.method === 'HEAD' ? 'HEAD' : 'GET';
      let content: rcp.RequestContent | undefined = this.request.body ?? undefined;
      const parts = this.request.parts;
      const cipher = this.request.cloudCipher;
      if (parts) {
        const single = parts.length === 1 ? parts[0] : undefined;
        if (single?.file && !single.base64) {
          const entry = await this.media.find(single.file);
          if (!entry) throw new Error('参考素材不存在');
          if (cipher) {
            upload = this.media.temporary();
            await copyCloudCipher(entry.path, upload, cipher, true, () => !this.cancelled);
            headers['if-none-match'] = '*';
            content = new rcp.UploadFromFile(upload);
          } else content = new rcp.UploadFromFile(entry.path);
        } else {
          upload = this.media.temporary();
          await this.writeBody(parts, upload);
          content = new rcp.UploadFromFile(upload);
        }
      }
      if (this.cancelled) return;
      const lan = this.request.purpose === 'lan-sync' || this.request.purpose === 'lan-capture';
      // RCP 从 API 20 起提供独立的响应状态回调，低版本使用完整响应。
      const syncEvents = lan && (this.request.url.endsWith('/api/lan/sync/events') || this.request.url.endsWith('/api/lan/capture/events')) ||
        this.request.purpose === 'cloud-sync' && this.request.url.includes('/v1/sync/') && this.request.url.endsWith('/events');
      if (syncEvents && deviceInfo.sdkApiVersion < 20) {
        if (this.head) respond(this.head, 501, '');
        this.head = undefined;
        this.remove();
        return;
      }
      const transfer: rcp.TransferConfiguration = { autoRedirect: false };
      const largeTransfer = this.request.purpose === 'cloud-asset' ||
        this.request.purpose === 'object-upload' ||
        Boolean(this.request.destination) ||
        Boolean(this.request.parts);
      // SSE 心跳与大素材弱网传输都会超过 RCP 默认 60 秒总时限，按场景配置连接、总时限与空闲超时。
      if (syncEvents) {
        transfer.timeout = { transferMs: 30 * 60 * 1000, inactivityMs: 75 * 1000 };
      } else if (largeTransfer) {
        transfer.timeout = { connectMs: 30 * 1000, transferMs: 30 * 60 * 1000, inactivityMs: 60 * 1000 };
      } else {
        transfer.timeout = { connectMs: 30 * 1000, transferMs: 60 * 1000 };
      }
      const configuration: rcp.Configuration = { transfer };
      if (lan) {
        const host = url.URL.parseURL(this.request.url).hostname;
        const fingerprint = this.request.lanFingerprint ?? '';
        configuration.security = { remoteValidation: (value: rcp.ValidationContext) => verifySyncCertificate(host, fingerprint, value) };
      }
      const useStream = !this.request.destination &&
        this.request.purpose !== 'object-upload' &&
        this.request.purpose !== 'usage' &&
        this.request.purpose !== 'feedback' &&
        this.request.purpose !== 'cloud-asset' &&
        (this.request.purpose !== 'cloud-sync' || syncEvents) &&
        (!lan || syncEvents) &&
        deviceInfo.sdkApiVersion >= 20;
      if (useStream) {
        configuration.tracing = {
          httpEventsHandler: {
            onStatusCodeReceive: (status: number) => {
              this.status = status;
              this.sendHead();
            },
            onHeaderReceive: (headers: rcp.ResponseHeaders) => {
              this.retryAfter = this.cloudRetryAfter(headers);
              this.contentType = responseHeader(headers, 'content-type') ?? 'application/octet-stream';
              this.sendHead();
            },
            onDataReceive: (data: ArrayBuffer) => this.receive(data)
          }
        };
      }
      // 常规 HTTPS 请求复用常驻 RCP Session，避免每次同步请求重复进行 TCP/TLS 握手。
      const reusable = !lan && !useStream;
      const session = reusable ? this.getSharedSession() : rcp.createSession({ requestConfiguration: configuration });
      this.session = session;
      this.ownSession = !reusable;
      try {
        const request = new rcp.Request(this.request.url, method, headers, content);
        if (reusable) request.configuration = configuration;
        this.rcpRequest = request;
        const destination = this.request.destination;
        if (destination) {
          download = this.media.temporary();
          const output: rcp.DownloadToFile = { kind: 'file', file: download };
          request.destination = output;
        }
        const result = await session.fetch(request);
        if (this.head) {
          const contentType = responseHeader(result.headers, 'content-type') ?? 'application/octet-stream';
          const mime = contentType.split(';')[0];
          const isMedia = /^(image|audio|video)\//.test(mime) || mime === 'application/octet-stream';
          if (destination && download && isMedia && result.statusCode >= 200 && result.statusCode < 300 &&
            result.statusCode !== 204 && result.statusCode !== 205 && !this.cancelled) {
            let file = download;
            if (cipher) {
              decrypted = this.media.temporary();
              await copyCloudCipher(download, decrypted, cipher, false, () => !this.cancelled);
              if (this.cancelled) return;
              file = decrypted;
            } else {
              // 同键素材会被复用，不能将空响应或媒体片段当作完整原件。解压后的长度不与传输长度比较。
              const bytes = (await fileIo.stat(download)).size;
              if (this.cancelled) return;
              const encoding = responseHeader(result.headers, 'content-encoding') ?? responseHeader(result.headers, 'Content-Encoding');
              const identity = !encoding || encoding.trim().toLowerCase() === 'identity';
              const length = responseHeader(result.headers, 'content-length') ?? responseHeader(result.headers, 'Content-Length');
              if (!bytes || (identity && length !== undefined && Number(length) !== bytes)) throw new Error('素材下载未完成');
              if (result.statusCode === 206) {
                const range = responseHeader(result.headers, 'content-range') ?? responseHeader(result.headers, 'Content-Range');
                if (!identity || range?.trim().toLowerCase() !== 'bytes 0-' + (bytes - 1) + '/' + bytes) throw new Error('素材仅下载了部分内容');
              }
            }
            const info = await this.media.commit(destination, file, destination.key, cipher?.mime ?? contentType);
            if (this.head) respond(this.head, 200, JSON.stringify(info), 'application/json', 'x-canvas-native-stored');
          } else {
            const detail = result.body ?? (destination && download && /^(text\/|application\/json)/.test(mime)
              ? await fileIo.readText(download).catch(() => '') : '');
            if (this.head) respond(this.head, result.statusCode, detail, contentType, '', this.cloudRetryAfter(result.headers));
          }
          this.head = undefined;
          this.remove();
        }
        this.end(false);
      } finally {
        const shouldClose = this.ownSession;
        this.rcpRequest = undefined;
        this.session = undefined;
        this.ownSession = false;
        if (shouldClose) session.close();
      }
    } catch {
      this.end(true);
    } finally {
      if (upload) await this.media.discard(upload);
      if (download) await this.media.discard(download);
      if (decrypted) await this.media.discard(decrypted);
    }
  }
}

export class NativeHttp {
  private tickets: Map<string, RequestTicket> = new Map<string, RequestTicket>();
  private media: NativeMedia | undefined = undefined;
  private sharedSession: rcp.Session | undefined = undefined;

  private getSharedSession = (): rcp.Session => {
    if (!this.sharedSession) {
      this.sharedSession = rcp.createSession({ requestConfiguration: { transfer: { autoRedirect: false } } });
    }
    return this.sharedSession;
  };

  attachMedia(media: NativeMedia): void {
    this.media = media;
  }

  stage(payload: string): boolean {
    try {
      const request = JSON.parse(payload) as RequestDescriptor;
      const media = this.media;
      if (!media) return false;
      const endpoint = url.URL.parseURL(request.url);
      if (!/^[0-9a-f-]{36}$/.test(request.id) || this.tickets.has(request.id) || endpoint.protocol !== 'https:' ||
        !endpoint.hostname || endpoint.username || endpoint.password || endpoint.hash ||
        !Array.isArray(request.headers) || (request.body !== null && (typeof request.body !== 'string' ||
          (request.method !== 'POST' && !((request.purpose === 'lan-sync' || request.purpose === 'lan-capture' || request.purpose === 'cloud-sync') && request.method === 'PUT'))))) return false;
      const parts = request.parts;
      if (parts && (request.body !== null || !Array.isArray(parts) ||
        parts.some((part: BodyPart) => part.file ? !validMediaTarget(part.file) || part.text !== undefined : typeof part.text !== 'string'))) return false;
      const destination = request.destination;
      if (destination && !validMediaTarget(destination)) return false;
      const cipher = request.cloudCipher;
      if (cipher && (request.purpose !== 'cloud-asset' || !validCloudCipher(cipher))) return false;
      const supported = request.purpose === 'model' && (!destination || destination.collection === 'media') &&
        (request.method === 'POST' || request.method === 'GET' && !parts) ||
        (request.purpose === 'download' || request.purpose === 'media') && request.method === 'GET' && !parts &&
          request.headers.length === 0 && (request.purpose === 'media') === Boolean(destination) ||
        request.purpose === 'object-upload' && request.method === 'PUT' && !destination &&
          parts?.length === 1 && parts[0].file !== undefined && !parts[0].base64 ||
        request.purpose === 'usage' && request.method === 'POST' && !destination && request.body !== null &&
          endpoint.pathname.endsWith('/v1/usage') ||
        request.purpose === 'feedback' && request.method === 'POST' && !destination && request.body !== null &&
          endpoint.pathname.endsWith('/v1/feedback') ||
        request.purpose === 'cloud-sync' && validCloudSync(request, endpoint) ||
        request.purpose === 'cloud-asset' && cipher !== undefined &&
          (endpoint.search.includes('X-Amz-Signature=') || endpoint.pathname.includes('/v1/sync/objects/') && endpoint.search.includes('sig=')) &&
          request.headers.length === 0 && request.body === null &&
          (request.method === 'GET' && !parts && destination !== undefined || request.method === 'PUT' && !destination &&
            parts?.length === 1 && parts[0].file !== undefined && !parts[0].base64) ||
        isSyncHost(endpoint.hostname) && (request.purpose === 'lan-sync' && endpoint.pathname.startsWith('/api/lan/sync/') ||
          request.purpose === 'lan-capture' && endpoint.pathname.startsWith('/api/lan/capture/')) &&
          /^[a-f0-9]{64}$/.test(request.lanFingerprint ?? '') &&
          (request.method === 'GET' && !parts && (!destination || endpoint.pathname.startsWith('/api/lan/sync/media/')) ||
            request.method === 'HEAD' && !parts && !destination ||
            (request.method === 'POST' || request.method === 'PUT') && !destination);
      if (!supported) return false;
      this.tickets.set(request.id, new RequestTicket(request, media, this.getSharedSession, () => { this.tickets.delete(request.id); }));
      return true;
    } catch {
      return false;
    }
  }

  cancel(id: string): void {
    const ticket = this.tickets.get(id);
    this.tickets.delete(id);
    try { ticket?.cancel(); } catch {
      // 页面可能已关闭，丢弃原生请求在关闭后的回调。
    }
  }

  close(): void {
    for (const id of this.tickets.keys()) this.cancel(id);
    const shared = this.sharedSession;
    this.sharedSession = undefined;
    try { shared?.close(); } catch {
      // 会话可能已关闭，忽略重复释放异常。
    }
  }

  load(request: WebResourceRequest, path: string): WebResourceResponse {
    const response = new WebResourceResponse();
    if (request.isMainFrame() || request.getRequestMethod() !== 'GET') {
      respond(response, 405, '');
      return response;
    }
    const parts = path.split('/');
    const ticket = this.tickets.get(parts[0]);
    if (!ticket || (parts.length !== 1 && (parts.length !== 2 || parts[1] !== 'read'))) {
      respond(response, 404, '');
      return response;
    }
    response.setResponseIsReady(false);
    if (parts.length === 1) ticket.reply(response);
    else ticket.next(response);
    return response;
  }
}
