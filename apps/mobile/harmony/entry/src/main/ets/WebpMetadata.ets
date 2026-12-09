// Only carry metadata whose meaning survives drawing on the decoded pixels. Never claim a changed image is signed.
import { util, xml } from '@kit.ArkTS';

export class WebpTransfer {
  exif?: Uint8Array;
  xmp?: Uint8Array;
}

export function metadataError(detail: string): Error {
  console.warn('[generated-export] image-check=' + detail);
  return new Error('AIGC_METADATA_UNSUPPORTED');
}

export function signedSource(): Error {
  console.warn('[generated-export] image-check=webp-content-credential');
  return new Error('AIGC_SIGNED_SOURCE');
}

function asciiView(bytes: Uint8Array): string {
  return Array.from(bytes).map((c: number) => String.fromCharCode(c)).join('');
}

function checkClaims(text: string): void {
  if (/c2pa|content.credentials|xmldsig|jumbf|digsig/i.test(text)) throw metadataError('webp-embedded-source-reference');
  if (/aigc|tc260\.org\.cn\/ns\/aigc/i.test(text)) throw new Error('AIGC_UPSTREAM_METADATA');
}

// Flat descriptive TIFF tags and a small Exif sub-IFD only. Never move thumbnails, maker notes, offsets to
// pixel data, an unhandled orientation, or opaque metadata merely because the field starts with "Exif".
export function ordinaryExif(input: Uint8Array): Uint8Array {
  const bytes = asciiView(input.slice(0, 6)) === 'Exif\0\0' ? input.slice(6) : input;
  const bad = (): Error => metadataError('webp-exif-layout');
  if (bytes.length < 14) throw bad();
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = d.getUint16(0) === 0x4949;
  if ((!little && d.getUint16(0) !== 0x4d4d) || d.getUint16(2, little) !== 42) throw bad();
  checkClaims(asciiView(bytes).replace(/\0/g, ''));
  let offset = d.getUint32(4, little);
  for (let depth = 0; depth < 2; depth++) {
    if (offset < 8 || offset + 2 > bytes.length) throw bad();
    const count = d.getUint16(offset, little), end = offset + 2 + count * 12;
    if (count > 128 || end + 4 > bytes.length || d.getUint32(end, little) !== 0) throw bad();
    let next = 0;
    const seen = new Set<number>();
    for (let i = 0; i < count; i++) {
      const e = offset + 2 + i * 12;
      const tag = d.getUint16(e, little), type = d.getUint16(e + 2, little), n = d.getUint32(e + 4, little);
      if (seen.has(tag) || n === 0) throw bad();
      seen.add(tag);
      if (tag === 0x8769 && depth === 0 && type === 4 && n === 1) {
        next = d.getUint32(e + 8, little);
        if (next < 8 || next === offset) throw bad();
        continue;
      }
      const unit = type === 1 || type === 2 || type === 7 ? 1 : type === 3 ? 2 : type === 5 ? 8 : 0;
      if (!unit) throw bad();
      const length = n * unit, start = length <= 4 ? e + 8 : d.getUint32(e + 8, little);
      if (start + length > bytes.length) throw bad();
      if (type === 2 && [0x010e,0x010f,0x0110,0x0131,0x0132,0x013b,0x8298,0x9003,0x9004,0x9010,0x9011,0x9012].includes(tag)) {
        if (bytes[start + length - 1] !== 0) throw bad();
      } else if (type === 3 && n === 1 && tag === 0x0112) {
        if (d.getUint16(start, little) !== 1) throw metadataError('webp-exif-orientation');
      } else if (type === 3 && n === 1 && (tag === 0x0128 || tag === 0xa001)) {
        if (tag === 0xa001 && d.getUint16(start, little) !== 1) throw metadataError('webp-exif-color');
      } else if ((type === 1 || type === 7) && tag === 0x9286 && length >= 8) {
        const comment = asciiView(bytes.slice(start, start + length));
        if (!comment.startsWith('ASCII\0\0\0') || !/^[\x09\x0a\x0d\x20-\x7e]*\0?$/.test(comment.slice(8))) throw metadataError('webp-exif-comment');
      } else if (type === 5 && n === 1 && (tag === 0x011a || tag === 0x011b)) {
        if (!d.getUint32(start + 4, little)) throw bad();
      } else if (!(type === 7 && n === 4 && (tag === 0x9000 || tag === 0xa000))) {
        throw metadataError('webp-exif-unhandled-tag');
      }
    }
    if (!next) return bytes;
    offset = next;
  }
  throw bad();
}

// Copy the original UTF-8 XMP packet, not a lossy list of extracted fields. Approve only simple RDF descriptions.
export function ordinaryXmp(bytes: Uint8Array): Uint8Array {
  let raw = '';
  try { raw = util.TextDecoder.create('utf-8', { fatal: true }).decodeWithStream(bytes); }
  catch { throw metadataError('webp-xmp-encoding'); }
  checkClaims(raw);
  if (/\0|<!|&#|&(?!(?:amp|lt|gt|quot|apos);)/i.test(raw)) throw metadataError('webp-xmp-encoding-or-declaration');
  const namespaces = ['adobe:ns:meta/', 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
    'http://purl.org/dc/elements/1.1/', 'http://ns.adobe.com/xap/1.0/', 'http://www.w3.org/XML/1998/namespace'];
  const names = ['xmpmeta','RDF','Description','Bag','Seq','Alt','li','title','creator','rights','subject','description',
    'CreatorTool','CreateDate','ModifyDate','MetadataDate'];
  let rdf = false, ok = true;
  const xmlBuffer: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(xmlBuffer).set(bytes);
  try {
    new xml.XmlPullParser(xmlBuffer, 'UTF-8').parseXml({
      supportDoctype: false, ignoreNameSpace: false,
      tokenValueCallbackFunction: (event: xml.EventType, info: xml.ParseInfo): boolean => {
        if (event === xml.EventType.START_TAG) {
          const name = info.getName().split(':').pop() ?? '';
          const space = info.getNamespace();
          if (!names.includes(name) || !namespaces.includes(space)) ok = false;
          if (name === 'RDF' && space === namespaces[1]) rdf = true;
        }
        return ok;
      }
    });
    new xml.XmlPullParser(xmlBuffer, 'UTF-8').parseXml({
      supportDoctype: false, ignoreNameSpace: true,
      attributeValueCallbackFunction: (key: string, value: string): boolean => {
        const local = key.split(':').pop() ?? '';
        if (key === 'xmlns' || key.startsWith('xmlns:')) { if (!namespaces.includes(value)) ok = false; }
        else if (local === 'about') { if (value !== '') ok = false; }
        else if (!['lang','xmptk','title','creator','rights','subject','description','CreatorTool','CreateDate','ModifyDate','MetadataDate'].includes(local)) ok = false;
        return ok;
      }
    });
  } catch { ok = false; }
  if (!rdf || !ok) throw metadataError('webp-xmp-unhandled');
  return bytes;
}

