import { common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { util } from '@kit.ArkTS';
import { webview, WebNetErrorList } from '@kit.ArkWeb';
import { relationalStore } from '@kit.ArkData';
import { fileIo } from '@kit.CoreFileKit';

const blockSize = 256 * 1024;
const temporaryReferencePrefix = '__native_request_ref__:';

export interface MediaTarget {
  collection: string;
  key: string;
}

export interface MediaInfo {
  key: string;
  name: string;
  mimeType: string;
  bytes: number;
}

export interface MediaEntry {
  info: MediaInfo;
  path: string;
}

export function validMediaTarget(target: MediaTarget): boolean {
  return (target.collection === 'images' || target.collection === 'media') && typeof target.key === 'string' && target.key.length > 0;
}

export function isMediaMetadataRequest(path: string, method: string): boolean {
  return (method === 'GET' || method === 'HEAD') && /^(images|media)(\/[^/]+\/info)?$/.test(path);
}

export class NativeMedia {
  private context: common.UIAbilityContext;
  private directory: string;
  private database: Promise<relationalStore.RdbStore> | undefined = undefined;
  private active: Set<webview.WebSchemeHandlerRequest> = new Set();

  constructor(context: common.UIAbilityContext) {
    this.context = context;
    this.directory = context.filesDir + '/canvas-media';
  }

  private getDatabase(): Promise<relationalStore.RdbStore> {
    if (this.database) return this.database;
    const opening = this.open();
    this.database = opening;
    void opening.catch((error: BusinessError) => {
      if (this.database === opening) this.database = undefined;
      console.error('打开私有媒体索引失败', error);
    });
    return opening;
  }

  private async open(): Promise<relationalStore.RdbStore> {
    if (!await fileIo.access(this.directory)) await fileIo.mkdir(this.directory);
    const config: relationalStore.StoreConfig = { name: 'canvas-media.db', securityLevel: relationalStore.SecurityLevel.S1 };
    const database = await relationalStore.getRdbStore(this.context, config);
    await database.executeSql('CREATE TABLE IF NOT EXISTS media (collection TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, file TEXT NOT NULL, PRIMARY KEY (collection, key))');
    try {
      await this.cleanTemporaryFiles(database);
    } catch (error) {
      console.warn('清理上次退出留下的临时素材失败', error);
    }
    return database;
  }

  private async cleanTemporaryFiles(database: relationalStore.RdbStore): Promise<void> {
    const cursor = await database.querySql('SELECT file FROM media WHERE substr(key, 1, ?) = ?', [temporaryReferencePrefix.length, temporaryReferencePrefix]);
    try {
      while (cursor.goToNextRow()) await this.discard(this.directory + '/' + cursor.getString(0));
    } finally {
      cursor.close();
    }
    await database.executeSql('DELETE FROM media WHERE substr(key, 1, ?) = ?', [temporaryReferencePrefix.length, temporaryReferencePrefix]);
    for (const file of await fileIo.listFile(this.directory)) {
      if (/^[0-9a-f-]{36}\.part$/.test(file)) await this.discard(this.directory + '/' + file);
    }
  }

  async discardExportSource(target: MediaTarget, requestId: string): Promise<void> {
    if (!validMediaTarget(target) || target.key !== temporaryReferencePrefix + 'export:' + requestId) return;
    const database = await this.getDatabase();
    const entry = this.rows(database, target.collection, target.key)[0];
    database.executeSync('DELETE FROM media WHERE collection = ? AND key = ?', [target.collection, target.key]);
    if (entry) await this.discard(entry.path);
  }

  async ready(): Promise<void> {
    await this.getDatabase();
  }

  temporary(): string {
    return this.directory + '/' + util.generateRandomUUID() + '.part';
  }

  private rows(database: relationalStore.RdbStore, collection: string, key?: string): MediaEntry[] {
    const where = key === undefined ? 'collection = ?' : 'collection = ? AND key = ?';
    const args = key === undefined ? [collection] : [collection, key];
    const cursor = database.querySqlSync('SELECT key, name, mime, bytes, file FROM media WHERE ' + where, args);
    const entries: MediaEntry[] = [];
    try {
      while (cursor.goToNextRow()) {
        const path = this.directory + '/' + cursor.getString(4);
        const rowKey = cursor.getString(0);
        if ((key === undefined && rowKey.startsWith(temporaryReferencePrefix)) || !fileIo.accessSync(path)) continue;
        const info: MediaInfo = { key: rowKey, name: cursor.getString(1), mimeType: cursor.getString(2), bytes: cursor.getLong(3) };
        entries.push({ info, path });
      }
      return entries;
    } finally {
      cursor.close();
    }
  }

  async find(target: MediaTarget): Promise<MediaEntry | undefined> {
    if (!validMediaTarget(target)) return undefined;
    return this.rows(await this.getDatabase(), target.collection, target.key)[0];
  }

  async commit(target: MediaTarget, temp: string, name: string, type: string): Promise<MediaInfo> {
    if (!validMediaTarget(target)) throw new Error('无效的素材键');
    const database = await this.getDatabase();
    const existing = this.rows(database, target.collection, target.key)[0];
    if (existing) return existing.info;
    const file = util.generateRandomUUID();
    const path = this.directory + '/' + file;
    const mime = type.split(';')[0].toLowerCase();
    const mimeType = /^(image|audio|video)\/[a-z0-9.+_-]+$/.test(mime) ? mime : 'application/octet-stream';
    const bytes = fileIo.statSync(temp).size;
    fileIo.renameSync(temp, path);
    let indexed = false;
    try {
      database.executeSync('INSERT OR REPLACE INTO media VALUES (?, ?, ?, ?, ?, ?)', [target.collection, target.key, name, mimeType, bytes, file]);
      indexed = true;
      return { key: target.key, name, mimeType, bytes };
    } finally {
      if (!indexed) await this.discard(path);
    }
  }

  async discard(path: string): Promise<void> {
    try { await fileIo.unlink(path); } catch {
      // 文件可能已提交或尚未创建。
    }
  }

  stop(request: webview.WebSchemeHandlerRequest): void {
    this.active.delete(request);
  }

  private headers(request: webview.WebSchemeHandlerRequest, name: string): string {
    return request.getHeader().find((header: webview.WebHeader) => header.headerKey.toLowerCase() === name)?.headerValue ?? '';
  }

  private respond(handler: webview.WebResourceHandler, status: number, mime: string, length: number, contentRange: string = ''): void {
    const response = new webview.WebSchemeHandlerResponse();
    response.setNetErrorCode(WebNetErrorList.NET_OK);
    response.setStatus(status);
    response.setStatusText(status === 200 ? 'OK' : status === 206 ? 'Partial Content' : status === 204 ? 'No Content' : 'Storage Error');
    response.setMimeType(mime);
    response.setHeaderByName('Content-Type', mime, false);
    response.setHeaderByName('Content-Length', String(length), false);
    response.setHeaderByName('Cache-Control', 'no-store', false);
    response.setHeaderByName('X-Content-Type-Options', 'nosniff', false);
    response.setHeaderByName('Content-Security-Policy', 'sandbox', false);
    if (contentRange) response.setHeaderByName('Content-Range', contentRange, false);
    if (mime !== 'application/json') response.setHeaderByName('Accept-Ranges', 'bytes', false);
    handler.didReceiveResponse(response);
  }

  loadMetadata(request: WebResourceRequest, path: string): WebResourceResponse {
    const response = new WebResourceResponse();
    response.setResponseIsReady(false);
    void this.replyMetadata(request, response, path);
    return response;
  }

  private async replyMetadata(request: WebResourceRequest, response: WebResourceResponse, path: string): Promise<void> {
    let status = 404;
    let body = '';
    try {
      if (!request.isMainFrame()) {
        const parts = path.split('/');
        const database = await this.getDatabase();
        if (parts.length === 1) {
          body = JSON.stringify(this.rows(database, parts[0]).map((entry: MediaEntry) => entry.info));
          status = 200;
        } else {
          const entry = this.rows(database, parts[0], decodeURIComponent(parts[1]))[0];
          if (entry) {
            body = JSON.stringify(entry.info);
            status = 200;
          }
        }
      }
    } catch (error) {
      console.error('读取私有媒体索引失败', error);
      status = 500;
    }
    const headers: Header[] = [
      { headerKey: 'Cache-Control', headerValue: 'no-store' },
      { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' }
    ];
    response.setResponseHeader(headers);
    response.setResponseEncoding('utf-8');
    response.setResponseMimeType('application/json');
    response.setResponseCode(status);
    response.setReasonMessage(status === 200 ? 'OK' : status === 404 ? 'Not Found' : 'Storage Error');
    response.setResponseData(request.getRequestMethod() === 'HEAD' ? '' : body);
    response.setResponseIsReady(true);
  }

  private async importBlob(request: webview.WebSchemeHandlerRequest, target: MediaTarget): Promise<void> {
    const body = request.getHttpBodyStream();
    if (!body) throw new Error('缺少导入文件');
    const name = decodeURIComponent(this.headers(request, 'x-canvas-file-name')) || target.key;
    const type = this.headers(request, 'content-type');
    const temp = this.temporary();
    try {
      await body.initialize();
      const file = await fileIo.open(temp, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      try {
        while (!body.isEof()) {
          if (!this.active.has(request)) throw new Error('导入已取消');
          const data = await body.read(blockSize);
          if (data.byteLength === 0) {
            if (body.isEof()) break;
            throw new Error('导入未完成');
          }
          if (await fileIo.write(file.fd, data) !== data.byteLength) throw new Error('写入未完成');
        }
        await fileIo.fsync(file.fd);
      } finally {
        await fileIo.close(file);
      }
      if (!this.active.has(request)) return;
      await this.commit(target, temp, name, type);
    } finally {
      await this.discard(temp);
    }
  }

  private async readFile(request: webview.WebSchemeHandlerRequest, handler: webview.WebResourceHandler, entry: MediaEntry): Promise<void> {
    const bytes = entry.info.bytes;
    const header = this.headers(request, 'range');
    const range = /^bytes=(\d*)-(\d*)$/.exec(header);
    const first = !range ? 0 : range[1] ? Number(range[1]) : Math.max(0, bytes - Number(range[2]));
    const last = range && range[1] && range[2] ? Math.min(bytes - 1, Number(range[2])) : bytes - 1;
    if (header && (!range || last < first || !Number.isSafeInteger(first))) {
      this.respond(handler, 416, 'text/plain', 0, 'bytes */' + bytes);
      handler.didFinish();
      return;
    }
    this.respond(handler, range ? 206 : 200, entry.info.mimeType, last - first + 1,
      range ? 'bytes ' + first + '-' + last + '/' + bytes : '');
    if (request.getRequestMethod() !== 'HEAD' && last >= first) {
      const file = await fileIo.open(entry.path, fileIo.OpenMode.READ_ONLY);
      try {
        fileIo.lseek(file.fd, first);
        let remaining = last - first + 1;
        while (remaining > 0 && this.active.has(request)) {
          const data = new ArrayBuffer(Math.min(blockSize, remaining));
          const count = await fileIo.read(file.fd, data);
          if (count <= 0) throw new Error('读取未完成');
          if (!this.active.has(request)) return;
          handler.didReceiveResponseBody(count === data.byteLength ? data : data.slice(0, count));
          remaining -= count;
        }
      } finally {
        await fileIo.close(file);
      }
    }
    if (this.active.has(request)) handler.didFinish();
  }

  async handle(request: webview.WebSchemeHandlerRequest, handler: webview.WebResourceHandler, path: string): Promise<void> {
    this.active.add(request);
    try {
      const parts = path.split('/');
      const collection = parts[0];
      const key = parts[1] ? decodeURIComponent(parts[1]) : '';
      const target: MediaTarget = { collection, key };
      if ((collection !== 'images' && collection !== 'media') || parts.length > 3) throw new Error('无效的素材路径');
      const method = request.getRequestMethod();
      const database = await this.getDatabase();
      if (!this.active.has(request)) return;
      if (method === 'POST' && parts.length === 2 && validMediaTarget(target)) {
        await this.importBlob(request, target);
      } else if (method === 'DELETE' && parts.length <= 2) {
        const entries = this.rows(database, collection, key || undefined);
        database.executeSync(key ? 'DELETE FROM media WHERE collection = ? AND key = ?' :
          'DELETE FROM media WHERE collection = ? AND substr(key, 1, ?) <> ?',
          key ? [collection, key] : [collection, temporaryReferencePrefix.length, temporaryReferencePrefix]);
        for (const entry of entries) await this.discard(entry.path);
      } else if (method === 'GET' || method === 'HEAD') {
        const entry = this.rows(database, collection, key)[0];
        if (entry && parts.length === 2) {
          await this.readFile(request, handler, entry);
          return;
        }
        this.respond(handler, 404, 'text/plain', 0);
        handler.didFinish();
        return;
      } else {
        this.respond(handler, 405, 'text/plain', 0);
        handler.didFinish();
        return;
      }
      if (this.active.has(request)) {
        this.respond(handler, 204, 'text/plain', 0);
        handler.didFinish();
      }
    } catch {
      if (this.active.has(request)) {
        try { handler.didFail(WebNetErrorList.ERR_FAILED); } catch {
          // WebView 可能已离开页面。
        }
      }
    } finally {
      this.active.delete(request);
    }
  }
}
