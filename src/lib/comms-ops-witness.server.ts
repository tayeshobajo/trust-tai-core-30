/**
 * Server-injected, metadata-only witness. No environment fallback, deployed
 * binding, database client, logging, or automatic retries. The injected store
 * must authorize this pinned scope on every read/commit and atomically compare
 * batch.from to its committed cursor, persist entries and advance to batch.to.
 * publishScoped resolves only AFTER commit with the actual committed revision;
 * a stale writer must reject, never return an acknowledgement or guessed number.
 */
export const WITNESS_MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
export const WITNESS_MAX_PAGES = 10;
export const WITNESS_MAX_MESSAGES = 250;
export const WITNESS_PAGE_SIZE = 25;
const FORBIDDEN_LABELS = new Set(["SPAM", "TRASH", "SENT", "DRAFT"]);

export interface WitnessBinding {
  enabled: boolean;
  organizationId: string;
  integrationId: string;
  mailbox: string;
  labelId: string;
  labelName: string;
  /** Activation lower bound, epoch milliseconds; never used as a cursor fallback. */
  startAt: number;
  /** Explicit forward end, if supplied: must be <= now and <= cursor + 24h. */
  endAt?: number;
  hashKey: string;
  /** Authoritative committed covered-through position, canonical UTC ISO string. */
  readVerifiedCursor: () => Promise<string>;
  /** Atomic scoped compare-and-commit; strictly positive safe-integer revision. */
  publishScoped: (batch: WitnessPayload) => Promise<number>;
}
export interface WitnessReference {
  id: string;
  thread_ref: string;
  received_at: string;
}
export interface WitnessPayload {
  scope: string;
  from: string;
  to: string;
  entries: WitnessReference[];
}
export type WitnessReason =
  | "invalid_binding"
  | "invalid_cursor"
  | "cursor_failed"
  | "stale_cursor"
  | "invalid_window"
  | "identity_mismatch"
  | "label_mismatch"
  | "repeated_page_token"
  | "scan_capped"
  | "forbidden_label"
  | "out_of_scope_label"
  | "malformed_metadata"
  | "watermark_moved"
  | "provider_failed"
  | "publish_failed"
  | "invalid_commit_receipt";
export type WitnessReport =
  | { status: "published"; count: number; revision: number }
  | { status: "skipped"; reason: "disabled" }
  | { status: "rejected"; reason: WitnessReason };
export type WitnessGet = <T>(path: string) => Promise<T>;
class Reject extends Error {
  constructor(readonly reason: WitnessReason) {
    super(reason);
  }
}
const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const validTime = (value: number) =>
  Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
function cursorTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return validTime(at) && new Date(at).toISOString() === value ? at : null;
}
async function readCursor(binding: WitnessBinding): Promise<string> {
  try {
    return await binding.readVerifiedCursor();
  } catch {
    throw new Reject("cursor_failed");
  }
}
async function hmac(key: string, value: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(value)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function runOpsWitness(input: {
  binding: WitnessBinding;
  get: WitnessGet;
  now: number;
}): Promise<WitnessReport> {
  const { binding, get, now } = input;
  if (binding.enabled !== true) return { status: "skipped", reason: "disabled" };
  if (
    ![
      binding.organizationId,
      binding.integrationId,
      binding.mailbox,
      binding.labelId,
      binding.labelName,
      binding.hashKey,
    ].every(nonempty) ||
    typeof binding.readVerifiedCursor !== "function" ||
    typeof binding.publishScoped !== "function" ||
    !validTime(binding.startAt) ||
    !validTime(now)
  )
    return { status: "rejected", reason: "invalid_binding" };

  try {
    const from = await readCursor(binding);
    const start = cursorTime(from);
    if (start === null || start < binding.startAt || start > now)
      throw new Reject("invalid_cursor");
    const end = binding.endAt ?? Math.min(start + WITNESS_MAX_WINDOW_MS, now);
    if (!validTime(end) || end <= start || end > now || end - start > WITNESS_MAX_WINDOW_MS) {
      throw new Reject("invalid_window");
    }
    const mailbox = binding.mailbox.trim().toLowerCase();
    const call = async <T>(path: string): Promise<T> => {
      try {
        return await get<T>(path);
      } catch {
        throw new Reject("provider_failed");
      }
    };
    const profile = async () => {
      const p = await call<{ emailAddress?: string; historyId?: string }>(
        "/profile?fields=emailAddress,historyId",
      );
      if (typeof p.emailAddress !== "string" || p.emailAddress.trim().toLowerCase() !== mailbox)
        throw new Reject("identity_mismatch");
      if (typeof p.historyId !== "string" || !/^\d+$/.test(p.historyId))
        throw new Reject("malformed_metadata");
      return p.historyId;
    };
    const before = await profile();
    const label = await call<{ id?: string; name?: string }>(
      `/labels/${encodeURIComponent(binding.labelId)}?fields=id,name`,
    );
    if (label.id !== binding.labelId || label.name !== binding.labelName)
      throw new Reject("label_mismatch");
    // Gmail after: is exclusive in seconds. Overread one second so messages
    // exactly at from are not lost; enforce the precise half-open window below.
    const q = encodeURIComponent(
      `after:${Math.floor(start / 1000) - 1} before:${Math.ceil(end / 1000)}`,
    );
    const ids = new Set<string>();
    const seenTokens = new Set<string>();
    let token: string | undefined;
    let scanned = 0;
    for (let page = 0; ; page += 1) {
      if (page >= WITNESS_MAX_PAGES) throw new Reject("scan_capped");
      const path =
        `/messages?labelIds=INBOX&labelIds=${encodeURIComponent(binding.labelId)}` +
        `&q=${q}&maxResults=${WITNESS_PAGE_SIZE}&includeSpamTrash=false&fields=messages/id,nextPageToken` +
        (token ? `&pageToken=${encodeURIComponent(token)}` : "");
      const list = await call<{ messages?: { id?: string }[]; nextPageToken?: string }>(path);
      if (list.messages !== undefined && !Array.isArray(list.messages))
        throw new Reject("malformed_metadata");
      const messages = list.messages ?? [];
      scanned += messages.length;
      if (messages.length > WITNESS_PAGE_SIZE || scanned > WITNESS_MAX_MESSAGES)
        throw new Reject("scan_capped");
      for (const m of messages) {
        if (!nonempty(m.id)) throw new Reject("malformed_metadata");
        ids.add(m.id);
      }
      if (list.nextPageToken === undefined) break;
      if (!nonempty(list.nextPageToken)) throw new Reject("malformed_metadata");
      if (seenTokens.has(list.nextPageToken)) throw new Reject("repeated_page_token");
      seenTokens.add(list.nextPageToken);
      token = list.nextPageToken;
    }
    const entries: WitnessReference[] = [];
    const opaque = (kind: "message" | "thread", raw: string) =>
      hmac(
        binding.hashKey,
        JSON.stringify([
          "trust-tai/ops-witness/v1",
          kind,
          binding.organizationId,
          binding.integrationId,
          mailbox,
          binding.labelId,
          binding.labelName,
          raw,
        ]),
      );
    for (const id of ids) {
      const m = await call<{
        id?: string;
        threadId?: string;
        internalDate?: string;
        labelIds?: string[];
      }>(
        `/messages/${encodeURIComponent(id)}?format=metadata&fields=id,threadId,internalDate,labelIds`,
      );
      const at = Number(m.internalDate);
      if (
        m.id !== id ||
        !nonempty(m.threadId) ||
        typeof m.internalDate !== "string" ||
        !/^\d+$/.test(m.internalDate) ||
        !validTime(at) ||
        !Array.isArray(m.labelIds) ||
        !m.labelIds.every(nonempty)
      ) {
        throw new Reject("malformed_metadata");
      }
      if (m.labelIds.some((l) => FORBIDDEN_LABELS.has(l))) throw new Reject("forbidden_label");
      if (!m.labelIds.includes("INBOX") || !m.labelIds.includes(binding.labelId))
        throw new Reject("out_of_scope_label");
      if (at < start || at >= end) continue;
      entries.push({
        id: await opaque("message", id),
        thread_ref: await opaque("thread", m.threadId),
        received_at: new Date(at).toISOString(),
      });
    }
    if ((await profile()) !== before) throw new Reject("watermark_moved");
    // Detect movement before calling the writer. The writer still MUST compare
    // atomically, since another commit can occur after this read.
    if ((await readCursor(binding)) !== from) throw new Reject("stale_cursor");
    const batch: WitnessPayload = {
      scope: binding.integrationId,
      from,
      to: new Date(end).toISOString(),
      entries,
    };
    let revision: number;
    try {
      revision = await binding.publishScoped(batch);
    } catch {
      throw new Reject("publish_failed");
    }
    if (!Number.isSafeInteger(revision) || revision <= 0)
      throw new Reject("invalid_commit_receipt");
    return { status: "published", count: entries.length, revision };
  } catch (error) {
    return {
      status: "rejected",
      reason: error instanceof Reject ? error.reason : "provider_failed",
    };
  }
}
