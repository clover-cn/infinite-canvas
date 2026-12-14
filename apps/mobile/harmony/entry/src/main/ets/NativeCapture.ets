import { notificationManager } from '@kit.NotificationKit';
import { AbilityConstant, wantAgent, abilityAccessCtrl, common, Want } from '@kit.AbilityKit';
import { camera, cameraPicker } from '@kit.CameraKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { systemShare } from '@kit.ShareKit';
import { speechRecognizer } from '@kit.CoreSpeechKit';
import { audio } from '@kit.AudioKit';
import { NativeMedia } from './NativeMedia';

interface Photo { key: string; mime: string }
interface Notice { id: string; message: string }
interface CaptureMessage { inspiration?: string; info?: string; open?: string; text?: string; photos?: Photo[]; error?: string; recording?: boolean }

class NativeCapture {
  private context?: common.UIAbilityContext;
  media?: NativeMedia;
  private events: string[] = [];
  private emit?: (data: string) => void;
  private ready: boolean = false;
  private mic?: audio.AudioCapturer;
  private engine?: speechRecognizer.SpeechRecognitionEngine;
  continuation: string = '';

  receiveContinuation(want: Want): void {
    const inspiration = want.parameters?.['canvasInspiration'];
    if (typeof inspiration === 'string') this.push({ inspiration });
  }

  private session: string = '';

  attach(context: common.UIAbilityContext): void {
    this.context = context;
    this.media = new NativeMedia(context);
  }

  connect(send?: (data: string) => void): void {
    this.emit = send;
    this.ready = false;
  }

  private push(value: CaptureMessage): void {
    this.events.push(JSON.stringify(value));
    this.flush();
  }

  private flush(): void {
    while (this.ready && this.emit && this.events.length) this.emit(this.events.shift()!);
  }

  async receive(want: Want): Promise<void> {
    const resultId = want.parameters?.['captureResult'];
    if (typeof resultId === 'string') this.push({ open: resultId });
    if (want.action !== 'ohos.want.action.sendData' && want.action !== 'ohos.want.action.sendMultipleData') return;
    try {
      const shared = await systemShare.getSharedData(want);
      const photos: Photo[] = [];
      const texts: string[] = [];
      for (const record of shared.getRecords()) {
        if (record.content) texts.push(record.content);
        if (record.uri && record.uri.startsWith('file://')) photos.push(await this.copyPhoto(record.uri));
      }
      if (photos.length || texts.length) this.push({ text: texts.join('\n'), photos });
      else this.push({ error: '没有可接收的图片或文字' });
    } catch (_) { this.push({ error: '读取分享内容失败，请重新选择' }); }
  }

  private async copyPhoto(uri: string): Promise<Photo> {
    const media = this.media!;
    const source = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
    try {
      await media.ready();
      const temp = media.temporary();
      await fileIo.copyFile(source.fd, temp);
      const key = 'image:' + util.generateRandomUUID();
      const mime = /\.png$/i.test(uri) ? 'image/png' : /\.webp$/i.test(uri) ? 'image/webp' : 'image/jpeg';
      await media.commit({ collection: 'images', key }, temp, '手机采集', mime);
      return { key, mime };
    } finally { fileIo.closeSync(source); }
  }

  postMessage(command: string): void {
    if (command === 'ready') {
      this.ready = true;
      this.flush();
      return;
    }
    this.run(command).catch(() => {
      this.releaseMic();
      this.push({ error: command === 'speech' ? '请使用输入法语音或手动输入' : '未能读取图片，请重新选择' });
    });
  }

  private async run(command: string): Promise<void> {
    if (command.startsWith('continue:')) {
      this.continuation = command.slice('continue:'.length);
      const state = this.continuation ? AbilityConstant.ContinueState.ACTIVE : AbilityConstant.ContinueState.INACTIVE;
      try {
        await this.context!.setMissionContinueState(state);
        if (this.continuation) this.push({ info: '已准备好，请在附近平板的系统接续入口打开星序画布' });
      } catch (_) { this.push({ error: '暂时无法接续，请检查跨设备设置' }); }
      return;
    }
    if (command === 'notifications') {
      await notificationManager.requestEnableNotification(this.context!);
      return;
    }
    if (command.startsWith('{')) {
      if (!await notificationManager.isNotificationEnabled()) return;
      const notice = JSON.parse(command) as Notice;
      const code = parseInt(notice.id.substring(0, 7), 16);
      const agent = await wantAgent.getWantAgent({
        wants: [{ bundleName: this.context!.abilityInfo.bundleName, abilityName: 'WorkbenchAbility', parameters: { 'captureResult': notice.id } }],
        operationType: wantAgent.OperationType.START_ABILITY, requestCode: code, wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      });
      await notificationManager.publish({
        id: code, wantAgent: agent,
        content: { notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: { title: '星序画布', text: notice.message } }
      });
      return;
    }
    if (command === 'camera') {
      const result = await cameraPicker.pick(this.context!, [cameraPicker.PickerMediaType.PHOTO],
        { cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK });
      if (result.resultCode === 0 && result.resultUri) this.push({ photos: [await this.copyPhoto(result.resultUri)] });
    } else if (command === 'album') {
      const options = new photoAccessHelper.PhotoSelectOptions();
      options.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
      const result = await new photoAccessHelper.PhotoViewPicker().select(options);
      const photos: Photo[] = [];
      for (const uri of result.photoUris) photos.push(await this.copyPhoto(uri));
      if (photos.length) this.push({ photos });
    } else if (command === 'speech') {
      if (this.engine) {
        this.engine.finish(this.session);
        this.stopAudio();
      } else await this.listen();
    }
  }

  private stopAudio(): void {
    const mic = this.mic;
    this.mic = undefined;
    if (mic) mic.release().catch(() => {});
    this.push({ recording: false });
  }

  releaseMic(): void {
    this.stopAudio();
    const engine = this.engine;
    this.engine = undefined;
    engine?.shutdown();
  }

  private async listen(): Promise<void> {
    const permission = await abilityAccessCtrl.createAtManager().requestPermissionsFromUser(this.context!, ['ohos.permission.MICROPHONE']);
    if (permission.authResults[0] !== 0) throw new Error('未授权');
    const engine = await speechRecognizer.createEngine({ language: 'zh-CN', online: 1 });
    this.engine = engine;
    const id = util.generateRandomUUID();
    this.session = id;
    const mic = await audio.createAudioCapturer({
      streamInfo: { samplingRate: audio.AudioSamplingRate.SAMPLE_RATE_16000, channels: audio.AudioChannel.CHANNEL_1,
        sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE, encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW },
      capturerInfo: { source: audio.SourceType.SOURCE_TYPE_MIC, capturerFlags: 0 }
    });
    this.mic = mic;
    let pending = new Uint8Array(0);
    mic.on('readData', (buffer: ArrayBuffer) => {
      if (this.mic !== mic) return;
      const data = new Uint8Array(pending.length + buffer.byteLength);
      data.set(pending);
      data.set(new Uint8Array(buffer), pending.length);
      let offset = 0;
      try {
        while (offset + 640 <= data.length) {
          engine.writeAudio(id, data.slice(offset, offset + 640));
          offset += 640;
        }
        pending = data.slice(offset);
      } catch (_) { this.releaseMic(); }
    });
    engine.setListener({
      onStart: () => { mic.start().then(() => this.push({ recording: true })).catch(() => this.releaseMic()); },
      onEvent: () => {},
      onResult: (_id: string, result: speechRecognizer.SpeechRecognitionResult) => {
        if (result.isFinal && result.result) this.push({ text: result.result });
      },
      onComplete: () => this.releaseMic(),
      onError: () => { this.releaseMic(); this.push({ error: '听写不可用，请使用输入法语音' }); }
    });
    engine.startListening({ sessionId: id, audioInfo: { audioType: 'pcm', sampleRate: 16000, soundChannel: 1, sampleBit: 16 } });
  }
}

export const nativeCapture = new NativeCapture();
