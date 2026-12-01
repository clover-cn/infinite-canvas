export type StorageMode = "browser" | "server";

export type RuntimeConfig = {
    CLOUD_SERVICE_URL?: string;
    CLOUD_RELEASE_CHANNEL?: string;
    CLOUD_WEB_BUILD_ID?: string;
    /**
     * Google Analytics 4 的衡量 ID。
     */
    ANALYTICS_GA4_ID?: string;
    /**
     * 百度统计站点 ID。
     */
    ANALYTICS_BAIDU_ID?: string;
};
