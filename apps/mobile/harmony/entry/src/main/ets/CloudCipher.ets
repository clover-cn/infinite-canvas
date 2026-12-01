import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { fileIo } from '@kit.CoreFileKit';

export interface CloudCipherSpec {
  secret: string;
  context: string;
  bytes: number;
  mime: string;
}

const headerBytes: number = 40;
const tagBytes: number = 16;
const payloadBytes: number = 1024 * 1024 - tagBytes;

export function validCloudCipher(spec: CloudCipherSpec): boolean {
  const key = /^[a-f0-9]{64}$/;
  return key.test(spec.secret) && key.test(spec.context) && Number.isSafeInteger(spec.bytes) && spec.bytes >= 0 &&
    /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(spec.mime);
}

async function readExact(fd: number, bytes: number): Promise<Uint8Array> {
  const output = new Uint8Array(bytes);
  let offset = 0;
  while (offset < bytes) {
    const chunk = new ArrayBuffer(bytes - offset);
    const count = await fileIo.read(fd, chunk);
    if (count <= 0) throw new Error('加密素材不完整');
    output.set(new Uint8Array(chunk, 0, count), offset);
    offset += count;
  }
  return output;
}

async function writeExact(fd: number, data: Uint8Array): Promise<void> {
  if (data.byteLength && await fileIo.write(fd, data.slice().buffer) !== data.byteLength) throw new Error('加密素材写入未完成');
}

export async function copyCloudCipher(source: string, target: string, spec: CloudCipherSpec, encrypt: boolean,
  active: () => boolean): Promise<void> {
  const encryptedBytes = headerBytes + spec.bytes + Math.ceil((spec.bytes + headerBytes) / payloadBytes) * tagBytes;
  const size = (await fileIo.stat(source)).size;
  if (size !== (encrypt ? spec.bytes : encryptedBytes)) throw new Error('加密素材大小不符');
  const input = await fileIo.open(source, fileIo.OpenMode.READ_ONLY);
  try {
    const output = await fileIo.open(target, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    try {
      const header = encrypt ? (await cryptoFramework.createRandom().generateRandom(headerBytes)).data : await readExact(input.fd, headerBytes);
      if (encrypt) {
        header[0] = headerBytes;
        await writeExact(output.fd, header);
      } else if (header[0] !== headerBytes) throw new Error('加密素材格式有误');

      const secret = new Uint8Array(32);
      const context = new Uint8Array(64);
      for (let i = 0; i < 32; i++) secret[i] = Number.parseInt(spec.secret.substring(i * 2, i * 2 + 2), 16);
      for (let i = 0; i < 64; i++) context[i] = spec.context.charCodeAt(i);
      const derivation: cryptoFramework.HKDFSpec = { algName: 'HKDF', key: secret, salt: header.slice(1, 33), info: context, keySize: 32 };
      const rawKey = await cryptoFramework.createKdf('HKDF|SHA256|EXTRACT_AND_EXPAND').generateSecret(derivation);
      const key = await cryptoFramework.createSymKeyGenerator('AES256').convertKey(rawKey);
      const nonce = new Uint8Array(12);
      nonce.set(header.slice(33));
      const counter = new DataView(nonce.buffer);
      let left = spec.bytes;
      let index = 0;
      do {
        if (!active()) throw new Error('加密传输已取消');
        const block = Math.min(left, payloadBytes - (index === 0 ? headerBytes : 0));
        const chunk = await readExact(input.fd, block + (encrypt ? 0 : tagBytes));
        left -= block;
        counter.setUint32(7, index++);
        nonce[11] = left === 0 ? 1 : 0;
        const parameters: cryptoFramework.GcmParamsSpec = {
          algName: 'GcmParamsSpec', iv: { data: nonce }, aad: { data: new Uint8Array(0) },
          authTag: { data: encrypt ? new Uint8Array(tagBytes) : chunk.slice(block) }
        };
        const cipher = cryptoFramework.createCipher('AES256|GCM');
        await cipher.init(encrypt ? cryptoFramework.CryptoMode.ENCRYPT_MODE : cryptoFramework.CryptoMode.DECRYPT_MODE, key, parameters);
        const data = await cipher.doFinal(block === 0 ? null : { data: encrypt ? chunk : chunk.slice(0, block) });
        if (data?.data) await writeExact(output.fd, data.data);
      } while (left > 0);
      const written = (await fileIo.stat(target)).size;
      if (written !== (encrypt ? encryptedBytes : spec.bytes)) throw new Error('加密传输未写完');
    } finally {
      await fileIo.close(output);
    }
  } finally {
    await fileIo.close(input);
  }
}
