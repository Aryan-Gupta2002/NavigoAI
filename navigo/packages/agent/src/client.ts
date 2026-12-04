import type OpenAI from "openai";
import {
  DEFAULT_LLM_MAX_RETRIES,
  DEFAULT_LLM_MODEL,
  DEFAULT_LLM_REQUEST_TIMEOUT_MS,
} from "@repo/shared";
import { AgentExecutionError } from "./errors.js";

export interface AgentLlmConfig {
  apiKey?: string;
  baseUrl?: string;
  model: string;
  requestTimeoutMs: number;
  maxRetries: number;
}

export const DEFAULT_LLM_CONFIG: Readonly<AgentLlmConfig> = {
  model: DEFAULT_LLM_MODEL,
  requestTimeoutMs: DEFAULT_LLM_REQUEST_TIMEOUT_MS,
  maxRetries: DEFAULT_LLM_MAX_RETRIES,
};

/**
 * Resolve provider configuration. Environment variables are read only when an
 * actual LLM request is made, never at module import time.
 */
export function resolveLlmConfig(
  overrides?: Partial<AgentLlmConfig>,
): AgentLlmConfig {
  const model = overrides?.model ?? DEFAULT_LLM_CONFIG.model;
  const requestTimeoutMs =
    overrides?.requestTimeoutMs ?? DEFAULT_LLM_CONFIG.requestTimeoutMs;
  const maxRetries = overrides?.maxRetries ?? DEFAULT_LLM_CONFIG.maxRetries;

  if (typeof model !== "string" || model.trim() === "") {
    throw new AgentExecutionError(
      "LLM_CONFIG_MISSING",
      "A non-empty LLM model name is required.",
    );
  }

  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new AgentExecutionError(
      "LLM_CONFIG_MISSING",
      "LLM request timeout must be a positive integer.",
    );
  }

  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new AgentExecutionError(
      "LLM_CONFIG_MISSING",
      "LLM retry count must be a non-negative integer.",
    );
  }

  return {
    apiKey: overrides?.apiKey,
    baseUrl: overrides?.baseUrl,
    model,
    requestTimeoutMs,
    maxRetries,
  };
}

function requireProviderConfig(config: AgentLlmConfig): {
  apiKey: string;
  baseURL: string;
} {
  const apiKey = config.apiKey ?? process.env.EXPERIENTIAL_LAB_API_KEY;
  const baseURL = config.baseUrl ?? process.env.EXPERIENTIAL_LAB_BASE_URL;

  if (!apiKey || apiKey.trim() === "") {
    throw new AgentExecutionError(
      "LLM_CONFIG_MISSING",
      "EXPERIENTIAL_LAB_API_KEY is not configured.",
    );
  }

  if (!baseURL || baseURL.trim() === "") {
    throw new AgentExecutionError(
      "LLM_CONFIG_MISSING",
      "EXPERIENTIAL_LAB_BASE_URL is not configured.",
    );
  }

  return { apiKey, baseURL };
}

let cachedClient:
  | { key: string; client: OpenAI }
  | undefined;

/**
 * Lazily import and construct the OpenAI SDK client. The SDK's own retries are
 * disabled because `decide-action.ts` implements one bounded, cancellable retry
 * loop instead of stacking two independent retry mechanisms.
 */
export async function getOpenAiClient(
  config: AgentLlmConfig,
): Promise<OpenAI> {
  const { apiKey, baseURL } = requireProviderConfig(config);
  const key = `${baseURL}::${config.requestTimeoutMs}`;

  if (cachedClient?.key === key) {
    return cachedClient.client;
  }

  const { default: OpenAIClient } = await import("openai");
  const client = new OpenAIClient({
    apiKey,
    baseURL,
    timeout: config.requestTimeoutMs,
    maxRetries: 0,
  });

  cachedClient = { key, client };
  return client;
}

export function resetCachedClientForTests(): void {
  cachedClient = undefined;
}
