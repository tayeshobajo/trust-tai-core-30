import { describe, expect, it } from "vitest";

import {
  modelForProvider,
  scoutProviderStatus,
  selectScoutProvider,
} from "./scout-provider.server";
import { buildDiscoveryRequestBody, CANDIDATE_SCHEMA } from "./scout-discovery-request";
import { acceptCandidates, discoveryEvaluation } from "@/data/scout-candidate-validation";

describe("scout provider selection", () => {
  it("prefers direct OpenAI when OPENAI_API_KEY is present", () => {
    const selected = selectScoutProvider({ OPENAI_API_KEY: "k", LOVABLE_API_KEY: "l" });
    expect(selected?.provider).toBe("openai");
    expect(selected?.model).toBe("gpt-6.1-terra");
    expect(selected?.endpoint).toBe("https://api.openai.com/v1/responses");
    expect(selected?.headers["Authorization"]).toBe("Bearer k");
    expect(selected?.headers["Lovable-API-Key"]).toBeUndefined();
  });

  it("falls back to the Lovable gateway with a vendor-prefixed model", () => {
    const selected = selectScoutProvider({ LOVABLE_API_KEY: "l" });
    expect(selected?.provider).toBe("lovable");
    expect(selected?.model).toBe("openai/gpt-5-mini");
    expect(selected?.endpoint).toBe("https://ai.gateway.lovable.dev/v1/responses");
    expect(selected?.headers["Authorization"]).toBeUndefined();
  });

  it("fails closed when nothing is configured", () => {
    expect(selectScoutProvider({})).toBeNull();
    expect(scoutProviderStatus({}).configured).toBe(false);
    expect(scoutProviderStatus({}).provider).toBeNull();
  });

  it("normalizes model overrides per provider", () => {
    expect(modelForProvider("openai", { SCOUT_DISCOVERY_MODEL: "openai/gpt-5" })).toBe("gpt-5");
    expect(modelForProvider("openai", { SCOUT_OPENAI_MODEL: "gpt-5" })).toBe("gpt-5");
    expect(modelForProvider("lovable", { SCOUT_DISCOVERY_MODEL: "gpt-5" })).toBe("openai/gpt-5");
    expect(modelForProvider("lovable", { SCOUT_DISCOVERY_MODEL: "google/gemini-3.6-flash" })).toBe(
      "google/gemini-3.6-flash",
    );
  });

  it("never exposes secrets in the config probe", () => {
    const status = scoutProviderStatus({ OPENAI_API_KEY: "super-secret" });
    expect(JSON.stringify(status)).not.toContain("super-secret");
    expect(status).toMatchObject({ configured: true, provider: "openai", model: "gpt-6.1-terra" });
    expect(status.capabilities.webSearch).toBe(true);
  });
});

describe("direct OpenAI retirement of gpt-5-mini", () => {
  const RETIRED = [
    "gpt-5-mini",
    "openai/gpt-5-mini",
    "gpt-5-mini-2025-08-07",
    "openai/gpt-5-mini-2025-08-07",
    "  gpt-5-mini  ",
  ];

  it("replaces a retired direct override under either variable", () => {
    for (const value of RETIRED) {
      expect(modelForProvider("openai", { SCOUT_DISCOVERY_MODEL: value })).toBe("gpt-6.1-terra");
      expect(modelForProvider("openai", { SCOUT_OPENAI_MODEL: value })).toBe("gpt-6.1-terra");
      const selected = selectScoutProvider({ OPENAI_API_KEY: "k", SCOUT_OPENAI_MODEL: value });
      expect(selected?.provider).toBe("openai");
      expect(selected?.model).toBe("gpt-6.1-terra");
    }
  });

  it("keeps every accepted non-retired direct override exactly as configured", () => {
    for (const value of ["gpt-5", "gpt-5.2", "gpt-5-mini-2026-01-01", "gpt-5-nano", "o4-mini"]) {
      expect(modelForProvider("openai", { SCOUT_OPENAI_MODEL: value })).toBe(value);
      expect(modelForProvider("openai", { SCOUT_DISCOVERY_MODEL: `openai/${value}` })).toBe(value);
    }
  });

  it("leaves the gateway default and gateway overrides untouched", () => {
    expect(modelForProvider("lovable", {})).toBe("openai/gpt-5-mini");
    for (const value of RETIRED.slice(0, 4)) {
      const bare = value.replace(/^openai\//, "");
      expect(modelForProvider("lovable", { SCOUT_DISCOVERY_MODEL: value })).toBe(`openai/${bare}`);
    }
    const gateway = selectScoutProvider({ LOVABLE_API_KEY: "l", SCOUT_OPENAI_MODEL: "gpt-5-mini" });
    expect(gateway?.provider).toBe("lovable");
    expect(gateway?.model).toBe("openai/gpt-5-mini");
  });
});

describe("what each provider is actually sent (mocked transport, no inference)", () => {
  const KEYS = ["OPENAI_API_KEY", "LOVABLE_API_KEY", "SCOUT_DISCOVERY_MODEL", "SCOUT_OPENAI_MODEL"];
  const OK = 'data: {"type":"response.output_text.delta","delta":"{}"}\n\n';

  async function capture(
    env: Record<string, string>,
    options: { webSearch: boolean; responseFormat?: Record<string, unknown> },
    statuses: number[] = [200],
  ) {
    const saved = KEYS.map((key) => [key, process.env[key]] as const);
    for (const key of KEYS) delete process.env[key];
    Object.assign(process.env, env);
    const original = globalThis.fetch;
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      });
      const status = statuses[calls.length - 1] ?? 200;
      return status === 200
        ? new Response(OK, { status: 200 })
        : new Response("invalid_api_key", { status });
    }) as unknown as typeof fetch;
    try {
      const { callRoadmapProvider } = await import("./roadmap-research.server");
      const answer = await callRoadmapProvider("instructions", "input json", options);
      return { calls, answer };
    } finally {
      globalThis.fetch = original;
      for (const key of KEYS) delete process.env[key];
      for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
    }
  }

  const strict = {
    type: "json_schema",
    name: "candidates",
    strict: true,
    schema: CANDIDATE_SCHEMA,
  };

  it("sends the replacement model directly, with web search and the strict schema intact", async () => {
    const { calls, answer } = await capture(
      { OPENAI_API_KEY: "k", LOVABLE_API_KEY: "l" },
      { webSearch: true, responseFormat: strict },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/responses");
    expect(calls[0]!.body["model"]).toBe("gpt-6.1-terra");
    expect(calls[0]!.body["tools"]).toEqual([{ type: "web_search" }]);
    expect(calls[0]!.body["text"]).toEqual({ format: strict });
    expect(calls[0]!.body["stream"]).toBe(true);
    expect(calls[0]!.body["store"]).toBe(false);
    expect(calls[0]!.body["reasoning"]).toEqual({ effort: "medium", summary: "auto" });
    expect(answer).toMatchObject({ provider: "openai", model: "gpt-6.1-terra" });
  });

  it("sends the replacement model when a retired override is still configured", async () => {
    const { calls } = await capture(
      { OPENAI_API_KEY: "k", SCOUT_DISCOVERY_MODEL: "openai/gpt-5-mini-2025-08-07" },
      { webSearch: false },
    );
    expect(calls[0]!.body["model"]).toBe("gpt-6.1-terra");
    expect(calls[0]!.body["tools"]).toBeUndefined();
    expect(calls[0]!.body["text"]).toEqual({ format: { type: "json_object" } });
  });

  it("sends an accepted custom override unchanged", async () => {
    const { calls, answer } = await capture(
      { OPENAI_API_KEY: "k", SCOUT_OPENAI_MODEL: "gpt-5" },
      { webSearch: true },
    );
    expect(calls[0]!.body["model"]).toBe("gpt-5");
    expect(calls[0]!.body["text"]).toBeUndefined();
    expect(answer.model).toBe("gpt-5");
  });

  it("keeps the gateway request on its existing model", async () => {
    const { calls, answer } = await capture(
      { LOVABLE_API_KEY: "l" },
      { webSearch: true, responseFormat: strict },
    );
    expect(calls[0]!.url).toBe("https://ai.gateway.lovable.dev/v1/responses");
    expect(calls[0]!.body["model"]).toBe("openai/gpt-5-mini");
    expect(calls[0]!.body["tools"]).toEqual([{ type: "web_search" }]);
    expect(calls[0]!.body["text"]).toEqual({ format: strict });
    expect(answer).toMatchObject({ provider: "lovable", model: "openai/gpt-5-mini" });
  });

  it("still falls back from a refused direct key to the unchanged gateway model", async () => {
    const { calls, answer } = await capture(
      { OPENAI_API_KEY: "k", LOVABLE_API_KEY: "l" },
      { webSearch: false },
      [401, 200],
    );
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.openai.com/v1/responses",
      "https://ai.gateway.lovable.dev/v1/responses",
    ]);
    expect(calls.map((call) => call.body["model"])).toEqual(["gpt-6.1-terra", "openai/gpt-5-mini"]);
    expect(answer).toMatchObject({ provider: "lovable", model: "openai/gpt-5-mini" });
  });
});

describe("discovery request", () => {
  it("always asks for web_search and strict structured output", () => {
    const body = buildDiscoveryRequestBody({
      model: "gpt-5-mini",
      query: "IT companies in Nashville",
      limit: 10,
      icp: "ICP text",
      calibration: "",
    }) as Record<string, any>;
    expect(body["tools"]).toEqual([{ type: "web_search" }]);
    expect(body["stream"]).toBe(true);
    expect(body["text"].format.strict).toBe(true);
    expect(body["text"].format.schema).toBe(CANDIDATE_SCHEMA);
    expect(body["instructions"]).toContain("ICP text");
    expect(body["input"]).toContain("IT companies in Nashville");
  });
});

/** A mocked provider success path: stream -> parse -> validate -> evaluate. */
function mockedProviderStream(payload: unknown): string {
  const text = JSON.stringify(payload);
  return (
    text
      .match(/.{1,40}/g)!
      .map(
        (chunk) =>
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: chunk })}\n`,
      )
      .join("") + "data: [DONE]\n"
  );
}

function parseStream(sse: string): string {
  let raw = "";
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const body = line.slice(5).trim();
    if (!body || body === "[DONE]") continue;
    const event = JSON.parse(body) as Record<string, unknown>;
    if (event["type"] === "response.output_text.delta") raw += String(event["delta"]);
  }
  return raw;
}

describe("mocked provider success path", () => {
  const payload = {
    candidates: [
      {
        company_name: "Nashville Managed IT",
        website: "https://www.nashvillemanagedit.com",
        location: "Nashville, TN",
        industry: "Managed IT services",
        summary: "Managed IT provider serving mid-market clients.",
        discovery_reason: "US B2B IT services firm with public services pages.",
        observed_evidence: [
          {
            statement: "Lists managed IT services",
            source_url: "https://www.nashvillemanagedit.com/services",
          },
          {
            statement: "Based in Nashville, TN",
            source_url: "https://www.nashvillemanagedit.com/contact",
          },
        ],
        source_urls: ["https://www.nashvillemanagedit.com/services"],
        unknowns: ["Headcount not published"],
        icp_fit: {
          light: "green",
          score: 78,
          confidence: "moderate",
          reasoning: "Matches services and geography; size unknown.",
          criteria: [
            {
              name: "B2B services",
              weight: 30,
              status: "met",
              score_contribution: 30,
              evidence: "Services page",
              source_urls: [],
              confidence: "high",
            },
            {
              name: "Headcount 10-250",
              weight: 20,
              status: "unknown",
              score_contribution: 0,
              evidence: "Not published",
              source_urls: [],
              confidence: "unknown",
            },
          ],
        },
      },
      // duplicate root domain (www + path), must be de-duped, not rejected
      {
        company_name: "Nashville Managed IT (dup)",
        website: "http://nashvillemanagedit.com/about",
        source_urls: ["https://x.com"],
        observed_evidence: [],
        icp_fit: {},
      },
      // evidence-free, must be rejected
      {
        company_name: "No Evidence Co",
        website: "https://noevidence.com",
        source_urls: [],
        observed_evidence: [],
        icp_fit: {},
      },
      // malformed website, must be rejected
      {
        company_name: "Broken",
        website: "not a url",
        source_urls: ["https://x.com"],
        observed_evidence: [],
        icp_fit: {},
      },
    ],
  };

  it("parses, validates, dedupes and evaluates without injecting fixtures", () => {
    const raw = parseStream(mockedProviderStream(payload));
    const parsed = JSON.parse(raw) as { candidates: any[] };
    const { accepted, rejected, duplicates } = acceptCandidates(parsed.candidates);

    expect(accepted).toHaveLength(1);
    expect(rejected).toBe(2);
    expect(duplicates).toBe(1);
    expect(accepted[0]!.domain).toBe("nashvillemanagedit.com");
    expect(accepted[0]!.candidate.source_urls!.length).toBeGreaterThan(0);

    const evaluation = discoveryEvaluation(accepted[0]!.candidate, {
      icpVersion: 3,
      at: "2026-01-01T00:00:00Z",
    });
    // Conservative: green claimed with only 2 evidence points is demoted.
    expect(evaluation["light"]).toBe("yellow");
    expect(evaluation["score"]).toBe(78);
    expect(evaluation["confidence"]).toBe("moderate");
    expect(evaluation["icpVersion"]).toBe(3);

    // Unknown evidence must never read as a mismatch.
    const criteria = evaluation["criteria"] as Array<Record<string, unknown>>;
    const unknown = criteria.find((c) => c["label"] === "Headcount 10-250");
    expect(unknown?.["state"]).toBe("missing");
    expect(unknown?.["state"]).not.toBe("mismatch");
  });
});
