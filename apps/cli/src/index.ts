#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { runCli } from "./cli.js";

declare const __BUILT_CLOUD_SERVICE_URL__: string | undefined;
const builtCloudUrl = typeof __BUILT_CLOUD_SERVICE_URL__ === "string" ? __BUILT_CLOUD_SERVICE_URL__ : "";
const cloudServiceUrl = process.env.CLOUD_SERVICE_URL || process.env.VITE_CLOUD_SERVICE_URL || builtCloudUrl;

await runCli({ directory: fileURLToPath(new URL("./ui/", import.meta.url)) }, import.meta.url, cloudServiceUrl);
