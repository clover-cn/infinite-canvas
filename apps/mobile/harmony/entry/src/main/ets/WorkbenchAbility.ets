import { nativeCapture } from './NativeCapture';
import { UIAbility, Want, AbilityConstant, wantConstant } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';

export default class WorkbenchAbility extends UIAbility {
  onCreate(want: Want, launch: AbilityConstant.LaunchParam): void {
    nativeCapture.attach(this.context);
    if (launch.launchReason === AbilityConstant.LaunchReason.CONTINUATION) nativeCapture.receiveContinuation(want);
    else void nativeCapture.receive(want);
  }

  onNewWant(want: Want, launch: AbilityConstant.LaunchParam): void {
    if (launch.launchReason === AbilityConstant.LaunchReason.CONTINUATION) nativeCapture.receiveContinuation(want);
    else void nativeCapture.receive(want);
  }

  onContinue(params: Record<string, Object>): AbilityConstant.OnContinueResult {
    if (!nativeCapture.continuation) return AbilityConstant.OnContinueResult.REJECT;
    params[wantConstant.Params.SUPPORT_CONTINUE_SOURCE_EXIT_KEY] = false;
    params['canvasInspiration'] = nativeCapture.continuation;
    return AbilityConstant.OnContinueResult.AGREE;
  }

  onBackground(): void { nativeCapture.releaseMic(); }

  onWindowStageCreate(stage: window.WindowStage): void {
    try {
      stage.loadContent('pages/Workbench').catch((error: BusinessError) => {
        console.error('加载工作台页面失败', error);
      });
    } catch (error) {
      console.error('加载工作台页面失败', error);
    }
  }
}
