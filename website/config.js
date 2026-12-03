/* Tailwind CDN 主题配置 */
window.tailwind = window.tailwind || {};
window.tailwind.config = {
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', '"PingFang SC"', '"Hiragino Sans GB"', '"Noto Sans SC"', '"Microsoft YaHei"', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'monospace']
      },
      colors: {
        ink: '#0B0B0C',
        muted: '#6B7280',
        subtle: '#9CA3AF',
        track: '#F5F6F8',
        hairline: '#EAECEF'
      },
      boxShadow: {
        composer: '0 14px 40px -12px rgba(0, 0, 0, 0.08), 0 2px 8px -2px rgba(0, 0, 0, 0.03)',
        card: '0 10px 30px -12px rgba(0, 0, 0, 0.06), 0 1px 3px rgba(0, 0, 0, 0.03)',
        pill: '0 1px 3px rgba(0, 0, 0, 0.08)'
      }
    }
  }
};

/* 站点默认配置（部署时可直接在此修改，也支持通过 URL 参数 ?cloud=...&channel=preview 覆盖） */
window.INFINITE_CANVAS_SITE_CONFIG = Object.assign(
  {
    cloudServiceUrl: 'https://cloud.webpv.cn',
    releaseChannel: 'stable',
    webAppUrl: 'http://canvas.webpv.cn/',
    harmonyStoreUrl: 'https://appgallery.huawei.com/',
    fallbackVersion: '1.0.0',
    cliCommand: 'npx -y @clover-cn/infinite-canvas@latest serve --open'
  },
  window.INFINITE_CANVAS_SITE_CONFIG || {}
);
