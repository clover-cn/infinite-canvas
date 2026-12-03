import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import { runCli } from "./cli.js";
import { createDevWeb } from "./dev-web.js";

// 开发模式自动读取 CLI 或 Web 目录的 .env.development.local，与 pnpm dev:web 保持同一套云服务地址。
const cliEnv = loadEnv("development", fileURLToPath(new URL("../", import.meta.url)), ["CLOUD_", "VITE_CLOUD_"]);
const webEnv = loadEnv("development", fileURLToPath(new URL("../../web/", import.meta.url)), ["CLOUD_", "VITE_CLOUD_"]);
const cloudServiceUrl = process.env.CLOUD_SERVICE_URL
    || process.env.VITE_CLOUD_SERVICE_URL
    || cliEnv.CLOUD_SERVICE_URL
    || cliEnv.VITE_CLOUD_SERVICE_URL
    || webEnv.CLOUD_SERVICE_URL
    || webEnv.VITE_CLOUD_SERVICE_URL
    || "";
const cloudReleaseChannel = process.env.CLOUD_RELEASE_CHANNEL
    || process.env.VITE_CLOUD_RELEASE_CHANNEL
    || cliEnv.CLOUD_RELEASE_CHANNEL
    || cliEnv.VITE_CLOUD_RELEASE_CHANNEL
    || webEnv.CLOUD_RELEASE_CHANNEL
    || webEnv.VITE_CLOUD_RELEASE_CHANNEL
    || "stable";

await runCli({ create: createDevWeb }, import.meta.url, cloudServiceUrl, cloudReleaseChannel);
