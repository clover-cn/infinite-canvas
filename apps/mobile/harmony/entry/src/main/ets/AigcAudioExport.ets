import { fileIo } from '@kit.CoreFileKit';
import { ascii, readAt } from './AigcImageExport';

const invalid = 'AIGC_AUDIO_MARK_FAILED';
const unsupported = 'AIGC_AUDIO_METADATA_UNSUPPORTED';
const blockSize = 256 * 1024;

function layerThree(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 255 && (bytes[1] & 0xe6) === 0xe2 &&
    (bytes[1] & 0x18) !== 8 && (bytes[2] & 12) !== 12 && bytes[2] < 240;
}

/** 先识别容器，裸音频沿用声明的类型，避免把采样值误判成帧头。 */
export async function audioSuffix(path: string, mime: string, name: string): Promise<string> {
  if (/^audio\/(pcm|l16|x-pcm|raw)$/i.test(mime)) return '';
  const source = await fileIo.open(path, fileIo.OpenMode.READ_ONLY);
  try {
    const size = (await fileIo.stat(source.fd)).size;
    const head = await readAt(source.fd, 0, Math.min(size, 12));
    const signature = ascii(head);
    if (signature.startsWith('RIFF') && signature.slice(8) === 'WAVE') return '.wav';
    if (/^(OggS|fLaC|....ftyp)/.test(signature)) return '';
    if (signature.startsWith('ID3')) {
      const start = 10 + tagSize(head);
      if (start + 4 <= size && layerThree(await readAt(source.fd, start, 4))) return '.mp3';
      if (/^audio\/(aac|x-aac)$/i.test(mime)) return '';
      throw new Error(invalid);
    }
    if (layerThree(head)) return '.mp3';
    if (/^audio\/(mpeg|mp3|x-mp3|wav|wave|x-wav)$/i.test(mime) || /\.(mp3|wav)$/i.test(name)) throw new Error(invalid);
    return '';
  } finally {
    await fileIo.close(source);
  }
}

function tagSize(head: Uint8Array): number {
  if (head.length < 10 || head.slice(6, 10).some((n: number) => n >= 128)) throw new Error(invalid);
  return (head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9];
}

function setTagSize(bytes: Uint8Array, at: number, size: number): void {
  if (size >= 0x10000000) throw new Error(invalid);
  for (let i = 3; i >= 0; i--) {
    bytes[at + i] = size & 127;
    size >>>= 7;
  }
}

function putText(bytes: Uint8Array, at: number, value: string): void {
  for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i);
}

/** 只扫描元数据区，跨块检查已有来源标识及签名，兼顾双字节文本。 */
async function checkMetadata(fd: number, start: number, end: number): Promise<void> {
  let tail = '';
  for (let pos = start; pos < end; pos += blockSize) {
    const part = tail + ascii(await readAt(fd, pos, Math.min(blockSize, end - pos))).replace(/\x00/g, '');
    if (/AIGC|C2PA/i.test(part)) throw new Error(unsupported);
    tail = part.slice(-3);
  }
}

interface AudioEdit {
  header: Uint8Array;
  resume: number;
  insertAt: number;
  field: Uint8Array;
}

/** 保留原标签版本、帧和填充，在最前面加入自定义文本帧。 */
async function mp3Edit(fd: number, size: number, metadata: string): Promise<AudioEdit> {
  const header = await readAt(fd, 0, 10);
  const tagged = ascii(header.slice(0, 3)) === 'ID3';
  const resume = tagged ? 10 : 0;
  if (!tagged) header.set([73, 68, 51, 3, 0, 0, 0, 0, 0, 0]);
  if ((header[3] !== 3 && header[3] !== 4) || header[4] || header[5]) throw new Error(unsupported);
  const length = tagSize(header);
  if (resume + length + 4 > size || !layerThree(await readAt(fd, resume + length, 4))) throw new Error(invalid);
  await checkMetadata(fd, resume, resume + length);
  const field = new Uint8Array(16 + metadata.length);
  putText(field, 0, 'TXXX');
  if (header[3] === 4) setTagSize(field, 4, field.length - 10);
  else new DataView(field.buffer).setUint32(4, field.length - 10);
  putText(field, 11, 'AIGC');
  putText(field, 16, metadata);
  setTagSize(header, 6, length + field.length);
  return { header, resume, insertAt: resume, field };
}

/** 在采样数据前加入独立的列表，原有格式块、元数据和采样数据保持原样。 */
async function wavEdit(fd: number, size: number, metadata: string): Promise<AudioEdit> {
  const header = await readAt(fd, 0, 12);
  const view = new DataView(header.buffer);
  if (ascii(header.slice(0, 4)) !== 'RIFF' || ascii(header.slice(8)) !== 'WAVE' ||
    view.getUint32(4, true) + 8 !== size) throw new Error(invalid);
  let format = false;
  let insertAt = 0;
  for (let pos = 12; pos < size;) {
    const chunk = await readAt(fd, pos, 8);
    const id = ascii(chunk.slice(0, 4));
    const count = new DataView(chunk.buffer).getUint32(4, true);
    const next = pos + 8 + count + (count & 1);
    if (next > size) throw new Error(invalid);
    if (id === 'fmt ') format = count >= 16;
    else if (id === 'data') {
      if (!format || !count || insertAt) throw new Error(invalid);
      insertAt = pos;
    } else {
      if (/^(id3 |C2PA|AIGC)$/i.test(id)) throw new Error(unsupported);
      await checkMetadata(fd, pos + 8, pos + 8 + count);
    }
    pos = next;
  }
  if (!insertAt) throw new Error(invalid);
  const length = metadata.length + 1;
  const field = new Uint8Array(20 + length + (length & 1));
  const list = new DataView(field.buffer);
  putText(field, 0, 'LIST');
  list.setUint32(4, field.length - 8, true);
  putText(field, 8, 'INFOAIGC');
  list.setUint32(16, length, true);
  putText(field, 20, metadata);
  if (size + field.length - 8 > 0xffffffff) throw new Error(invalid);
  view.setUint32(4, size + field.length - 8, true);
  return { header, resume: 12, insertAt, field };
}

async function write(fd: number, bytes: Uint8Array): Promise<void> {
  if (await fileIo.write(fd, bytes.buffer) !== bytes.length) throw new Error(invalid);
}

async function copyRange(source: number, dest: number, start: number, end: number): Promise<void> {
  for (let pos = start; pos < end; pos += blockSize) {
    await write(dest, await readAt(source, pos, Math.min(blockSize, end - pos)));
  }
}

/** 按块复制到临时文件，回读整个标识字段及容器头后才能交给系统选择器。 */
export async function markGeneratedAudio(path: string, output: string, suffix: string, metadata: string): Promise<void> {
  const source = await fileIo.open(path, fileIo.OpenMode.READ_ONLY);
  try {
    const size = (await fileIo.stat(source.fd)).size;
    const edit = suffix === '.mp3' ? await mp3Edit(source.fd, size, metadata) : await wavEdit(source.fd, size, metadata);
    const dest = await fileIo.open(output, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    try {
      await write(dest.fd, edit.header);
      await copyRange(source.fd, dest.fd, edit.resume, edit.insertAt);
      await write(dest.fd, edit.field);
      await copyRange(source.fd, dest.fd, edit.insertAt, size);
      const added = edit.header.length - edit.resume;
      if ((await fileIo.stat(dest.fd)).size !== size + added + edit.field.length ||
        ascii(await readAt(dest.fd, 0, edit.header.length)) !== ascii(edit.header) ||
        ascii(await readAt(dest.fd, edit.insertAt + added, edit.field.length)) !== ascii(edit.field)) throw new Error(invalid);
    } finally {
      await fileIo.close(dest);
    }
  } finally {
    await fileIo.close(source);
  }
}
