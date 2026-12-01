#!/bin/sh
set -e

# Executed automatically by the official nginx image entrypoint through /docker-entrypoint.d/*.sh before nginx starts.
# Generate runtime config.js from environment variables. Each analytics provider has an independent variable;
# unset providers remain disabled, load no scripts, and send no external requests. Multiple providers may be enabled together.

# GA4 and Baidu IDs contain only letters, numbers, and hyphens. Remove other characters
# so quotes and similar values cannot break the JavaScript strings in config.js as a defense-in-depth measure.
sanitize_id() {
    printf '%s' "$1" | tr -cd 'A-Za-z0-9-'
}

GA4_ID=$(sanitize_id "${ANALYTICS_GA4_ID:-}")
BAIDU_ID=$(sanitize_id "${ANALYTICS_BAIDU_ID:-}")
# 只接受可安全插入配置的 HTTPS 地址和标识。
CLOUD_URL=$(printf '%s' "${CLOUD_SERVICE_URL:-}" | sed -nE '/^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._\/-]*)?$/p' | tr -d '\n')
CLOUD_CHANNEL=$(sanitize_id "${CLOUD_RELEASE_CHANNEL:-}")
CLOUD_BUILD=$(printf '%s' "${CLOUD_WEB_BUILD_ID:-}" | tr -cd 'A-Za-z0-9._-')

cat > /usr/share/nginx/html/config.js <<EOF
window.__RUNTIME_CONFIG__ = {
  ANALYTICS_GA4_ID: "${GA4_ID}",
  ANALYTICS_BAIDU_ID: "${BAIDU_ID}",
  CLOUD_SERVICE_URL: "${CLOUD_URL}",
  CLOUD_RELEASE_CHANNEL: "${CLOUD_CHANNEL}",
  CLOUD_WEB_BUILD_ID: "${CLOUD_BUILD}"
};
EOF
