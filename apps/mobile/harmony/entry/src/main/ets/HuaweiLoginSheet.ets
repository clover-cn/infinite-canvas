import { loginComponentManager, LoginWithHuaweiIDButton } from '@kit.AccountKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { webview } from '@kit.ArkWeb';

const HUAWEI_AUTH_TERMS_LIGHT_URL = 'https://privacy.consumer.huawei.com/legal/id/authentication-terms.htm?code=CN&language=zh-CN';
const HUAWEI_AUTH_TERMS_DARK_URL = 'https://privacy.consumer.huawei.com/legal/id/authentication-terms.htm?code=CN&language=zh-CN&bgmode=black';
const HUAWEI_TERMS_CDN = 'https://privacy-drcn.dbankcdn.cn/agreement/';
const HUAWEI_PRIVACY_ORIGIN = 'https://privacy.consumer.huawei.com/';

/**
 * 严格遵循华为账号开放登录 UX 规范的原生登录面板（使用官方 LoginWithHuaweiIDButton 与 LoginType.ID，
 * 个人开发者可用且无需手机号权限，内置《华为账号用户认证协议》勾选校验与浅深色协议页查看）。
 */
@Component
export struct HuaweiLoginSheet {
  @Prop darkMode: boolean = false;
  @Prop showInviteInput: boolean = false;
  @Prop initialInviteCode: string = '';
  @Prop hintMessage: string = '';
  onSuccess: (authorizationCode: string, inviteCode: string) => void = () => {};
  onSwitchToEmail: () => void = () => {};
  onCancel: () => void = () => {};

  @State private agreementAccepted: boolean = false;
  @State private inviteCode: string = '';
  @State private inlineMessage: string = '';
  @Link agreementPage: string;
  @Prop termsText: string = '';
  @Prop privacyText: string = '';
  @State private termsState: string = 'loading';

  private termsUrl(): string {
    return this.darkMode ? HUAWEI_AUTH_TERMS_DARK_URL : HUAWEI_AUTH_TERMS_LIGHT_URL;
  }

  private termsController: webview.WebviewController = new webview.WebviewController();
  private buttonController: loginComponentManager.LoginWithHuaweiIDButtonController =
    new loginComponentManager.LoginWithHuaweiIDButtonController()
      .setAgreementStatus(loginComponentManager.AgreementStatus.NOT_ACCEPTED)
      .onClickLoginWithHuaweiIDButton((error: BusinessError, response: loginComponentManager.HuaweiIDCredential) => {
        this.handleHuaweiResult(error, response);
      });

  aboutToAppear(): void {
    this.inviteCode = this.initialInviteCode;
    this.inlineMessage = this.hintMessage;
    this.buttonController.setAgreementStatus(
      this.agreementAccepted ? loginComponentManager.AgreementStatus.ACCEPTED : loginComponentManager.AgreementStatus.NOT_ACCEPTED
    );
  }

  private showToast(message: string): void {
    try {
      this.getUIContext().getPromptAction().showToast({ message });
    } catch (_) {
      // 页面关闭后无需再弹出提示。
    }
  }

  private handleHuaweiResult(error: BusinessError, response: loginComponentManager.HuaweiIDCredential): void {
    if (error) {
      const errCode = error.code;
      if (errCode === 1005300001) {
        const tip = '请先阅读并同意用户服务协议、隐私政策和华为账号用户认证协议。';
        this.inlineMessage = tip;
        this.showToast(tip);
        return;
      }
      if (errCode === 1001502012) {
        this.inlineMessage = '已取消华为账号登录。';
        return;
      }
      if (errCode === 1001502001) {
        this.inlineMessage = '当前设备尚未登录华为账号，请先在系统设置中登录华为账号后重试。';
        return;
      }
      if (errCode === 1001502005) {
        this.inlineMessage = '网络连接异常，请检查网络后重试。';
        return;
      }
      if (errCode === 1001500002) {
        this.inlineMessage = `登录请求正在处理中，请稍候（${errCode}）。`;
        return;
      }
      if (errCode === 1001502003 || errCode === 1001502014) {
        this.inlineMessage = `华为账号服务校验未通过（${errCode}）：请确认真机使用的是 AGC 手动调试签名且已在 AGC 配置对应调试证书的 SHA-256 公钥指纹与 client_id。`;
        return;
      }
      if (errCode === 12300001) {
        this.inlineMessage = `系统服务异常或应用签名/指纹未通过华为账号校验（${errCode}）：${error.message || '请核对 AGC 调试证书指纹与 Account Kit 开关'}。`;
        return;
      }
      console.error('华为账号登录失败', errCode, error.message);
      this.inlineMessage = `华为账号登录失败（${errCode ?? '未知'}）：${error.message || '请稍后重试。'}`;
      return;
    }
    const code = response?.authorizationCode ?? '';
    if (!code) {
      this.inlineMessage = '未获取到华为账号授权码，请重试。';
      return;
    }
    this.inlineMessage = '';
    this.onSuccess(code, this.inviteCode.trim());
  }

  private sheetSurfaceColor(): string {
    return this.darkMode ? '#1C1C1E' : '#FFFFFF';
  }

  private sheetPrimaryText(): string {
    return this.darkMode ? '#F5F5F7' : '#171717';
  }

  private sheetSecondaryText(): string {
    return this.darkMode ? '#A1A1AA' : '#666666';
  }

  private sheetSubtleBg(): string {
    return this.darkMode ? '#2C2C2E' : '#F4F4F5';
  }

  private sheetBorderColor(): string {
    return this.darkMode ? '#3A3A3C' : '#E5E7EB';
  }

  private sheetLinkColor(): string {
    return this.darkMode ? '#5291FF' : '#0A59F7';
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      // 半透明遮罩，点击可取消登录，保障用户随时拒绝登录的权利。
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor('#73000000')
        .onClick(() => {
          if (this.agreementPage !== '') {
            this.agreementPage = '';
          } else {
            this.onCancel();
          }
        })

      if (this.agreementPage !== '') {
        // 自有协议随包提供，华为协议由独立网页加载。
        Column() {
          Row() {
            Text(this.agreementPage)
              .fontSize(16)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.sheetPrimaryText())
              .layoutWeight(1)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Button('返回')
              .type(ButtonType.Normal)
              .fontSize(14)
              .fontColor(this.sheetPrimaryText())
              .backgroundColor(Color.Transparent)
              .padding({ left: 12, right: 8, top: 6, bottom: 6 })
              .onClick(() => {
                this.agreementPage = '';
              })
          }
          .width('100%')
          .padding({ left: 16, right: 12, top: 12, bottom: 12 })
          .border({ width: { bottom: 1 }, color: this.sheetBorderColor() })

          if (this.agreementPage === '华为账号用户认证协议') {
            Stack({ alignContent: Alignment.Center }) {
              Web({ src: this.termsUrl(), controller: this.termsController })
                .javaScriptAccess(true)
                .domStorageAccess(true)
                .fileAccess(false)
                .onLoadIntercept((event) => {
                  const url = event.data.getRequestUrl();
                  // 华为协议正文由官方内容分发域名中的内嵌页面提供。
                  const allowed = url.startsWith(HUAWEI_PRIVACY_ORIGIN) ||
                    (!event.data.isMainFrame() && url.startsWith(HUAWEI_TERMS_CDN));
                  if (!allowed && event.data.isMainFrame()) this.termsState = 'failed';
                  return !allowed;
                })
                .onErrorReceive((event) => {
                  if (event.request.isMainFrame() || event.request.getRequestUrl().startsWith(HUAWEI_TERMS_CDN + 'scope/huawei/id/base/router/')) {
                    this.termsState = 'failed';
                  }
                })
                .onHttpErrorReceive((event) => {
                  if (event.request.isMainFrame() || event.request.getRequestUrl().startsWith(HUAWEI_TERMS_CDN + 'scope/huawei/id/base/router/')) {
                    this.termsState = 'failed';
                  }
                })
                .onProgressChange((event) => {
                  if (event.newProgress === 100 && this.termsState === 'loading') this.termsState = 'ready';
                })
                .onPageEnd(() => {
                  if (this.termsState === 'loading') this.termsState = 'ready';
                })
                .width('100%')
                .height('100%')
              if (this.termsState !== 'ready') {
                Column({ space: 12 }) {
                  if (this.termsState === 'loading') {
                    LoadingProgress().width(28).height(28)
                    Text('正在加载协议').fontSize(14).fontColor(this.sheetSecondaryText())
                  } else {
                    Text('协议加载失败，请检查网络').fontSize(14).fontColor(this.sheetSecondaryText())
                    Button('重试')
                      .fontSize(14)
                      .fontColor(this.sheetLinkColor())
                      .backgroundColor(this.sheetSubtleBg())
                      .onClick(() => {
                        this.termsState = 'loading';
                        try {
                          this.termsController.loadUrl(this.termsUrl());
                        } catch (_) {
                          this.termsState = 'failed';
                        }
                      })
                  }
                }
                .width('100%')
                .height('100%')
                .justifyContent(FlexAlign.Center)
                .backgroundColor(this.sheetSurfaceColor())
              }
            }
            .layoutWeight(1)
            .width('100%')
          } else {
            Scroll() {
              Text(this.agreementPage === '隐私政策' ? this.privacyText : this.termsText)
                .fontSize(15).lineHeight(25).fontColor(this.sheetPrimaryText()).width('100%').padding(18)
            }.layoutWeight(1).width('100%')
          }
        }
        .width('92%')
        .height('82%')
        .constraintSize({ maxWidth: 460, maxHeight: 680 })
        .backgroundColor(this.sheetSurfaceColor())
        .borderRadius(20)
        .clip(true)
        .shadow({ radius: 24, color: '#40000000', offsetY: 8 })
      } else {
        Column({ space: 16 }) {
          Row() {
            Blank()
            Button('暂不登录')
              .type(ButtonType.Normal)
              .fontSize(13)
              .fontColor(this.sheetSecondaryText())
              .backgroundColor(Color.Transparent)
              .padding({ left: 8, right: 4, top: 4, bottom: 4 })
              .onClick(() => this.onCancel())
          }
          .width('100%')

          Column({ space: 10 }) {
            Image($r('app.media.app_start_icon'))
              .width(56)
              .height(56)
              .borderRadius(14)
              .objectFit(ImageFit.Cover)
            Text('星序画布')
              .fontSize(20)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.sheetPrimaryText())
            Text('登录账号后可在多端自动接续云端同步与官方体验额度')
              .fontSize(13)
              .fontColor(this.sheetSecondaryText())
              .textAlign(TextAlign.Center)
          }
          .width('100%')
          .alignItems(HorizontalAlign.Center)
          .padding({ bottom: 4 })

          if (this.showInviteInput) {
            Column({ space: 6 }) {
              Text('一次性注册码')
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.sheetPrimaryText())
                .width('100%')
              TextInput({ text: this.inviteCode, placeholder: '输入管理员发放的注册码（reg1.…）' })
                .height(40)
                .fontSize(14)
                .fontColor(this.sheetPrimaryText())
                .placeholderColor(this.sheetSecondaryText())
                .backgroundColor(this.sheetSubtleBg())
                .borderRadius(10)
                .padding({ left: 12, right: 12 })
                .onChange((value: string) => {
                  this.inviteCode = value;
                })
            }
            .width('100%')
          }

          // 首个登录选项：官方 LoginWithHuaweiIDButton（LoginType.ID，无需手机号权限）。
          Column({ space: 12 }) {
            Column() {
              LoginWithHuaweiIDButton({
                params: {
                  style: loginComponentManager.Style.BUTTON_RED,
                  loginType: loginComponentManager.LoginType.ID,
                  borderRadius: 20,
                  supportDarkMode: true,
                  extraStyle: {
                    buttonStyle: new loginComponentManager.ButtonStyle().loadingStyle({ show: true })
                  }
                },
                controller: this.buttonController
              })
            }
            .width('100%')
            .height(40)
            .constraintSize({ minWidth: 150, maxWidth: 400 })

            // 其他登录方式放置在华为账号登录按钮下方。
            Button('使用邮箱密码登录')
              .type(ButtonType.Capsule)
              .width('100%')
              .height(40)
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.sheetPrimaryText())
              .backgroundColor(this.sheetSubtleBg())
              .onClick(() => this.onSwitchToEmail())
          }
          .width('100%')

          if (this.inlineMessage) {
            Text(this.inlineMessage)
              .fontSize(12)
              .fontColor('#EF4444')
              .textAlign(TextAlign.Center)
              .width('100%')
          }

          // 协议区：强制展示《华为账号用户认证协议》，勾选状态与按钮控制器联动。
          Row({ space: 8 }) {
            Checkbox({ name: 'huaweiAuthTerms', group: 'huaweiAuthTermsGroup' })
              .select(this.agreementAccepted)
              .selectedColor(this.sheetLinkColor())
              .width(18)
              .height(18)
              .margin({ top: 1 })
              .onChange((checked: boolean) => {
                this.agreementAccepted = checked;
                this.buttonController.setAgreementStatus(
                  checked ? loginComponentManager.AgreementStatus.ACCEPTED : loginComponentManager.AgreementStatus.NOT_ACCEPTED
                );
                if (checked && this.inlineMessage === '请先阅读并同意用户服务协议、隐私政策和华为账号用户认证协议。') {
                  this.inlineMessage = '';
                }
              })
            Text() {
              Span('已阅读并同意 ')
                .fontSize(12)
                .fontColor(this.sheetSecondaryText())
              Span('《用户服务协议》')
                .fontSize(12).fontColor(this.sheetLinkColor())
                .onClick(() => { this.agreementPage = '用户服务协议'; })
              Span('《隐私政策》')
                .fontSize(12).fontColor(this.sheetLinkColor())
                .onClick(() => { this.agreementPage = '隐私政策'; })
              Span('《华为账号用户认证协议》')
                .fontSize(12)
                .fontColor(this.sheetLinkColor())
                .onClick(() => {
                  this.termsState = 'loading';
                  this.agreementPage = '华为账号用户认证协议';
                })
            }
            .layoutWeight(1)
            .lineHeight(18)
          }
          .width('100%')
          .alignItems(VerticalAlign.Top)
          .padding({ top: 4 })
        }
        .width('90%')
        .constraintSize({ maxWidth: 380 })
        .padding({ left: 20, right: 20, top: 14, bottom: 22 })
        .backgroundColor(this.sheetSurfaceColor())
        .borderRadius(20)
        .border({ width: 1, color: this.sheetBorderColor() })
        .shadow({ radius: 24, color: '#40000000', offsetY: 8 })
      }
    }
    .width('100%')
    .height('100%')
  }
}
