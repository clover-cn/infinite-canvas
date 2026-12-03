#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { runCli } from "./cli.js";

declare const __BUILT_CLOUD_SERVICE_URL__: string | undefined;
declare const __BUILT_CLOUD_RELEASE_CHANNEL__: string | undefined;
const builtCloudUrl = typeof __BUILT_CLOUD_SERVICE_URL__ === "string" ? __BUILT_CLOUD_SERVICE_URL__ : "";
const builtCloudChannel = typeof __BUILT_CLOUD_RELEASE_CHANNEL__ === "string" && __BUILT_CLOUD_RELEASE_CHANNEL__ ? __BUILT_CLOUD_RELEASE_CHANNEL__ : "stable";
const cloudServiceUrl = process.env.CLOUD_SERVICE_URL || process.env.VITE_CLOUD_SERVICE_URL || builtCloudUrl;
const cloudReleaseChannel = process.env.CLOUD_RELEASE_CHANNEL || process.env.VITE_CLOUD_RELEASE_CHANNEL || builtCloudChannel;

await runCli({ directory: fileURLToPath(new URL("./ui/", import.meta.url)) }, import.meta.url, cloudServiceUrl, cloudReleaseChannel);
