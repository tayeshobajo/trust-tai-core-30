/** Local-only inert QA fixture. No entrypoint, listener, provider, storage or runtime binding.
 * This public RFC 8032 verification key is test material, not an active identity.
 * Never import this fixture from application routes or deploy it.
 */
import { createPublicKey, verify } from "node:crypto";
import { Buffer } from "node:buffer";
export const DIAGNOSTIC_URL =
  "https://okydosoacqdnursmmenf.supabase.co/functions/v1/studio-research-coordinator/diagnostic";
export const BODY_READ_TIMEOUT_MS = 1000;
export const STAGES = [
  "method",
  "body_missing",
  "body_timeout",
  "body_limit",
  "body_error",
  "outer_json",
  "outer_shape",
  "token_format",
  "signature_invalid",
  "signature_error",
  "payload_json",
  "payload_shape",
  "clock_bounds",
  "canonical_url",
  "internal_error",
  "accepted",
] as const;
type Stage = (typeof STAGES)[number];
const publicKey = createPublicKey({
  format: "der",
  type: "spki",
  key: Buffer.from(
    "302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
    "hex",
  ),
});
class Deny extends Error {
  constructor(readonly stage: Stage) {
    super(stage);
  }
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
async function readBody(request: Request): Promise<string> {
  if (!request.body) throw new Deny("body_missing");
  const reader = request.body.getReader();
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Deny("body_timeout")), BODY_READ_TIMEOUT_MS);
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      let item: ReadableStreamReadResult<Uint8Array>;
      try {
        item = await Promise.race([reader.read(), timeout]);
      } catch (error) {
        throw error instanceof Deny ? error : new Deny("body_error");
      }
      if (item.done) {
        finished = true;
        break;
      }
      total += item.value.length;
      if (total > 4096) throw new Deny("body_limit");
      chunks.push(item.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // Cleanup cannot extend the deadline even if cancellation rejects or stalls.
    if (!finished) {
      try {
        void reader.cancel().catch(() => {});
      } catch {
        /* inert cleanup */
      }
    }
    reader.releaseLock();
  }
}
function json(raw: string, stage: Stage): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Deny(stage);
  }
}
function observed(request: Request) {
  const url = new URL(request.url);
  return {
    method: request.method === "POST" ? "POST" : request.method === "GET" ? "GET" : "other",
    protocol: url.protocol === "https:" ? "https" : url.protocol === "http:" ? "http" : "other",
    host:
      url.hostname === "okydosoacqdnursmmenf.supabase.co"
        ? "expected_host"
        : ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
          ? "loopback"
          : "other",
    path:
      url.pathname === "/functions/v1/studio-research-coordinator/diagnostic"
        ? "expected_path"
        : url.pathname === "/studio-research-coordinator/diagnostic"
          ? "function_relative"
          : url.pathname === "/diagnostic"
            ? "diagnostic_only"
            : "other",
    query: url.search ? "present" : "absent",
  };
}
export function createDiagnosticFixture(
  version: 2 | 3 | 4,
  destinationMatches: (url: string, method: string, canonical: string) => boolean = (
    url,
    method,
    canonical,
  ) => method === "POST" && url === canonical,
) {
  return async function diagnostic(
    request: Request,
    now: () => number = Date.now,
  ): Promise<Response> {
    let stage: Stage = "internal_error";
    let signature = "unchecked";
    let destination = "unchecked";
    try {
      if (request.method !== "POST") throw new Deny("method");
      const outer = json(await readBody(request), "outer_json");
      if (!record(outer) || Object.keys(outer).length !== 1 || typeof outer["token"] !== "string")
        throw new Deny("outer_shape");
      const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(outer["token"]);
      const bodyEncoded = match?.[1],
        signatureEncoded = match?.[2];
      if (!bodyEncoded || !signatureEncoded) throw new Deny("token_format");
      const bytes = Buffer.from(bodyEncoded, "base64url"),
        signed = Buffer.from(signatureEncoded, "base64url");
      if (
        bytes.toString("base64url") !== bodyEncoded ||
        signed.toString("base64url") !== signatureEncoded
      )
        throw new Deny("token_format");
      let valid = false;
      try {
        valid = signed.length === 64 && verify(null, bytes, publicKey, signed);
      } catch {
        signature = "error";
        throw new Deny("signature_error");
      }
      signature = valid ? "valid" : "invalid";
      if (!valid) throw new Deny("signature_invalid");
      const payload = json(bytes.toString("utf8"), "payload_json");
      if (
        !record(payload) ||
        Object.keys(payload).sort().join(",") !== "domain,expiresAt,issuedAt,nonce" ||
        payload["domain"] !== "studio-callback-inert/v1" ||
        typeof payload["nonce"] !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          payload["nonce"],
        ) ||
        typeof payload["issuedAt"] !== "number" ||
        typeof payload["expiresAt"] !== "number"
      )
        throw new Deny("payload_shape");
      const issued = payload["issuedAt"],
        expires = payload["expiresAt"],
        clock = now();
      if (
        !Number.isSafeInteger(clock) ||
        !Number.isSafeInteger(issued) ||
        !Number.isSafeInteger(expires) ||
        issued < 0 ||
        issued > clock ||
        expires <= clock ||
        expires <= issued ||
        expires - issued > 30000
      )
        throw new Deny("clock_bounds");
      destination = destinationMatches(request.url, request.method, DIAGNOSTIC_URL)
        ? "match"
        : "mismatch";
      if (destination !== "match") throw new Deny("canonical_url");
      stage = "accepted";
    } catch (error) {
      stage = error instanceof Deny ? error.stage : "internal_error";
    }
    const accepted = stage === "accepted";
    const payload =
      version === 2
        ? { build: "studio-callback-inert-v2", status: accepted ? "signature_verified" : "denied" }
        : {
            build: `studio-callback-inert-v${version}`,
            status: accepted ? "signature_verified" : "denied",
            stage,
            checks: { destination, signature },
            observed: observed(request),
          };
    return Response.json(payload, {
      status: accepted ? 200 : 403,
      headers: { "cache-control": "no-store" },
    });
  };
}
