// API 26 专用验收候选，不属于 entry 源集，也不从正式保存入口调用。
// 仅接受合成素材；传入独立的、已创建且空的私有输出文件。失败或超时由调用方丢弃该副本。
import { fileIo } from '@kit.CoreFileKit';
import { media } from '@kit.MediaKit';
import { image } from '@kit.ImageKit';
import { createAiLabelStamp } from '../../entry/src/main/ets/AigcImageExport';
import { util } from '@kit.ArkTS';
import { insertAigcIntoPrivateMp4, Mp4Stage } from './AigcMp4Tag';

interface ProbeInfo { width: number; height: number; duration: number; videoRate: number; fps: number; channels: number; hz: number; audioRate: number }
function check(ok: boolean): void { if (!ok) throw new Error('素材参数不在本次安全验收范围，停止导出。'); }
async function describe(path: string): Promise<ProbeInfo> {
  const fd = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
  try {
    const ex = await media.createAVMetadataExtractor();
    try {
      ex.fdSrc = { fd: fd.fd, offset: 0, length: fileIo.statSync(fd.fd).size };
      const n = await ex.fetchMetadata();
      const tracks = n.tracks ?? [];
      const w = Number(n.videoWidth), h = Number(n.videoHeight), duration = Number(n.duration);
      check(Number(n.trackCount) === tracks.length && tracks.length >= 1 && tracks.length <= 2 &&
        n.hdrType === media.HdrType.AV_HDR_TYPE_NONE && Number(n.videoOrientation) === 0 &&
        w >= 240 && h >= 240 && w <= 3840 && h <= 2160 && duration >= 2000 && duration <= 60000);
      let videos = 0, audios = 0, videoRate = 0, fps = 0, channels = 0, hz = 0, audioRate = 0;

      for (const track of tracks) {
        const mime = String(track[media.MediaDescriptionKey.MD_KEY_CODEC_MIME]);
        if (mime === media.CodecMimeType.VIDEO_AVC) {
          // Use the video track length, not a longer audio track, for the two-second visible minimum.
          const trackDuration = Number(track[media.MediaDescriptionKey.MD_KEY_DURATION]);
          check(Number.isFinite(trackDuration) && trackDuration >= 2000);
          videos++; videoRate = Number(track[media.MediaDescriptionKey.MD_KEY_BITRATE]); fps = Number(track[media.MediaDescriptionKey.MD_KEY_FRAME_RATE]);
        } else if (mime === media.CodecMimeType.AUDIO_AAC) {
          audios++; channels = Number(track[media.MediaDescriptionKey.MD_KEY_AUD_CHANNEL_COUNT]); hz = Number(track[media.MediaDescriptionKey.MD_KEY_AUD_SAMPLE_RATE]);
          audioRate = Number(track[media.MediaDescriptionKey.MD_KEY_BITRATE]);
          check((channels === 1 || channels === 2) && hz > 0 && audioRate > 0 && audioRate <= 500000);
        } else check(false);
      }
      check(videos === 1 && audios <= 1 && videoRate > 0 && fps > 0);
      return { width: w, height: h, duration, videoRate, fps, channels, hz, audioRate };
    } finally { await ex.release(); }
  } finally { fileIo.closeSync(fd); }
}
interface Mark { pixels: image.PixelMap; config: media.WatermarkConfiguration }
async function makeMark(w: number, h: number): Promise<Mark> {
  const stamp = await createAiLabelStamp(w, h);
  try {
    const info = await stamp.pixels.getImageInfo();
    const width = info.size.width, height = info.size.height;
    check(info.pixelFormat === image.PixelMapFormat.RGBA_8888 && info.alphaType === image.AlphaType.PREMUL &&
      width > 0 && height > 0 && stamp.left >= 0 && stamp.top >= 0 && stamp.left + width <= w && stamp.top + height <= h);
    // Check the actual input handed to the transcoder, not font size or the PixelMap's alpha declaration.
    const rgba = new Uint8Array(width * height * 4);
    await stamp.pixels.readPixels({ pixels: rgba.buffer, offset: 0, stride: width * 4, region: { x: 0, y: 0, size: info.size } });
    let clear = false, first = height, last = -1;
    for (let pos = 0; pos < rgba.length; pos += 4) {
      if (rgba[pos + 3] === 0) clear = true;
      if (rgba[pos + 3] >= 128 && rgba[pos] >= 128 && rgba[pos + 1] >= 128 && rgba[pos + 2] >= 128) {
        const y = Math.floor(pos / (4 * width));
        first = Math.min(first, y); last = Math.max(last, y);
      }
    }
    check(clear && last - first + 1 >= Math.ceil(Math.min(w, h) * 0.05));
    // 1:1 pixels: avoid downscaling the measured white glyphs, or reintroducing a filled background.
    return { pixels: stamp.pixels, config: { left: stamp.left, top: stamp.top, width, height } };
  } catch {
    await stamp.pixels.release();
    throw new Error('视频标识的透明度或可见字高未通过校验，未导出。');
  }
}
async function burn(input: string, output: string, profile: ProbeInfo): Promise<void> {
  const mark = await makeMark(profile.width, profile.height);
  try {
    const source = fileIo.openSync(input, fileIo.OpenMode.READ_ONLY);
    try {
      const target = fileIo.openSync(output, fileIo.OpenMode.READ_WRITE);
      try {
        check(fileIo.statSync(target.fd).size === 0);
        const tx = await media.createAVTranscoder();
        try {
          tx.fdSrc = { fd: source.fd, offset: 0, length: fileIo.statSync(source.fd).size }; tx.fdDst = target.fd;
          await tx.addWatermark(mark.pixels, mark.config); // 必须在 prepare 前；无软字幕或仅封面回退。
          const settings: media.AVTranscoderConfig = { fileFormat: media.ContainerFormatType.CFT_MPEG_4,
            videoCodec: media.CodecMimeType.VIDEO_AVC, videoBitrate: Math.ceil(profile.videoRate) };
          if (profile.channels) { settings.audioCodec = media.CodecMimeType.AUDIO_AAC; settings.audioBitrate = Math.ceil(profile.audioRate); }
          await tx.prepare(settings);
          let timer = -1;
          try {
            await new Promise<void>((resolve, reject) => {
              timer = setTimeout(() => reject(new Error('转码超时，未导出。')), 180000);
              tx.on('error', () => reject(new Error('系统转码失败，未导出。'))); tx.on('complete', () => resolve());
              tx.start().catch(() => reject(new Error('无法开始转码，未导出。')));
            });
          } finally { clearTimeout(timer); }
        } finally { await tx.release(); }
      } finally { fileIo.closeSync(target); }
    } finally { fileIo.closeSync(source); }
  } finally { await mark.pixels.release(); }
}
class PrivateStage implements Mp4Stage {
  size: number;
  private readonly file: fileIo.RandomAccessFile;
  constructor(file: fileIo.RandomAccessFile) { this.file = file; this.size = fileIo.statSync(file.fd).size; }
  read(at: number, n: number): Uint8Array {
    const buf = new ArrayBuffer(n); this.file.setFilePointer(at); check(this.file.readSync(buf) === n); return new Uint8Array(buf);
  }
  write(at: number, data: Uint8Array): void {
    this.file.setFilePointer(at); const buf = data.slice().buffer as ArrayBuffer; check(this.file.writeSync(buf) === data.length);
  }
}
async function runSyntheticProbe(input: string, privateOutput: string, sevenFields: string): Promise<void> {
  check(input !== privateOutput && fileIo.statSync(privateOutput).size === 0);
  const provenance = JSON.parse(sevenFields) as Record<string, string>;
  const names = ['Label', 'ContentProducer', 'ProduceID', 'ReservedCode1', 'ContentPropagator', 'PropagateID', 'ReservedCode2'];
  check(Object.keys(provenance).length === names.length && names.every((name: string) => typeof provenance[name] === 'string') &&
    provenance['Label'] === '1' && !!provenance['ContentProducer'].trim() && !!provenance['ProduceID'].trim());
  const v = await describe(input);
  await burn(input, privateOutput, v);
  const writable = fileIo.createRandomAccessFileSync(privateOutput, fileIo.OpenMode.READ_WRITE);
  try {
    insertAigcIntoPrivateMp4(new PrivateStage(writable), new util.TextEncoder().encodeInto(sevenFields));
    fileIo.fsyncSync(writable.fd);
  } finally { writable.close(); }
  const a = await describe(privateOutput);
  check(a.width === v.width && a.height === v.height && Math.abs(a.fps - v.fps) < 0.01 &&
    a.hz === v.hz && a.channels === v.channels && Math.abs(a.duration - v.duration) <= 1000 / v.fps);
  // “候选完成”绝不等于可发布。还需独立核对元数据、首帧右下角的中文、各轨道与客观画质。
}

export async function encodeSyntheticMp4Probe(input: string, privateOutput: string, sevenFields: string): Promise<void> {
  try { await runSyntheticProbe(input, privateOutput, sevenFields); }
  catch { throw new Error('视频标识验收失败，请丢弃私有候选文件，未导出。'); }
}
