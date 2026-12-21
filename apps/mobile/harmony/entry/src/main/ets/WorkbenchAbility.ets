import { nativeCapture } from './NativeCapture';
import { generationNotice } from './GenerationNotice';
import { UIAbility, Want, AbilityConstant, ConfigurationConstant } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';

const SPLASH_MIN_DURATION_MS = 400;
const SPLASH_FALLBACK_TIMEOUT_MS = 4500;

let activeWindowStage: window.WindowStage | undefined = undefined;
let startingWindowRemoved = false;
let startingWindowShownAt = 0;
let startingWindowDelayTimer: number | undefined = undefined;
let startingWindowTimeoutTimer: number | undefined = undefined;

function clearStartingWindowTimers(): void {
  if (startingWindowDelayTimer !== undefined) {
    clearTimeout(startingWindowDelayTimer);
    startingWindowDelayTimer = undefined;
  }
  if (startingWindowTimeoutTimer !== undefined) {
    clearTimeout(startingWindowTimeoutTimer);
    startingWindowTimeoutTimer = undefined;
  }
}

function performRemoveStartingWindow(): void {
  if (startingWindowRemoved) return;
  startingWindowRemoved = true;
  clearStartingWindowTimers();
  const stage = activeWindowStage;
  if (!stage) return;
  try {
    // 仅 API 14+ 支持手动移除系统启动窗，低版本自动由系统在首帧撤除。
    if (typeof stage.removeStartingWindow === 'function') {
      stage.removeStartingWindow().catch((error: BusinessError) => {
        console.error('移除系统启动页失败', error);
      });
    }
  } catch (error) {
    console.error('调用移除系统启动页异常', error);
  }
}

/** 工作台首帧绘制就绪后调用：保留系统启动窗至首帧完成，单屏平滑退出。 */
export function dismissStartingWindow(): void {
  if (startingWindowRemoved || startingWindowDelayTimer !== undefined) return;
  const elapsed = Date.now() - startingWindowShownAt;
  const delay = Math.max(0, SPLASH_MIN_DURATION_MS - elapsed);
  if (delay === 0) {
    performRemoveStartingWindow();
  } else {
    startingWindowDelayTimer = setTimeout(() => performRemoveStartingWindow(), delay);
  }
}

export default class WorkbenchAbility extends UIAbility {
  onCreate(want: Want, launch: AbilityConstant.LaunchParam): void {
    nativeCapture.attach(this.context);
    generationNotice.attach(this.context);
    void nativeCapture.receive(want);
  }

  onNewWant(want: Want, launch: AbilityConstant.LaunchParam): void {
    void nativeCapture.receive(want);
  }

  onBackground(): void {
    nativeCapture.releaseMic();
    generationNotice.setBackground(true);
  }

  onForeground(): void { generationNotice.setBackground(false); }

  onDestroy(): void {
    clearStartingWindowTimers();
    activeWindowStage = undefined;
    startingWindowRemoved = true;
    generationNotice.reset();
  }

  onWindowStageCreate(stage: window.WindowStage): void {
    activeWindowStage = stage;
    startingWindowRemoved = false;
    startingWindowShownAt = Date.now();
    clearStartingWindowTimers();
    startingWindowTimeoutTimer = setTimeout(() => performRemoveStartingWindow(), SPLASH_FALLBACK_TIMEOUT_MS);

    // 在加载页面前即按当前系统深浅色设置状态栏文字颜色，避免启动期出现白底白字。
    const systemDark = this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    const contentColor = systemDark ? '#ffffff' : '#171717';
    stage.getMainWindow().then((mainWindow: window.Window) => {
      return mainWindow.setWindowSystemBarProperties({
        statusBarColor: '#00000000',
        navigationBarColor: '#00000000',
        statusBarContentColor: contentColor,
        navigationBarContentColor: contentColor
      });
    }).catch(() => {
      // 系统栏样式将在工作台首帧时继续同步。
    });

    try {
      stage.loadContent('pages/Workbench').catch((error: BusinessError) => {
        console.error('加载工作台页面失败', error);
        performRemoveStartingWindow();
      });
    } catch (error) {
      console.error('加载工作台页面失败', error);
      performRemoveStartingWindow();
    }
  }
}
