/**
 * 画面水印与 MP4 隐式标识均验证后才允许发布到系统选择器。
 * API 26 的 addWatermark 只负责画面；不能凭调用成功推断 moov.udta.meta 也已写入。
 */
export async function markGeneratedVideo(_input: string, _output: string, _metadata: string): Promise<void> {
  throw new Error('当前版本尚不支持为 AI 视频同时写入画面和文件标识，视频未导出，原件保留。');
}
