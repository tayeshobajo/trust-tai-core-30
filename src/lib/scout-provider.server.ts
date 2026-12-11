/**
 * Scout, explicit AI provider selection (server only).
 *
 * Trust Tai owns which intelligence provider answered. Selection is explicit
 * and recorded truthfully on every run and evaluation:
 *
 *   1. `OPENAI_API_KEY` present  → direct OpenAI Responses API (`gpt-6.1-terra`).
 *   2. otherwise `LOVABLE_API_KEY` → Lovable AI Gateway (`openai/gpt-5-mini`).
 *   3. neither                    → not configured; Scout fails closed and
 *                                   never substitutes preview/demo prospects.
 *
 * A direct OpenAI call is never labelled `lovable`, and vice versa.
 */

export type ScoutProviderName = "openai" | "lovable";

export const OPENAI_DEFAULT_MODEL = "gpt-6.1-terra";
export const GATEWAY_DEFAULT_MODEL = "openai/gpt-5-mini";

export interface ScoutProvider {
  provider: ScoutProviderName;
  model: string;
  endpoint: string;
  /** Auth + routing headers. Never logged, never returned to the browser. */
  headers: Record<string, string>;
}

type Env = Record<string, string | undefined>;

/**
 * Direct OpenAI ids that no longer answer. A leftover override naming one of
 * them is replaced by the direct default, so it cannot undo the migration.
 * Exact ids only: every other override is sent as configured, and the gateway
 * route never consults this list.
 */
const RETIRED_DIRECT_OPENAI_MODELS: ReadonlySet<string> = new Set([
  "gpt-5-mini",
  "gpt-5-mini-2025-08-07",
]);

function configuredModel(env: Env): string | undefined {
  const value = env["SCOUT_DISCOVERY_MODEL"] || env["SCOUT_OPENAI_MODEL"];
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

/** Direct OpenAI takes bare model ids; the gateway requires a vendor prefix. */
export function modelForProvider(provider: ScoutProviderName, env: Env = process.env): string {
  const configured = configuredModel(env);
  if (provider === "openai") {
    if (!configured) return OPENAI_DEFAULT_MODEL;
    const bare = configured.startsWith("openai/") ? configured.slice("openai/".length) : configured;
    return RETIRED_DIRECT_OPENAI_MODELS.has(bare) ? OPENAI_DEFAULT_MODEL : bare;
  }
  if (!configured) return GATEWAY_DEFAULT_MODEL;
  return configured.includes("/") ? configured : `openai/${configured}`;
}

/** The provider Scout will actually use, or null when nothing is configured. */
export function selectScoutProvider(env: Env = process.env): ScoutProvider | null {
  const openaiKey = env["OPENAI_API_KEY"]?.trim();
  if (openaiKey) {
    return {
      provider: "openai",
      model: modelForProvider("openai", env),
      endpoint: "https://api.openai.com/v1/responses",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${openaiKey}`,
      },
    };
  }

  return lovableGatewayProvider(env);
}

/**
 * The Lovable AI Gateway, when its key is present. Kept separate from
 * selection so a direct OpenAI run that fails for a key or billing reason can
 * be retried here rather than leaving Scout with nothing to reason with.
 */
export function lovableGatewayProvider(env: Env = process.env): ScoutProvider | null {
  const lovableKey = env["LOVABLE_API_KEY"]?.trim();
  if (!lovableKey) return null;
  return {
    provider: "lovable",
    model: modelForProvider("lovable", env),
    endpoint: "https://ai.gateway.lovable.dev/v1/responses",
    headers: {
      "Content-Type": "application/json",
      "Lovable-API-Key": lovableKey,
      "X-Lovable-AIG-SDK": "fetch",
    },
  };
}

/** Secret-free status for the config probe. */
export function scoutProviderStatus(env: Env = process.env): {
  configured: boolean;
  provider: ScoutProviderName | null;
  model: string | null;
  capabilities: { webSearch: boolean; structuredOutput: boolean; streaming: boolean };
  fallbackAvailable: boolean;
} {
  const selected = selectScoutProvider(env);
  return {
    configured: Boolean(selected),
    provider: selected?.provider ?? null,
    model: selected?.model ?? null,
    capabilities: {
      webSearch: Boolean(selected),
      structuredOutput: Boolean(selected),
      streaming: Boolean(selected),
    },
    fallbackAvailable: Boolean(env["LOVABLE_API_KEY"]?.trim()),
  };
}
