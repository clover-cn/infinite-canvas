// 仅对调用者新建的私有转码副本操作。输入是普通 MP4，不支持分片、扩展大小 box 或未知元数据布局。
// 不移动任何 mdat：如 moov 在前，将新 moov 写到末尾，再把旧 moov 标成 free；音视频样本和偏移不变。
export interface Mp4Stage {
  size: number;
  read(pos: number, length: number): Uint8Array;
  write(pos: number, data: Uint8Array): void;
}

const moovLimit = 16 * 1024 * 1024;
function requireBox(ok: boolean): void {
  if (!ok) throw new Error('暂不支持此 MP4 布局，未导出。');
}
function word(n: number): Uint8Array {
  return new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]);
}
function num(b: Uint8Array, i: number): number {
  return b[i] * 16777216 + b[i + 1] * 65536 + b[i + 2] * 256 + b[i + 3];
}
function code(b: Uint8Array, i: number): string {
  return String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
}
function ascii(s: string): Uint8Array {
  const data = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) data[i] = s.charCodeAt(i);
  return data;
}
function join(parts: Uint8Array[]): Uint8Array {
  let size = 0;
  for (const p of parts) size += p.length;
  requireBox(size <= moovLimit + 65536);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}
function box(tag: Uint8Array, data: Uint8Array[]): Uint8Array {
  const payload = join(data);
  return join([word(payload.length + 8), tag, payload]);
}
function children(data: Uint8Array, start: number): Uint8Array[] {
  const parts: Uint8Array[] = [];
  for (let i = start; i < data.length;) {
    requireBox(i + 8 <= data.length && parts.length < 10000);
    const n = num(data, i);
    requireBox(n >= 8 && i + n <= data.length);
    parts.push(data.subarray(i, i + n)); i += n;
  }
  return parts;
}
function unique(parts: Uint8Array[], key: string): number {
  let idx = -1;
  for (let i = 0; i < parts.length; i++) if (code(parts[i], 4) === key) {
    requireBox(idx < 0); idx = i;
  }
  return idx;
}
function put(parts: Uint8Array[], key: string, data: Uint8Array): void {
  const i = unique(parts, key);
  if (i < 0) parts.push(data); else parts[i] = data;
}
function newMeta(old: Uint8Array | undefined, value: Uint8Array): Uint8Array {
  const head = box(ascii('hdlr'), [word(0), word(0), ascii('mdta'), new Uint8Array(13)]);
  const items: Uint8Array[] = [];
  const list: Uint8Array[] = [];
  let parts: Uint8Array[] = [head];
  if (old !== undefined) {
    requireBox(old.length >= 12 && num(old, 8) === 0);
    const original = children(old, 12);
    const hi = unique(original, 'hdlr'), ki = unique(original, 'keys'), li = unique(original, 'ilst');
    requireBox(hi >= 0 && original[hi].length >= 24 && li >= 0);
    const kind = code(original[hi], 16);
    const entries = children(original[li], 8);
    if (kind === 'mdta') {
      requireBox(ki >= 0 && original[ki].length >= 16 && num(original[ki], 8) === 0);
      const names = children(original[ki], 16);
      requireBox(names.length === num(original[ki], 12));
      for (const k of names) {
        requireBox(!(code(k, 4) === 'mdta' && k.length === 12 && code(k, 8) === 'AIGC'));
        items.push(k);
      }
      for (const item of entries) {
        requireBox(num(item, 4) >= 1 && num(item, 4) <= names.length);
        list.push(item);
      }
      parts = original;
    } else {
      // 仅转换私有转码器常见的空 iTunes meta 或编码器名称；其他自定义标记不丢弃，直接拒绝。
      requireBox(kind === 'mdir' && original.length === 2 && ki < 0 && entries.length <= 1);
      if (entries.length) {
        const text = children(entries[0], 8);
        requireBox(code(entries[0], 4) === '\u00a9too' && text.length === 1 &&
          code(text[0], 4) === 'data' && text[0].length >= 16 && num(text[0], 8) === 1);
        items.push(box(ascii('mdta'), [ascii('encoder')]));
        list.push(box(word(1), [text[0]]));
      }
    }
  }
  items.push(box(ascii('mdta'), [ascii('AIGC')]));
  list.push(box(word(items.length), [box(ascii('data'), [word(1), word(0), value])]));
  put(parts, 'keys', box(ascii('keys'), [word(0), word(items.length), join(items)]));
  put(parts, 'ilst', box(ascii('ilst'), list));
  return box(ascii('meta'), [word(0), join(parts)]);
}
export function insertAigcIntoPrivateMp4(stage: Mp4Stage, value: Uint8Array): void {
  requireBox(value.length > 0 && value.length <= 16384 && stage.size > 0 && stage.size < 0xffffff00);
  let moviePos = -1, movieSize = 0, mdats = 0, count = 0;
  for (let p = 0; p < stage.size;) {
    requireBox(++count < 10000 && p + 8 <= stage.size);
    const header = stage.read(p, 8);
    requireBox(header.length === 8);
    const size = num(header, 0), kind = code(header, 4);
    requireBox(size >= 8 && p + size <= stage.size && (p !== 0 || kind === 'ftyp'));
    if (kind === 'moov') { requireBox(moviePos < 0 && size <= moovLimit); moviePos = p; movieSize = size; }
    else if (kind === 'mdat') mdats++;
    else requireBox(kind === 'ftyp' || kind === 'free' || kind === 'skip' || kind === 'wide');
    p += size;
  }
  requireBox(moviePos >= 0 && mdats > 0);
  const movie = stage.read(moviePos, movieSize);
  requireBox(movie.length === movieSize);
  const tracks = children(movie, 8);
  requireBox(unique(tracks, 'mvex') < 0 && tracks.some((a: Uint8Array) => code(a, 4) === 'trak'));
  const ui = unique(tracks, 'udta');
  const udta = ui < 0 ? [] as Uint8Array[] : children(tracks[ui], 8);
  const mi = unique(udta, 'meta');
  put(udta, 'meta', newMeta(mi < 0 ? undefined : udta[mi], value));
  put(tracks, 'udta', box(ascii('udta'), udta));
  const next = box(ascii('moov'), tracks);
  // Always append first: the original chunk tables remain correct, including faststart inputs.
  requireBox(stage.size + next.length < 0xffffffff);
  stage.write(stage.size, next);
  stage.write(moviePos + 4, ascii('free'));
}
