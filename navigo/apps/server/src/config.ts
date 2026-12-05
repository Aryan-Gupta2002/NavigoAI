import { fileURLToPath } from "node:url";
import path from "node:path";
import type { ServerConfig } from "./types.js";

const serverDirectory = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function parsePort(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 4_000;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error("SERVER_PORT must be an integer between 1 and 65535");
  }
  return parsed;
}

function parseApprovalTimeout(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 120_000;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 10 * 60_000) {
    throw new Error("SERVER_APPROVAL_TIMEOUT_MS must be between 1000 and 600000");
  }
  return parsed;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("SERVER_BROWSER_HEADLESS must be true or false");
}

function parseOrigins(value: string | undefined): string[] {
  const raw = value?.trim()
    ? value.split(",").map((origin) => origin.trim()).filter(Boolean)
    : ["http://localhost:3000", "http://127.0.0.1:3000"];
  const origins = new Set<string>();
  for (const origin of raw) {
    const parsed = new URL(origin);
    if (!new Set(["http:", "https:"]).has(parsed.protocol) || parsed.origin !== origin) {
      throw new Error("SERVER_ALLOWED_ORIGINS must contain exact HTTP(S) origins");
    }
    origins.add(parsed.origin);
  }
  return [...origins];
}

export function loadServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  const host = env.SERVER_HOST?.trim() || "127.0.0.1";
  if (!new Set(["127.0.0.1", "localhost", "::1"]).has(host.toLowerCase())) {
    throw new Error("SERVER_HOST must be a loopback address");
  }
  const screenshotSetting = env.SERVER_SCREENSHOT_DIR?.trim();
  const screenshotDirectory = screenshotSetting
    ? path.resolve(serverDirectory, screenshotSetting)
    : path.resolve(serverDirectory, "runtime", "screenshots");
  const relativeArtifactPath = path.relative(serverDirectory, screenshotDirectory);
  if (relativeArtifactPath.startsWith("..") || path.isAbsolute(relativeArtifactPath)) {
    throw new Error("SERVER_SCREENSHOT_DIR must remain within the server workspace");
  }

  return {
    host,
    port: parsePort(env.SERVER_PORT),
    allowedOrigins: parseOrigins(env.SERVER_ALLOWED_ORIGINS),
    browserHeadless: parseBoolean(env.SERVER_BROWSER_HEADLESS, false),
    approvalTimeoutMs: parseApprovalTimeout(env.SERVER_APPROVAL_TIMEOUT_MS),
    screenshotDirectory,
    requestBodyLimit: "64kb",
  };
}
