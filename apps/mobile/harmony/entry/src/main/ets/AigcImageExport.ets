import { text, drawing } from '@kit.ArkGraphics2D';
import { image } from '@kit.ImageKit';
import { fileIo } from '@kit.CoreFileKit';
import { zlib } from '@kit.BasicServicesKit';
import { WebpTransfer, metadataError, signedSource, ordinaryExif, ordinaryXmp } from './WebpMetadata';

import BuildProfile from 'entry/BuildProfile';

// 系统构建产生的 HAP 常量；网页参数本身不能决定省略标识。
function debugImageLabelOption(mode: string, debug: boolean): boolean {
  return mode === 'debug' && debug === true;
}
export const debugImageLabelOptionEnabled = debugImageLabelOption(BuildProfile.BUILD_MODE_NAME, BuildProfile.DEBUG);

const pngSignature = '89504e470d0a1a0a';
const pngEnd = '0000000049454e44ae426082';
const upstream = 'AIGC_UPSTREAM_METADATA';

function hex(bytes: Uint8Array): string {
  return Array.from(bytes).map((byte: number) => byte.toString(16).padStart(2, '0')).join('');
}

// Only on a private seekable descriptor dedicated to this job.
async function readAt(fd: number, offset: number, length: number): Promise<Uint8Array> {
  fileIo.lseek(fd, offset, fileIo.WhenceType.SEEK_SET);
  const bytes = new Uint8Array(length);
  let done = 0;
  while (done < length) {
    const part = new ArrayBuffer(length - done);
    const count = await fileIo.read(fd, part);
    if (count <= 0) throw new Error('图片数据不完整，未导出。');
    bytes.set(new Uint8Array(part, 0, count), done);
    done += count;
  }
  return bytes;
}

function ascii(bytes: Uint8Array): string {
  return Array.from(bytes).map((byte: number) => String.fromCharCode(byte)).join('');
}

function unsupported(reason: string): Error {
  // Only fixed container/validation reasons reach the log, never names, keys, raw bytes or SDK errors.
  console.warn('[generated-export] image-check=' + reason);
  return new Error('AIGC_IMAGE_FORMAT_UNSUPPORTED');
}

async function checkWebp(fd: number, length: number, riff: Uint8Array, meta: WebpTransfer): Promise<string> {
  // Allow only the static pixel-bearing RIFF subset. Even after a valid frame, scan to EOF for metadata.
  if (new DataView(riff.buffer).getUint32(4, true) + 8 !== length) throw unsupported('webp-length');
  let extended = false, alpha = false, frame = false, flags = 0, actual = 0;
  let exifAt = 0, exifSize = 0, xmpAt = 0, xmpSize = 0;
  for (let pos = 12; pos < length;) {
    if (length - pos < 8) throw unsupported('webp-chunk');
    const header = await readAt(fd, pos, 8);
    const type = ascii(header.slice(0, 4)), size = new DataView(header.buffer).getUint32(4, true);
    const next = pos + 8 + size + size % 2;
    if (next > length || (size % 2 && (await readAt(fd, next - 1, 1))[0] !== 0)) throw unsupported('webp-chunk');
    if (type === 'ANIM' || type === 'ANMF') throw unsupported('webp-animation');
    if (type === 'C2PA') throw signedSource();
    if (type === 'EXIF' || type === 'XMP ' || type === 'ICCP') {
      const bit = type === 'EXIF' ? 8 : type === 'XMP ' ? 4 : 32;
      if ((actual & bit) !== 0 || !size) throw metadataError('webp-metadata-layout');
      actual |= bit;
      if (type === 'EXIF') { exifAt = pos + 8; exifSize = size; }
      if (type === 'XMP ') { xmpAt = pos + 8; xmpSize = size; }
      pos = next;
      continue; // Check all chunk headers for content credentials before inspecting ordinary fields.
    }
    if (type === 'VP8X') {
      if (pos !== 12 || size !== 10) throw unsupported('webp-extended-header');
      const ext = await readAt(fd, pos + 8, 10);
      flags = ext[0];
      if (ext[0] & 0x02) throw unsupported('webp-animation');
      if ((ext[0] & ~0x3c) || ext[1] || ext[2] || ext[3]) throw unsupported('webp-profile-or-extension');
      extended = true;
    } else if (type === 'ALPH') {
      if (!extended || alpha || frame || size < 1) throw unsupported('webp-alpha');
      alpha = true;
    } else if (type === 'VP8 ' || type === 'VP8L') {
      if (frame || (type === 'VP8L' && alpha) || size < (type === 'VP8L' ? 5 : 10)) throw unsupported('webp-frame');
      const sig = await readAt(fd, pos + 8, type === 'VP8L' ? 5 : 6);
      if (type === 'VP8L' ? (sig[0] !== 0x2f || (sig[4] >>> 5) !== 0) :
        ((sig[0] & 1) !== 0 || sig[3] !== 0x9d || sig[4] !== 0x01 || sig[5] !== 0x2a)) throw unsupported('webp-bitstream');
      frame = true;
    } else {
      // No opaque, colour profile or provenance chunks may be flattened into an untagged PNG.
      throw unsupported('webp-profile-or-extension');
    }
    pos = next;
  }
  if (!frame) throw unsupported('webp-frame');
  if ((flags & 0x2c) !== actual) throw metadataError('webp-metadata-flags');
  if (actual & 32) throw metadataError('webp-icc-profile'); // Reattaching an ICC after decode may change displayed colours.
  if (exifSize > 256 * 1024 || xmpSize > 256 * 1024) throw metadataError('webp-metadata-size');
  if (exifAt) meta.exif = ordinaryExif(await readAt(fd, exifAt, exifSize));
  if (xmpAt) meta.xmp = ordinaryXmp(await readAt(fd, xmpAt, xmpSize));
  return 'image/webp';
}

async function checkSource(fd: number, length: number, meta: WebpTransfer): Promise<string> {
  if (length < 8) throw unsupported('short-file');
  const prefix = await readAt(fd, 0, 8);
  if (length >= 12 && ascii(prefix.slice(0, 4)) === 'RIFF' && ascii(await readAt(fd, 8, 4)) === 'WEBP') return checkWebp(fd, length, prefix, meta);
  if (hex(prefix) === pngSignature) {
    for (let pos = 8; pos + 12 <= length;) {
      const header = await readAt(fd, pos, 8);
      const size = new DataView(header.buffer).getUint32(0);
      const type = ascii(header.slice(4));
      if (size > length - pos - 12) break;
      if (type === 'acTL') throw unsupported('png-animation');
      if (type === 'eXIf' || type === 'caBX') throw new Error(upstream);
      if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
        // PNG keywords are at most 79 bytes, including for compressed text.
        const keyword = ascii(await readAt(fd, pos + 8, Math.min(80, size))).split('\0')[0].toLowerCase();
        if (keyword.includes('aigc') || keyword === 'xml:com.adobe.xmp') throw new Error(upstream);
      }
      if (type === 'IEND' && size === 0 && pos + 12 === length) return 'image/png';
      pos += size + 12;
    }
    throw unsupported('png-structure');
  } else if (prefix[0] === 0xff && prefix[1] === 0xd8) {
    // Do not re-encode and accidentally erase an upstream XMP, EXIF or signed provenance packet.
    for (let pos = 2; pos + 4 <= length;) {
      const header = await readAt(fd, pos, 4);
      if (header[0] !== 0xff) break;
      const marker = header[1];
      if (marker === 0xff) { pos++; continue; }
      const size = (header[2] << 8) | header[3];
      if (size < 2 || pos + 2 + size > length) break;
      if (marker === 0xda) return 'image/jpeg';
      if (marker === 0xe1) {
        const block = await readAt(fd, pos + 4, size - 2);
        if (ascii(block.slice(0, 6)) !== 'Exif\0\0' || ascii(block).replace(/\0/g, '').toUpperCase().includes('AIGC')) throw new Error(upstream);
      } else if (marker === 0xeb || marker === 0xed) throw new Error(upstream);
      pos += 2 + size;
    }
    throw unsupported('jpeg-structure');
  }
  if (ascii(prefix.slice(0, 3)) === 'GIF') throw unsupported('gif');
  if (ascii(prefix.slice(4, 8)) === 'ftyp') {
    const brand = length >= 12 ? ascii(await readAt(fd, 8, 4)) : '';
    throw unsupported(brand === 'avif' || brand === 'avis' ? 'avif' : 'isobmff');
  }
  throw unsupported('unrecognized-container');
}

export interface AiLabelStamp {
  pixels: image.PixelMap;
  left: number;
  top: number;
}

function labelParagraph(fontSize: number, shade: number, width: number): text.Paragraph {
  const builder = new text.ParagraphBuilder({}, text.FontCollection.getGlobalInstance());
  builder.pushStyle({ color: { alpha: 255, red: shade, green: shade, blue: shade }, fontSize, fontWeight: text.FontWeight.W600 });
  builder.addText('AI生成');
  builder.popStyle();
  const label = builder.build();
  label.layoutSync(width);
  return label;
}

// Measure actual rasterized glyphs (not the em size or the paragraph line box).
export async function createAiLabelStamp(width: number, height: number): Promise<AiLabelStamp> {
  const short = Math.min(width, height);
  const minInk = Math.max(8, Math.ceil(short * 0.05)), targetInk = Math.max(minInk, Math.ceil(short * 0.053));
  const margin = Math.max(2, Math.ceil(short * 0.015));
  let font = Math.max(10, Math.round(targetInk * 1.12));
  for (let attempt = 0; attempt < 4; attempt++) {
    const face = labelParagraph(font, 255, width);
    const edge = Math.max(1, Math.round(targetInk * 0.035)), pad = edge + Math.ceil(font / 4);
    const size: image.Size = { width: Math.ceil(face.getLongestLine()) + 2 * pad, height: Math.ceil(face.getHeight()) + 2 * pad };
    if (face.getLineCount() !== 1 || size.width <= 2 * pad || size.height <= 2 * pad) throw new Error('AIGC_IMAGE_TOO_SMALL');
    const rgba = new Uint8Array(size.width * size.height * 4);
    const stamp = await image.createPixelMap(rgba.buffer, { size, editable: true,
      pixelFormat: image.PixelMapFormat.RGBA_8888, alphaType: image.AlphaType.PREMUL });
    let keep = false;
    try {
      const canvas = new drawing.Canvas(stamp);
      face.paint(canvas, pad, pad);
      await stamp.readPixels({ pixels: rgba.buffer, offset: 0, stride: 4 * size.width, region: { x: 0, y: 0, size } });
      let l = size.width, t = size.height, r = -1, b = -1, first = size.height, last = -1;
      for (let y = 0; y < size.height; y++) {
        for (let x = 0; x < size.width; x++) {
          const alpha = rgba[(y * size.width + x) * 4 + 3];
          if (alpha === 0) continue;
          l = Math.min(l, x); r = Math.max(r, x); t = Math.min(t, y); b = Math.max(b, y);
          if (alpha >= 128) { first = Math.min(first, y); last = y; }
        }
      }
      const ink = last - first + 1;
      if (ink <= 0) throw new Error('AIGC_IMAGE_MARK_FAILED');
      if (ink < minInk || (ink > targetInk && attempt < 3)) {
        const next = Math.round(font * targetInk / ink);
        font = ink < minInk ? Math.max(font + 1, next) : Math.min(font - 1, next);
        continue;
      }
      const crop: image.Region = { x: l - edge, y: t - edge, size: { width: r - l + 1 + 2 * edge, height: b - t + 1 + 2 * edge } };
      const left = width - margin - crop.size.width, top = height - margin - crop.size.height;
      if (left < margin || top < margin) throw new Error('AIGC_IMAGE_TOO_SMALL');
      if (crop.x < 0 || crop.y < 0 || r + edge >= size.width || b + edge >= size.height) throw new Error('AIGC_IMAGE_MARK_FAILED');
      const outline = labelParagraph(font, 34, width);
      // Eight glyph-only impressions form a fine dark edge. The space around/between letters stays transparent.
      for (let i = 0; i < 8; i++) {
        const a = i * Math.PI / 4;
        outline.paint(canvas, pad + Math.round(edge * Math.cos(a)), pad + Math.round(edge * Math.sin(a)));
      }
      face.paint(canvas, pad, pad);
      await stamp.crop(crop);
      keep = true;
      return { pixels: stamp, left, top };
    } finally {
      if (!keep) await stamp.release();
    }
  }
  throw new Error('AIGC_IMAGE_MARK_FAILED');
}

export async function applyAiLabel(pixels: image.PixelMap, omitVisibleLabel: boolean = false): Promise<void> {
  const info = await pixels.getImageInfo();
  const stamp = await createAiLabelStamp(info.size.width, info.size.height);
  try {
    // 调试也执行同样的字体和尺寸校验，只跳过对导出副本的最后一次绘制。
    if (!debugImageLabelOptionEnabled || omitVisibleLabel !== true) new drawing.Canvas(pixels).drawImage(stamp.pixels, stamp.left, stamp.top);
  } finally { await stamp.pixels.release(); }
}


async function restoreWebpMetadata(fd: number, meta: WebpTransfer): Promise<void> {
  if (!meta.exif && !meta.xmp) return;
  const chunks: Uint8Array[] = [];
  if (meta.exif) chunks.push(await pngMetadataChunk('eXIf', meta.exif));
  if (meta.xmp) {
    // Adobe XMP in PNG: uncompressed UTF-8 iTXt, empty language and translated keyword.
    const key = 'XML:com.adobe.xmp\0\0\0\0\0', data = new Uint8Array(key.length + meta.xmp.length);
    for (let i = 0; i < key.length; i++) data[i] = key.charCodeAt(i);
    data.set(meta.xmp, key.length);
    chunks.push(await pngMetadataChunk('iTXt', data));
  }
  const size = (await fileIo.stat(fd)).size, add = chunks.reduce((n: number, c: Uint8Array) => n + c.length, 0);
  const start = 33; // after signature and IHDR, before IDAT (required for eXIf).
  if (size < 45 || hex(await readAt(fd, 0, 8)) !== pngSignature || hex(await readAt(fd, 8, 8)) !== '0000000d49484452') throw new Error('AIGC_IMAGE_MARK_FAILED');
  for (let pos = start; pos < size;) {
    if (size - pos < 12) throw new Error('AIGC_IMAGE_MARK_FAILED');
    const h = await readAt(fd, pos, 8), n = new DataView(h.buffer).getUint32(0), t = ascii(h.slice(4));
    if (n > size - pos - 12 || t === 'eXIf' || t === 'caBX' || t === 'iTXt' || t === 'tEXt' || t === 'zTXt') throw new Error('AIGC_IMAGE_MARK_FAILED');
    pos += 12 + n;
  }
  for (let end = size; end > start;) {
    const from = Math.max(start, end - 64 * 1024), part = await readAt(fd, from, end - from);
    fileIo.lseek(fd, from + add, fileIo.WhenceType.SEEK_SET);
    if (await fileIo.write(fd, part.buffer) !== part.length) throw new Error('AIGC_IMAGE_MARK_FAILED');
    end = from;
  }
  let pos = start;
  for (const chunk of chunks) {
    fileIo.lseek(fd, pos, fileIo.WhenceType.SEEK_SET);
    if (await fileIo.write(fd, chunk.buffer) !== chunk.length) throw new Error('AIGC_IMAGE_MARK_FAILED');
    const actual = await readAt(fd, pos, chunk.length);
    if (!actual.every((v: number, i: number) => v === chunk[i])) throw new Error('AIGC_IMAGE_MARK_FAILED');
    pos += chunk.length;
  }
}

async function pngMetadataChunk(type: string, data: Uint8Array): Promise<Uint8Array> {
  const bytes = new Uint8Array(data.length + 12), view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) bytes[4 + i] = type.charCodeAt(i);
  bytes.set(data, 8);
  view.setUint32(bytes.length - 4, await zlib.createChecksumSync().crc32(0, bytes.slice(4, -4).buffer));
  return bytes;
}

async function markPng(fd: number, json: string): Promise<void> {
  // The freshly packed image ends in IEND. Add the single ancillary tEXt field from TC260-PG-20259A B.2.
  const size = (await fileIo.stat(fd)).size;
  const end = await readAt(fd, size - 12, 12);
  if (hex(end) !== pngEnd) throw new Error('PNG 结束块无效，未导出。');
  const payload = 'tEXtAIGC\0' + json;
  const bytes = Uint8Array.from(Array.from(payload).map((ch: string) => ch.charCodeAt(0)));
  const result = new Uint8Array(8 + bytes.length + 12);
  const view = new DataView(result.buffer);
  view.setUint32(0, bytes.length - 4);
  result.set(bytes, 4);
  view.setUint32(4 + bytes.length, await zlib.createChecksumSync().crc32(0, bytes.buffer));
  result.set(end, 8 + bytes.length);
  fileIo.lseek(fd, size - 12, fileIo.WhenceType.SEEK_SET);
  if (await fileIo.write(fd, result.buffer) !== result.length) throw new Error('PNG 标识写入未完成。');
  const saved = await readAt(fd, size - 12, result.length);
  if (!saved.every((value: number, i: number) => value === result[i])) throw new Error('PNG 标识回读不一致。');
}

// The original is read-only. The picker is not opened until pixel, dimensions and metadata checks finish.
export async function markGeneratedImage(input: string, output: string, metadata: string, omitVisibleLabel: boolean = false): Promise<string> {
  const src = await fileIo.open(input, fileIo.OpenMode.READ_ONLY);
  try {
    const meta = new WebpTransfer();
    const inputMime = await checkSource(src.fd, (await fileIo.stat(src.fd)).size, meta);
    const mime = inputMime === 'image/webp' ? 'image/png' : inputMime;
    fileIo.lseek(src.fd, 0, fileIo.WhenceType.SEEK_SET);
    const source = image.createImageSource(src.fd);
    try {
      const info = await source.getImageInfo();
      const orientation = inputMime === 'image/jpeg' ? await source.getImageProperty(image.PropertyKey.ORIENTATION, { defaultValue: 'Top-left' }) : 'Top-left';
      if (orientation !== 'Top-left' && orientation !== '1') throw unsupported('jpeg-orientation');
      if (info.mimeType !== inputMime) throw unsupported('decoder-format-mismatch');
      if (info.isHdr) throw unsupported('hdr');
      if (await source.getFrameCount() !== 1) throw unsupported('multiple-frames');
      const pixels = await source.createPixelMap({ editable: true, desiredPixelFormat: image.PixelMapFormat.RGBA_8888 });
      try {
        await applyAiLabel(pixels, omitVisibleLabel);
        const file = await fileIo.open(output, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
        try {
          const packer = image.createImagePacker();
          try { await packer.packToFile(pixels, file.fd, { format: mime, quality: 100 }); }
          finally { await packer.release(); }
          const json = '{"AIGC":' + metadata + '}';
          if (mime === 'image/png') {
            await restoreWebpMetadata(file.fd, meta);
            await markPng(file.fd, json);
          }
          fileIo.lseek(file.fd, 0, fileIo.WhenceType.SEEK_SET);
          const encoded = image.createImageSource(file.fd);
          try {
            if (mime === 'image/jpeg') await encoded.modifyImageProperty(image.PropertyKey.USER_COMMENT, json);
          } finally { await encoded.release(); }
          fileIo.lseek(file.fd, 0, fileIo.WhenceType.SEEK_SET);
          const verification = image.createImageSource(file.fd);
          try {
            const verified = await verification.getImageInfo();
            if (verified.mimeType !== mime || verified.size.width !== info.size.width || verified.size.height !== info.size.height) throw new Error('导出图片尺寸或编码校验失败。');
            if (mime === 'image/jpeg' && (await verification.getImageProperty(image.PropertyKey.USER_COMMENT)) !== json) throw new Error('JPEG 标识回读不一致。');
          } finally { await verification.release(); }
        } finally { await fileIo.close(file); }
      } finally { await pixels.release(); }
      return mime === 'image/png' ? '.png' : '.jpg';
    } finally { await source.release(); }
  } finally { await fileIo.close(src); }
}
