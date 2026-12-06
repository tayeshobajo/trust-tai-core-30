import { describe, expect, it, vi } from "vitest";
import {
  runOpsWitness,
  type WitnessBinding,
  type WitnessGet,
  type WitnessPayload,
} from "./comms-ops-witness.server";
import { runWitnessHook } from "./comms-ops-witness-hook.server";

const START = Date.parse("2026-12-01T00:00:00Z");
const H = 3600_000;
const iso = (at: number) => new Date(at).toISOString();
type Msg = { id: string; threadId: string; internalDate: string; labelIds: string[] };
const msg = (id: string, at: number, labels = ["INBOX", "Lreview"]): Msg => ({
  id,
  threadId: id,
  internalDate: String(at),
  labelIds: labels,
});
function provider(
  opts: {
    pages?: Msg[][];
    tokens?: (string | undefined)[];
    email?: string;
    history?: string[];
    labelName?: string;
    labelId?: string;
    fail?: RegExp;
  } = {},
) {
  const pages = opts.pages ?? [[msg("a", START + H)]];
  const all = new Map(pages.flat().map((m) => [m.id, m]));
  const history = [...(opts.history ?? ["100", "100"])];
  const paths: string[] = [];
  const fn = vi.fn(async (path: string): Promise<unknown> => {
    paths.push(path);
    if (opts.fail?.test(path)) throw new Error("synthetic private provider error");
    if (path.startsWith("/profile"))
      return { emailAddress: opts.email ?? "Ops@Example.test", historyId: history.shift() };
    if (path.startsWith("/labels/"))
      return { id: opts.labelId ?? "Lreview", name: opts.labelName ?? "Ops/Reviewed" };
    if (path.startsWith("/messages?")) {
      const tok = /pageToken=([^&]+)/.exec(path)?.[1];
      const idx = tok ? Number(tok.replace(/\D/g, "")) : 0;
      const next = opts.tokens
        ? opts.tokens[idx]
        : idx + 1 < pages.length
          ? `p${idx + 1}`
          : undefined;
      return { messages: (pages[idx] ?? []).map((m) => ({ id: m.id })), nextPageToken: next };
    }
    const id = /\/messages\/([^?]+)/.exec(path)?.[1];
    return id ? all.get(decodeURIComponent(id)) : undefined;
  });
  return { get: fn as WitnessGet, paths, fn };
}
function binding(over: Partial<WitnessBinding> = {}): WitnessBinding {
  return {
    enabled: true,
    organizationId: "org",
    integrationId: "int",
    mailbox: "ops@example.test",
    labelId: "Lreview",
    labelName: "Ops/Reviewed",
    startAt: START,
    hashKey: "synthetic-key",
    readVerifiedCursor: vi.fn(async () => iso(START)),
    publishScoped: vi.fn(async () => 7),
    ...over,
  };
}
const base = { organizationId: "org", integrationId: "int", accountEmail: "ops@example.test" };
const scan = (b: WitnessBinding, p = provider(), now = START + 2 * H) =>
  runWitnessHook({ ...base, binding: b, get: p.get, now });

// These fixture stores model the required atomic scope/from compare-and-commit contract.
function store(cursorAt = START) {
  let cursor = iso(cursorAt);
  let revision = 0;
  const batches: WitnessPayload[] = [];
  const readVerifiedCursor = vi.fn(async () => cursor);
  const publishScoped = vi.fn(async (batch: WitnessPayload) => {
    if (batch.scope !== "int" || batch.from !== cursor) throw new Error("stale fixture writer");
    batches.push(batch);
    cursor = batch.to;
    revision += 1;
    return revision;
  });
  return { readVerifiedCursor, publishScoped, batches, cursor: () => cursor };
}

describe("Ops scans continue from the committed cursor", () => {
  it("Two scheduled windows advance from the saved position instead of activation", async () => {
    const s = store();
    const b = binding(s);
    expect(await scan(b)).toEqual({ status: "published", count: 1, revision: 1 });
    expect(await scan(b, provider({ pages: [[msg("b", START + 3 * H)]] }), START + 4 * H)).toEqual({
      status: "published",
      count: 1,
      revision: 2,
    });
    expect(s.batches.map((x) => [x.from, x.to])).toEqual([
      [iso(START), iso(START + 2 * H)],
      [iso(START + 2 * H), iso(START + 4 * H)],
    ]);
    expect(s.cursor()).toBe(iso(START + 4 * H));
  });
  it("A restarted worker reads the store cursor rather than in-memory activation", async () => {
    const s = store(START + 8 * H);
    await scan(
      binding(s),
      provider({ pages: [[msg("old", START + H), msg("new", START + 9 * H)]] }),
      START + 10 * H,
    );
    expect(s.batches[0]?.from).toBe(iso(START + 8 * H));
    expect(s.batches[0]?.entries).toHaveLength(1);
  });
  it.each([undefined, null, "", "invalid", "2026-12-01", iso(START - 1), iso(START + 3 * H)])(
    "An invalid committed cursor %s blocks all provider and writer calls",
    async (cursor) => {
      const b = binding({ readVerifiedCursor: async () => cursor as string });
      const p = provider();
      expect(await scan(b, p)).toMatchObject({ status: "rejected", reason: "invalid_cursor" });
      expect(p.fn).not.toHaveBeenCalled();
      expect(b.publishScoped).not.toHaveBeenCalled();
    },
  );
  it("A cursor read failure never falls back to activation", async () => {
    const b = binding({
      readVerifiedCursor: async () => {
        throw new Error("private fixture");
      },
    });
    const p = provider();
    expect(await scan(b, p)).toEqual({ status: "rejected", reason: "cursor_failed" });
    expect(p.fn).not.toHaveBeenCalled();
    expect(b.publishScoped).not.toHaveBeenCalled();
  });
  it.each([START, START - H, START + 25 * H, Number.NaN])(
    "An invalid explicit end %s is rejected without clamping",
    async (endAt) => {
      const b = binding({ endAt });
      const p = provider();
      expect(await scan(b, p, START + 48 * H)).toMatchObject({
        status: "rejected",
        reason: "invalid_window",
      });
      expect(p.fn).not.toHaveBeenCalled();
      expect(b.publishScoped).not.toHaveBeenCalled();
    },
  );
  it("An end later than now is rejected", async () => {
    expect(await scan(binding({ endAt: START + 3 * H }))).toMatchObject({
      reason: "invalid_window",
    });
  });
  it("A default window is bounded to 24 hours from the current cursor", async () => {
    const s = store(START + 8 * H);
    await scan(binding(s), provider({ pages: [] }), START + 48 * H);
    expect(s.batches[0]?.to).toBe(iso(START + 32 * H));
  });
  it("A caught-up cursor cannot publish a zero-length window", async () => {
    const b = binding({ readVerifiedCursor: async () => iso(START + 2 * H) });
    const p = provider();
    expect(await scan(b, p)).toMatchObject({ reason: "invalid_window" });
    expect(p.fn).not.toHaveBeenCalled();
  });
  it("A cursor changed during the scan blocks the stale writer", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(iso(START))
      .mockResolvedValueOnce(iso(START + H));
    const b = binding({ readVerifiedCursor: read });
    expect(await scan(b)).toEqual({ status: "rejected", reason: "stale_cursor" });
    expect(b.publishScoped).not.toHaveBeenCalled();
  });
  it("A concurrent commit at the writer is rejected without reporting publication", async () => {
    const b = binding({
      publishScoped: async () => {
        throw new Error("stale fixture CAS");
      },
    });
    expect(await scan(b)).toEqual({ status: "rejected", reason: "publish_failed" });
  });
});

describe("Ops publication requires a committed revision", () => {
  it.each([
    undefined,
    null,
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "7",
    true,
  ])("A missing or invalid receipt %s is never reported published", async (receipt) => {
    const b = binding({ publishScoped: async () => receipt as number });
    expect(await scan(b)).toEqual({ status: "rejected", reason: "invalid_commit_receipt" });
  });
  it("A positive safe committed revision is included in the sanitized report", async () => {
    expect(await scan(binding({ publishScoped: async () => Number.MAX_SAFE_INTEGER }))).toEqual({
      status: "published",
      count: 1,
      revision: Number.MAX_SAFE_INTEGER,
    });
  });
  it("An empty covered window still requires and returns a real committed revision", async () => {
    expect(await scan(binding(), provider({ pages: [] }))).toEqual({
      status: "published",
      count: 0,
      revision: 7,
    });
  });
});

describe("Ops witness authorization is explicit and fail closed", () => {
  it("An absent binding leaves the existing response absent and makes zero calls", async () => {
    const p = provider();
    expect(await runWitnessHook({ ...base, binding: undefined, get: p.get })).toBeUndefined();
    expect(p.fn).not.toHaveBeenCalled();
  });
  it.each([false, undefined, "true", 1])(
    "An enable value %s makes zero provider, cursor, or publisher calls",
    async (enabled) => {
      const b = binding({ enabled: enabled as boolean });
      const p = provider();
      expect(await scan(b, p)).toBeUndefined();
      expect(p.fn).not.toHaveBeenCalled();
      expect(b.readVerifiedCursor).not.toHaveBeenCalled();
      expect(b.publishScoped).not.toHaveBeenCalled();
      expect(await runOpsWitness({ binding: b, get: p.get, now: START + 2 * H })).toEqual({
        status: "skipped",
        reason: "disabled",
      });
      expect(b.readVerifiedCursor).not.toHaveBeenCalled();
    },
  );
  it.each([
    { organizationId: "other" },
    { integrationId: "other" },
    { accountEmail: "else@example.test" },
    { accountEmail: null },
  ])("A pinned authorization mismatch %o makes zero calls", async (over) => {
    const b = binding();
    const p = provider();
    expect(await runWitnessHook({ ...base, ...over, binding: b, get: p.get })).toEqual({
      status: "not_bound",
    });
    expect(p.fn).not.toHaveBeenCalled();
    expect(b.readVerifiedCursor).not.toHaveBeenCalled();
    expect(b.publishScoped).not.toHaveBeenCalled();
  });
  it.each([
    { email: "other@example.test", reason: "identity_mismatch" },
    { labelName: "Ops/reviewed", reason: "label_mismatch" },
    { labelId: "other", reason: "label_mismatch" },
  ])("A provider identity or exact label mismatch is rejected: %o", async ({ reason, ...opts }) => {
    const b = binding();
    expect(await scan(b, provider(opts))).toMatchObject({ reason });
    expect(b.publishScoped).not.toHaveBeenCalled();
  });
});

describe("Ops scans publish opaque metadata only and reject incomplete coverage", () => {
  it("A batch has exact scoped fields and stable domain-separated message and thread IDs", async () => {
    const batches: WitnessPayload[] = [];
    const b = binding({
      publishScoped: async (x) => {
        batches.push(x);
        return 1;
      },
    });
    await scan(b);
    await scan(b);
    const x = batches[0];
    const e = x?.entries[0];
    expect(Object.keys(x ?? {}).sort()).toEqual(["entries", "from", "scope", "to"]);
    expect(Object.keys(e ?? {}).sort()).toEqual(["id", "received_at", "thread_ref"]);
    expect(e?.id).toMatch(/^[0-9a-f]{64}$/);
    expect(e?.thread_ref).toMatch(/^[0-9a-f]{64}$/);
    expect(e?.id).not.toBe(e?.thread_ref);
    expect(batches[1]?.entries[0]).toEqual(e);
    expect(e?.received_at).toBe(iso(START + H));
    expect(JSON.stringify(x)).not.toContain('"a"');
    expect(JSON.stringify(x)).not.toContain("example.test");
  });
  it("The same raw reference in a different integration has a different opaque ID", async () => {
    const batches: WitnessPayload[] = [];
    const make = (integrationId: string) =>
      binding({
        integrationId,
        publishScoped: async (x) => {
          batches.push(x);
          return 1;
        },
      });
    await runOpsWitness({ binding: make("int"), get: provider().get, now: START + 2 * H });
    await runOpsWitness({ binding: make("other"), get: provider().get, now: START + 2 * H });
    expect(batches[0]?.entries[0]?.id).not.toBe(batches[1]?.entries[0]?.id);
  });
  it("The scan uses INBOX plus exact label, metadata-only reads and two stable profiles", async () => {
    const p = provider();
    await scan(binding(), p);
    expect(p.paths.find((x) => x.startsWith("/messages?"))).toContain(
      "labelIds=INBOX&labelIds=Lreview",
    );
    expect(p.paths.find((x) => x.startsWith("/messages?"))).toContain("includeSpamTrash=false");
    expect(p.paths.find((x) => x.startsWith("/messages/"))).toContain(
      "format=metadata&fields=id,threadId,internalDate,labelIds",
    );
    expect(p.paths.filter((x) => x.startsWith("/profile"))).toHaveLength(2);
  });
  it("Half-open coverage includes the start boundary and excludes the next window boundary", async () => {
    const batches: WitnessPayload[] = [];
    const p = provider({
      pages: [[msg("start", START), msg("end", START + 2 * H), msg("old", START - 1)]],
    });
    await scan(
      binding({
        publishScoped: async (x) => {
          batches.push(x);
          return 1;
        },
      }),
      p,
    );
    expect(batches[0]?.entries.map((x) => x.received_at)).toEqual([iso(START)]);
    expect(decodeURIComponent(p.paths.find((x) => x.startsWith("/messages?")) ?? "")).toContain(
      `after:${START / 1000 - 1}`,
    );
  });
  it("A label added late remains eligible for a received time inside the current window", async () => {
    expect(
      await scan(binding(), provider({ pages: [[msg("late", START + 60_000)]] })),
    ).toMatchObject({ status: "published", count: 1 });
  });
  it.each(["SPAM", "TRASH", "SENT", "DRAFT"])(
    "A forbidden %s label prevents any publication",
    async (label) => {
      const b = binding();
      expect(
        await scan(b, provider({ pages: [[msg("a", START + H, ["INBOX", "Lreview", label])]] })),
      ).toMatchObject({ reason: "forbidden_label" });
      expect(b.publishScoped).not.toHaveBeenCalled();
    },
  );
  it("A message outside the exact reviewed label scope prevents publication", async () => {
    expect(
      await scan(binding(), provider({ pages: [[msg("a", START + H, ["INBOX"])]] })),
    ).toMatchObject({ reason: "out_of_scope_label" });
  });
  it("A repeated page token prevents publication", async () => {
    expect(
      await scan(
        binding(),
        provider({ pages: [[msg("a", START + H)], [msg("b", START + H)]], tokens: ["p1", "p1"] }),
      ),
    ).toMatchObject({ reason: "repeated_page_token" });
  });
  it("An eleventh page prevents publication", async () => {
    expect(
      await scan(
        binding(),
        provider({ pages: Array.from({ length: 11 }, (_, i) => [msg(`m${i}`, START + H)]) }),
      ),
    ).toMatchObject({ reason: "scan_capped" });
  });
  it("A scan over 250 message references prevents publication", async () => {
    expect(
      await scan(
        binding(),
        provider({
          pages: Array.from({ length: 10 }, (_, i) =>
            Array.from({ length: 26 }, (_, j) => msg(`m${i}-${j}`, START + H)),
          ),
        }),
      ),
    ).toMatchObject({ reason: "scan_capped" });
  });
  it("A moving history watermark prevents publication", async () => {
    const b = binding();
    expect(await scan(b, provider({ history: ["100", "101"] }))).toMatchObject({
      reason: "watermark_moved",
    });
    expect(b.publishScoped).not.toHaveBeenCalled();
  });
  it("An empty metadata date cannot be interpreted as epoch zero", async () => {
    const m = { ...msg("a", START + H), internalDate: "" };
    expect(await scan(binding(), provider({ pages: [[m]] }))).toMatchObject({
      reason: "malformed_metadata",
    });
  });
  it("A provider error is reduced to a fixed category without raw error disclosure", async () => {
    expect(await scan(binding(), provider({ fail: /\/messages\// }))).toEqual({
      status: "rejected",
      reason: "provider_failed",
    });
  });
});
