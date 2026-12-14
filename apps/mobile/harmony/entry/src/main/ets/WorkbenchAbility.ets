import { nativeCapture } from './NativeCapture';
import { UIAbility, Want, AbilityConstant } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';

export default class WorkbenchAbility extends UIAbility {
  onCreate(want: Want, launch: AbilityConstant.LaunchParam): void {
    nativeCapture.attach(this.context);
    void nativeCapture.receive(want);
  }

  onNewWant(want: Want, launch: AbilityConstant.LaunchParam): void {
    void nativeCapture.receive(want);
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
