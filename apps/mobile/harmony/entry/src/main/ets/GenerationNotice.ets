import { common, wantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { notificationManager } from '@kit.NotificationKit';

interface Counts {
  image: number;
  video: number;
}

const NOTICE_ID = 3902;

/** 等待模型响应只申请短时延迟挂起，系统收回后不自动续期。 */
class GenerationNotice {
  private context?: common.UIAbilityContext;
  private background: boolean = false;
  private asked: boolean = false;
  private text: string = '';
  private delay?: backgroundTaskManager.DelaySuspendInfo;
  private expiresAt: number = 0;
  private updates: Promise<void> = Promise.resolve();

  attach(context: common.UIAbilityContext): void {
    this.context = context;
    this.background = false;
    this.reset();
  }

  postMessage(raw: string): void {
    let counts: Counts;
    try {
      counts = JSON.parse(raw) as Counts;
    } catch {
      return;
    }
    if (!counts || !Number.isSafeInteger(counts.image) || !Number.isSafeInteger(counts.video)) return;
    const parts: string[] = [];
    if (counts.image > 0) parts.push('图片生成 ' + counts.image + ' 项');
    if (counts.video > 0) parts.push('视频生成 ' + counts.video + ' 项');
    this.text = parts.join(' · ');
    if (!this.text) {
      this.reset();
    } else if (!this.background && !this.asked && this.context) {
      this.asked = true;
      notificationManager.requestEnableNotification(this.context).catch(() => {});
    } else if (this.background && this.delay !== undefined) {
      this.refresh();
    }
  }

  setBackground(value: boolean): void {
    this.background = value;
    if (!value) {
      this.release();
      return;
    }
    if (!this.text || this.delay !== undefined) return;
    try {
      const info: backgroundTaskManager.DelaySuspendInfo = backgroundTaskManager.requestSuspendDelay('等待图片或视频生成结果', () => {
        if (this.delay === info) this.release();
      });
      this.delay = info;
      this.expiresAt = Date.now() + info.actualDelayTime;
    } catch {
      console.warn('系统未允许生成任务延迟挂起');
    }
    this.refresh();
  }

  reset(): void {
    this.text = '';
    this.release();
  }

  private release(): void {
    const id = this.delay?.requestId;
    this.delay = undefined;
    if (id !== undefined) {
      try { backgroundTaskManager.cancelSuspendDelay(id); } catch { /* 系统可能已回收 */ }
    }
    this.refresh();
  }

  /** 串行发布与撤销，避免快速返回前台后异步发布的通知残留。 */
  private refresh(): void {
    this.updates = this.updates.then(async () => {
      if (!this.context || !this.background || !this.text || this.delay === undefined) {
        await notificationManager.cancel(NOTICE_ID).catch(() => {});
        return;
      }
      if (!await notificationManager.isNotificationEnabled()) return;
      const agent = await wantAgent.getWantAgent({
        wants: [{ bundleName: this.context.abilityInfo.bundleName, abilityName: 'WorkbenchAbility' }],
        operationType: wantAgent.OperationType.START_ABILITY, requestCode: NOTICE_ID,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      });
      if (!this.background || !this.text || this.delay === undefined || Date.now() >= this.expiresAt) return;
      await notificationManager.publish({
        id: NOTICE_ID, wantAgent: agent, isAlertOnce: true, autoDeletedTime: this.expiresAt,
        content: { notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: { title: '请保持前台，避免任务中断', text: this.text } }
      });
    }).catch(() => { console.warn('未能更新生成任务通知'); });
  }
}

export const generationNotice = new GenerationNotice();
