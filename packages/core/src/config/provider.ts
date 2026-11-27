/**
 * Provider config mapping helpers.
 *
 * Maps JARVIS CustomProviderConfig to the Copilot SDK ProviderConfig shape.
 */

import { ContentNormalizer } from "../provider/content-normalizer.js";
import type { CustomProviderConfig } from "./types.js";

/**
 * Active content normalizer.
 *
 * Module-level (not per-call) because `toSDKProviderConfig()` is synchronous and
 * is invoked from three places per app run: the orchestrator session, the legacy
 * single-session mode, and the `route_to_agent` tool that spawns sub-agent
 * sessions. It is started by `JarvisClient.start()` before any session exists,
 * so all three see the same proxy address.
 */
let activeNormalizer: ContentNormalizer | null = null;

/**
 * Start the loopback `content: null` rewrite proxy when the provider opts in.
 *
 * No-ops (returning undefined) when the option is off, or when the wire format
 * is one this proxy does not understand: the Anthropic Messages API and the
 * OpenAI Responses API (which sends an `input` array, not `messages`).
 *
 * Failures are swallowed deliberately — a proxy that cannot bind must never
 * prevent the app from starting, it just falls back to a direct connection.
 *
 * @returns the proxy baseUrl, or undefined when not started.
 */
export async function startContentNormalizer(
  config: CustomProviderConfig,
  verbose = false
): Promise<string | undefined> {
  await stopContentNormalizer();

  if (!config.normalizeNullContent) return undefined;
  if (config.type !== "openai") return undefined;
  if (config.wireApi === "responses") return undefined;

  const normalizer = new ContentNormalizer({
    upstreamBaseUrl: config.baseUrl,
    verbose,
  });

  try {
    const proxyBaseUrl = await normalizer.start();
    activeNormalizer = normalizer;
    if (verbose) {
      console.log(`[content-normalizer] ${config.baseUrl} -> ${proxyBaseUrl}`);
    }
    return proxyBaseUrl;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[content-normalizer] failed to start, using the provider directly: ${message}`
    );
    return undefined;
  }
}

/** Stop the rewrite proxy if one is running. Idempotent. */
export async function stopContentNormalizer(): Promise<void> {
  const normalizer = activeNormalizer;
  if (!normalizer) return;
  activeNormalizer = null;
  await normalizer.stop();
}

/**
 * Resolve the baseUrl a session should actually talk to: the loopback proxy when
 * one is running for this exact upstream, otherwise the provider itself.
 */
function resolveEffectiveBaseUrl(config: CustomProviderConfig): string {
  if (activeNormalizer && activeNormalizer.upstreamBaseUrl === config.baseUrl) {
    return activeNormalizer.proxyBaseUrl;
  }
  return config.baseUrl;
}

/**
 * Resolve the effective BYOK provider config by layering environment variables
 * over the config-file provider block. This enables a **pure env-var launch**
 * (no YAML required) — ideal for zero-cost local models like Ollama:
 *
 *   export PROMPTWRIGHT_PROVIDER_TYPE=openai
 *   export PROMPTWRIGHT_PROVIDER_BASE_URL=http://localhost:11434/v1
 *   export PROMPTWRIGHT_PROVIDER_MODEL=gemma4:12b
 *   # no API key needed for local Ollama
 *
 * Config-file values take precedence; env vars fill any gaps. Returns undefined
 * when neither source supplies the minimum (baseUrl + model). The API key is
 * intentionally optional so local providers work key-less.
 *
 * @param configProvider - The provider block from the loaded config (optional)
 * @param env - Environment source (defaults to process.env; injectable for tests)
 */
export function resolveProviderConfig(
  configProvider?: Partial<CustomProviderConfig>,
  env: NodeJS.ProcessEnv = process.env
): CustomProviderConfig | undefined {
  const baseUrl = configProvider?.baseUrl ?? env.PROMPTWRIGHT_PROVIDER_BASE_URL;
  const model = configProvider?.model ?? env.PROMPTWRIGHT_PROVIDER_MODEL;

  // BYOK needs at least an endpoint and a model. Key is optional (local/Ollama).
  if (!baseUrl || !model) {
    return undefined;
  }

  const envType = env.PROMPTWRIGHT_PROVIDER_TYPE as
    | CustomProviderConfig["type"]
    | undefined;

  return {
    ...configProvider,
    // Default to "openai" — the generic OpenAI-compatible type that covers
    // OpenAI, gateways, and local Ollama.
    type: configProvider?.type ?? envType ?? "openai",
    baseUrl,
    model,
    apiKey: configProvider?.apiKey ?? env.PROMPTWRIGHT_PROVIDER_API_KEY,
    bearerToken:
      configProvider?.bearerToken ?? env.PROMPTWRIGHT_PROVIDER_BEARER_TOKEN,
    normalizeNullContent:
      configProvider?.normalizeNullContent ??
      ["1", "true"].includes(
        (env.PROMPTWRIGHT_PROVIDER_NORMALIZE_NULL_CONTENT ?? "").toLowerCase()
      ),
  };
}

/**
 * SDK ProviderConfig shape (from @github/copilot-sdk SessionConfig.provider).
 */
export interface SDKProviderConfig {
  type?: "openai" | "azure" | "anthropic";
  wireApi?: "completions" | "responses";
  baseUrl: string;
  apiKey?: string;
  bearerToken?: string;
  azure?: { apiVersion?: string };
  headers?: Record<string, string>;
  wireModel?: string;
  maxPromptTokens?: number;
  maxOutputTokens?: number;
}

/**
 * Convert a Promptwright CustomProviderConfig to the SDK ProviderConfig.
 * Resolves the API key / bearer token from config or environment variables
 * (PROMPTWRIGHT_PROVIDER_API_KEY / PROMPTWRIGHT_PROVIDER_BEARER_TOKEN), so the
 * app can run login-less from env alone.
 *
 * When a content normalizer is running for this exact upstream, `baseUrl` is
 * swapped for the loopback proxy address; every other field (auth, headers,
 * wire API, token limits) is forwarded verbatim and untouched by the proxy.
 */
export function toSDKProviderConfig(config: CustomProviderConfig): SDKProviderConfig {
  const apiKey = config.apiKey || process.env.PROMPTWRIGHT_PROVIDER_API_KEY;
  const bearerToken =
    config.bearerToken || process.env.PROMPTWRIGHT_PROVIDER_BEARER_TOKEN;

  return {
    type: config.type,
    baseUrl: resolveEffectiveBaseUrl(config),
    // bearerToken takes precedence over apiKey when both are set.
    ...(bearerToken ? { bearerToken } : apiKey ? { apiKey } : {}),
    ...(config.wireApi ? { wireApi: config.wireApi } : {}),
    ...(config.headers ? { headers: config.headers } : {}),
    ...(config.wireModel ? { wireModel: config.wireModel } : {}),
    ...(config.maxPromptTokens ? { maxPromptTokens: config.maxPromptTokens } : {}),
    ...(config.maxOutputTokens ? { maxOutputTokens: config.maxOutputTokens } : {}),
    ...(config.type === "azure"
      ? { azure: { apiVersion: config.azureApiVersion || "2024-10-21" } }
      : {}),
  };
}
