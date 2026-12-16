/* Tailwind CDN 主题配置 */
window.tailwind = window.tailwind || {};
window.tailwind.config = {
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Plus Jakarta Sans"', '"PingFang SC"', '"Hiragino Sans GB"', '"Noto Sans SC"', '"Microsoft YaHei"', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'monospace']
      },
      colors: {
        ink: '#0B0B0C',
        muted: '#5F6672',
        subtle: '#8F96A3',
        track: '#F5F6F8',
        hairline: '#E8EBF0',
        live: '#10B981'
      },
      boxShadow: {
        composer: '0 18px 46px -14px rgba(11, 11, 12, 0.10), 0 2px 8px -2px rgba(11, 11, 12, 0.04)',
        card: '0 10px 30px -14px rgba(11, 11, 12, 0.07), 0 1px 3px rgba(11, 11, 12, 0.03)',
        pill: '0 1px 3px rgba(11, 11, 12, 0.07)'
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
    fallbackVersion: '1.0.0'
  },
  window.INFINITE_CANVAS_SITE_CONFIG || {}
);
