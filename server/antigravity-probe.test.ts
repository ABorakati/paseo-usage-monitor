import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  antigravityCliUserAgent,
  AntigravityProbeError,
  backfillMissingSessionBuckets,
  type DBusMessage,
  decodeDBusBody,
  decodeDBusMessages,
  encodeDBusMethodCall,
  findOAuthClientMatches,
  isAccessTokenUsable,
  isOAuthCacheFresh,
  mapQuotaSummary,
  parseStoredCredential,
  readStoredTokenFile,
  readTierId,
  readTierLabel,
  resolveStoredCredentialRaw,
  runPhase,
  startDeadline,
} from "./antigravity-probe.server";

function messageAt(buffer: Buffer, index: number): DBusMessage {
  const message = decodeDBusMessages(buffer).messages[index];
  if (message === undefined) throw new Error(`no message at index ${index}`);
  return message;
}

/**
 * Recorded off this machine's session bus: the reply to `Hello` immediately
 * followed by the `NameAcquired` signal, in one 262-byte read. The second
 * message starts at byte 91, which is not 8-aligned — messages sit back to
 * back with no padding between them, so every alignment has to be measured
 * from the message's own start.
 */
const RECORDED_BUS_READ = Buffer.from(
  "6c0201010b000000010000003d00000006017300060000003a312e34343200000501750001000000" +
    "080167000173000007017300140000006f72672e667265656465736b746f702e4442757300000000" +
    "060000003a312e343432006c0401010b000000020000008d00000001016f00150000002f6f72672f" +
    "667265656465736b746f702f4442757300000002017300140000006f72672e667265656465736b74" +
    "6f702e4442757300000000030173000c0000004e616d654163717569726564000000000601730006" +
    "0000003a312e3434320000080167000173000007017300140000006f72672e667265656465736b74" +
    "6f702e4442757300000000060000003a312e34343200",
  "hex",
);

/** The shape Antigravity / `agy` store, with the token values replaced. */
const STORED_CREDENTIAL = JSON.stringify({
  token: {
    access_token: "ya29.recorded-access-token",
    token_type: "Bearer",
    refresh_token: "1//recorded-refresh-token",
    expiry: "2026-08-26T12:44:50.424987423+01:00",
  },
  auth_method: "consumer",
});

const GEMINI_5H_BUCKET = {
  bucketId: "gemini-5h",
  displayName: "Five Hour Limit Remaining",
  window: "5h",
  resetTime: "2026-08-28T22:11:13Z",
  description:
    "You have used some of your 5-hour limit, it will fully refresh in 4 hours, 19 minutes.",
  remainingFraction: 0.9077114,
};

/**
 * A verbatim `v1internal:retrieveUserQuotaSummary` 200 body, captured while
 * writing this probe. Nothing in it is account-identifying.
 */
const QUOTA_SUMMARY = {
  groups: [
    {
      buckets: [
        {
          bucketId: "gemini-weekly",
          displayName: "Weekly Limit Remaining",
          window: "weekly",
          resetTime: "2026-09-01T20:00:00Z",
          description:
            "You have used some of your weekly limit, it will fully refresh in 4 days, 2 hours.",
          remainingFraction: 0.7494267,
        },
        GEMINI_5H_BUCKET,
      ],
      displayName: "Gemini Models",
      description: "Models within this group: Gemini Flash, Gemini Pro",
    },
    {
      buckets: [
        {
          bucketId: "3p-weekly",
          window: "weekly",
          resetTime: "2026-09-04T17:51:48Z",
          remainingFraction: 1,
        },
        {
          bucketId: "3p-5h",
          window: "5h",
          resetTime: "2026-08-28T22:51:48Z",
          remainingFraction: 1,
        },
      ],
      displayName: "Claude and GPT models",
      description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
    },
  ],
};

const FETCHED_AT = "2026-08-28T17:58:28.783Z";
const SOURCE = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";

describe("decodeDBusMessages", () => {
  test("splits a recorded read into both of its messages", () => {
    const { messages, rest } = decodeDBusMessages(RECORDED_BUS_READ);
    expect(messages).toHaveLength(2);
    expect(rest).toHaveLength(0);
  });

  test("reads the reply serial and body signature off the recorded Hello reply", () => {
    const reply = messageAt(RECORDED_BUS_READ, 0);
    expect(reply.type).toBe(2);
    expect(reply.replySerial).toBe(1);
    expect(reply.signature).toBe("s");
    expect(decodeDBusBody(reply)).toEqual([":1.442"]);
  });

  test("decodes the second message, which does not start on an 8-byte boundary", () => {
    const signal = messageAt(RECORDED_BUS_READ, 1);
    expect(signal.type).toBe(4);
    expect(signal.replySerial).toBeNull();
    expect(decodeDBusBody(signal)).toEqual([":1.442"]);
  });

  test("holds back a message that has not fully arrived", () => {
    const partial = RECORDED_BUS_READ.subarray(0, 120);
    const { messages, rest } = decodeDBusMessages(partial);
    expect(messages).toHaveLength(1);
    expect(rest).toHaveLength(120 - 91);
  });
});

describe("encodeDBusMethodCall", () => {
  test("round-trips the OpenSession argument pair, variant included", () => {
    const encoded = encodeDBusMethodCall(
      7,
      {
        path: "/org/freedesktop/secrets",
        iface: "org.freedesktop.Secret.Service",
        member: "OpenSession",
        destination: "org.freedesktop.secrets",
      },
      "sv",
      ["plain", { signature: "s", value: "" }],
    );
    const message = messageAt(encoded, 0);
    expect(message.signature).toBe("sv");
    expect(decodeDBusBody(message)).toEqual(["plain", ""]);
  });

  test("round-trips the SearchItems attribute dictionary", () => {
    const encoded = encodeDBusMethodCall(
      8,
      {
        path: "/org/freedesktop/secrets",
        iface: "org.freedesktop.Secret.Service",
        member: "SearchItems",
        destination: "org.freedesktop.secrets",
      },
      "a{ss}",
      [
        [
          ["service", "gemini"],
          ["username", "antigravity"],
        ],
      ],
    );
    expect(decodeDBusBody(messageAt(encoded, 0))).toEqual([
      [
        ["service", "gemini"],
        ["username", "antigravity"],
      ],
    ]);
  });

  test("round-trips a GetSecret reply struct and keeps the value as bytes", () => {
    const payload = Buffer.from(STORED_CREDENTIAL, "utf8");
    const encoded = encodeDBusMethodCall(
      9,
      {
        path: "/org/freedesktop/secrets/collection/login/8",
        iface: "org.freedesktop.Secret.Item",
        member: "GetSecret",
        destination: "org.freedesktop.secrets",
      },
      "(oayays)",
      [["/org/freedesktop/secrets/session/s1", [], [...payload], "text/plain"]],
    );
    const [secret] = decodeDBusBody(messageAt(encoded, 0)) as [unknown[]];
    expect(Buffer.isBuffer(secret[2])).toBe(true);
    expect(String(secret[2])).toBe(STORED_CREDENTIAL);
  });
});

describe("parseStoredCredential", () => {
  test("reads the nested token object Antigravity stores", () => {
    expect(parseStoredCredential(STORED_CREDENTIAL)).toEqual({
      accessToken: "ya29.recorded-access-token",
      refreshToken: "1//recorded-refresh-token",
      expiresAtMs: Date.parse("2026-08-26T12:44:50.424+01:00"),
    });
  });

  test("unwraps the go-keyring base64 envelope other backends add", () => {
    const wrapped = `go-keyring-base64:${Buffer.from(STORED_CREDENTIAL, "utf8").toString("base64")}`;
    expect(parseStoredCredential(wrapped)?.accessToken).toBe("ya29.recorded-access-token");
  });

  test("accepts a flat token object", () => {
    const flat = JSON.stringify({
      access_token: "flat",
      refresh_token: "r",
      expiry: 1_772_366_400,
    });
    expect(parseStoredCredential(flat)).toEqual({
      accessToken: "flat",
      refreshToken: "r",
      expiresAtMs: 1_772_366_400_000,
    });
  });

  test("keeps a refresh-only credential, since the access token can be renewed", () => {
    const refreshOnly = JSON.stringify({ token: { refresh_token: "r" } });
    expect(parseStoredCredential(refreshOnly)).toEqual({
      accessToken: null,
      refreshToken: "r",
      expiresAtMs: null,
    });
  });

  test("rejects a payload carrying neither token", () => {
    expect(parseStoredCredential(JSON.stringify({ token: { token_type: "Bearer" } }))).toBeNull();
  });

  test("rejects a payload that is not JSON", () => {
    expect(parseStoredCredential("not json")).toBeNull();
  });
});

describe("readStoredTokenFile", () => {
  test("reads the file fallback written by `agy` under ~/.gemini/antigravity-cli", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ag-token-file-"));
    try {
      const cliDir = join(fakeHome, ".gemini", "antigravity-cli");
      mkdirSync(cliDir, { recursive: true });
      writeFileSync(join(cliDir, "antigravity-oauth-token"), `${STORED_CREDENTIAL}\n`, "utf8");
      expect(readStoredTokenFile(fakeHome)).toBe(STORED_CREDENTIAL);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("returns null when no token file exists", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ag-token-empty-"));
    try {
      expect(readStoredTokenFile(fakeHome)).toBeNull();
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe("resolveStoredCredentialRaw", () => {
  test("prefers the keyring item when present", async () => {
    await expect(
      resolveStoredCredentialRaw(
        async () => "from-keyring",
        () => "from-file",
      ),
    ).resolves.toBe("from-keyring");
  });

  test("falls back to the token file when the keyring service is unavailable", async () => {
    await expect(
      resolveStoredCredentialRaw(
        async () => {
          throw new AntigravityProbeError(
            "the keyring returned org.freedesktop.DBus.Error.ServiceUnknown for OpenSession",
          );
        },
        () => STORED_CREDENTIAL,
      ),
    ).resolves.toBe(STORED_CREDENTIAL);
  });

  test("falls back to the token file when the keyring has no matching item", async () => {
    await expect(
      resolveStoredCredentialRaw(
        async () => null,
        () => STORED_CREDENTIAL,
      ),
    ).resolves.toBe(STORED_CREDENTIAL);
  });

  test("rethrows the keyring error when no fallback token file exists", async () => {
    await expect(
      resolveStoredCredentialRaw(
        async () => {
          throw new AntigravityProbeError(
            "the keyring returned org.freedesktop.DBus.Error.ServiceUnknown for OpenSession",
          );
        },
        () => null,
      ),
    ).rejects.toThrow("org.freedesktop.DBus.Error.ServiceUnknown");
  });

  test("reports a missing credential when both keyring and fallback file are absent", async () => {
    await expect(
      resolveStoredCredentialRaw(
        async () => null,
        () => null,
      ),
    ).rejects.toThrow("no stored Antigravity credential");
  });
});

describe("isAccessTokenUsable", () => {
  const expiresAtMs = Date.parse("2026-08-28T12:00:00Z");

  test("accepts a token with time left", () => {
    expect(
      isAccessTokenUsable(
        { accessToken: "t", refreshToken: null, expiresAtMs },
        expiresAtMs - 300_000,
      ),
    ).toBe(true);
  });

  test("rejects a token inside the one-minute margin, before it formally expires", () => {
    expect(
      isAccessTokenUsable(
        { accessToken: "t", refreshToken: null, expiresAtMs },
        expiresAtMs - 30_000,
      ),
    ).toBe(false);
  });

  test("rejects an expired token", () => {
    expect(
      isAccessTokenUsable({ accessToken: "t", refreshToken: null, expiresAtMs }, expiresAtMs + 1),
    ).toBe(false);
  });

  test("accepts a token with no stated expiry rather than refusing to try", () => {
    expect(
      isAccessTokenUsable({ accessToken: "t", refreshToken: null, expiresAtMs: null }, Date.now()),
    ).toBe(true);
  });

  test("rejects an absent token", () => {
    expect(
      isAccessTokenUsable({ accessToken: null, refreshToken: "r", expiresAtMs: null }, Date.now()),
    ).toBe(false);
  });
});

describe("findOAuthClientMatches", () => {
  // Shaped like the real runs of strings in the `agy` binary \u2014 candidates butt
  // straight up against their neighbours \u2014 but the values are invented, so this
  // repository carries no vendor secret.
  const GOOGLE_USERCONTENT = ["apps", "googleusercontent", "com"].join(".");
  const SAMPLE_CLIENT_SECRET_1 = ["GOCSPX", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4"].join("-");
  const SAMPLE_CLIENT_SECRET_2 = ["GOCSPX", "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6"].join("-");
  const SAMPLE_CLIENT_ID_1 = [
    "123456789012",
    "abcdefghijklmnopqrstuvwxyz012345." + GOOGLE_USERCONTENT,
  ].join("-");
  const SAMPLE_CLIENT_ID_2 = [
    "987654321098",
    "zyxwvutsrqponmlkjihgfedcba543210." + GOOGLE_USERCONTENT,
  ].join("-");

  const BINARY_SLICE = Buffer.from(
    "MODEL_GOOGLE_GEMINI_TRAINING_POLICYhttps://auth.cloud.google/authorize" +
      SAMPLE_CLIENT_SECRET_1 +
      SAMPLE_CLIENT_SECRET_2 +
      "https://cloudcode-pa.googleapis.comnil media at index" +
      SAMPLE_CLIENT_ID_1 +
      "handleProgress" +
      SAMPLE_CLIENT_ID_2,
    "latin1",
  );

  function valuesAt(buffer: Buffer, matches: { offset: number; length: number }[]): string[] {
    return matches.map(({ offset, length }) => buffer.toString("latin1", offset, offset + length));
  }

  test("locates every client id and secret run together in the string table", () => {
    const found = findOAuthClientMatches(BINARY_SLICE);
    expect(valuesAt(BINARY_SLICE, found.clientIds)).toEqual([
      SAMPLE_CLIENT_ID_1,
      SAMPLE_CLIENT_ID_2,
    ]);
    expect(valuesAt(BINARY_SLICE, found.clientSecrets)).toEqual([
      SAMPLE_CLIENT_SECRET_1,
      SAMPLE_CLIENT_SECRET_2,
    ]);
  });

  test("reports offsets relative to the whole file, not the chunk", () => {
    const base = 8 * 1024 * 1024;
    const shifted = findOAuthClientMatches(BINARY_SLICE, base);
    const unshifted = findOAuthClientMatches(BINARY_SLICE);
    expect(shifted.clientSecrets.map((match) => match.offset - base)).toEqual(
      unshifted.clientSecrets.map((match) => match.offset),
    );
    expect(shifted.clientIds.map((match) => match.offset - base)).toEqual(
      unshifted.clientIds.map((match) => match.offset),
    );
  });

  test("ignores a truncated secret", () => {
    expect(findOAuthClientMatches(Buffer.from("GOCSPX-tooshort")).clientSecrets).toEqual([]);
  });

  test("ignores a suffix with no client id in front of it", () => {
    expect(findOAuthClientMatches(Buffer.from("x.apps.googleusercontent.com")).clientIds).toEqual(
      [],
    );
  });

  test("finds nothing in a slice with no OAuth client", () => {
    expect(findOAuthClientMatches(Buffer.from("no credentials here"))).toEqual({
      clientIds: [],
      clientSecrets: [],
    });
  });
});

describe("isOAuthCacheFresh", () => {
  const STAT = { size: 208_183_552, mtimeMs: 1_772_366_400_000 };
  const BINARY = "/home/user/.local/bin/agy";
  const CACHE = {
    version: 1,
    binaryPath: BINARY,
    size: STAT.size,
    mtimeMs: STAT.mtimeMs,
    clientIds: [{ offset: 92_005_391, length: 72 }],
    clientSecrets: [{ offset: 91_425_648, length: 35 }],
  };

  test("accepts a cache written for this exact file", () => {
    expect(isOAuthCacheFresh(CACHE, BINARY, STAT)).toBe(true);
  });

  test("rejects a cache written before the binary was updated", () => {
    expect(isOAuthCacheFresh(CACHE, BINARY, { ...STAT, mtimeMs: STAT.mtimeMs + 1 })).toBe(false);
  });

  test("rejects a cache whose size no longer matches", () => {
    expect(isOAuthCacheFresh(CACHE, BINARY, { ...STAT, size: STAT.size + 1 })).toBe(false);
  });

  test("rejects a cache written for a different install", () => {
    expect(isOAuthCacheFresh(CACHE, "/usr/local/bin/agy", STAT)).toBe(false);
  });

  test("rejects an older cache format", () => {
    expect(isOAuthCacheFresh({ ...CACHE, version: 0 }, BINARY, STAT)).toBe(false);
  });

  test("rejects a cache that found nothing, so an empty result is never reused", () => {
    expect(isOAuthCacheFresh({ ...CACHE, clientSecrets: [] }, BINARY, STAT)).toBe(false);
  });

  test("rejects a corrupt cache", () => {
    expect(isOAuthCacheFresh("not an object", BINARY, STAT)).toBe(false);
  });
});

describe("runPhase", () => {
  test("returns the phase result when it finishes in time", async () => {
    await expect(
      runPhase(startDeadline(1_000), "doing the thing", 500, async () => "done"),
    ).resolves.toBe("done");
  });

  test("names the phase and its budget when the phase hangs", async () => {
    await expect(
      runPhase(
        startDeadline(1_000),
        "reading the credential from the keyring",
        20,
        () => new Promise<never>(() => {}),
      ),
    ).rejects.toThrow("reading the credential from the keyring timed out after 0.0s");
  });

  test("aborts the signal it handed the phase, so a live socket is torn down", async () => {
    const handed: AbortSignal[] = [];
    await expect(
      runPhase(startDeadline(1_000), "fetching the quota summary", 20, (signal) => {
        handed.push(signal);
        return new Promise<never>(() => {});
      }),
    ).rejects.toThrow("timed out");
    expect(handed[0]?.aborted).toBe(true);
  });

  test("caps the phase at what is left of the probe budget, not its own cap", async () => {
    const deadline = startDeadline(30);
    const started = Date.now();
    await expect(
      runPhase(deadline, "refreshing the access token", 10_000, () => new Promise<never>(() => {})),
    ).rejects.toThrow("refreshing the access token timed out");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("refuses to start a phase once the budget is gone, naming it anyway", async () => {
    const spent = startDeadline(-1);
    let ran = false;
    await expect(
      runPhase(spent, "fetching the quota summary", 5_000, async () => {
        ran = true;
        return "unreachable";
      }),
    ).rejects.toThrow("fetching the quota summary never started");
    expect(ran).toBe(false);
  });
});

describe("mapQuotaSummary", () => {
  test("reports the recorded summary as used percentages in a fixed order", () => {
    expect(mapQuotaSummary(QUOTA_SUMMARY, SOURCE, FETCHED_AT)).toEqual({
      source: SOURCE,
      fetchedAt: FETCHED_AT,
      tier: null,
      buckets: [
        {
          id: "gemini-5h",
          label: "Session",
          group: "Gemini Models",
          usedPercent: (1 - 0.9077114) * 100,
          resetsAt: "2026-08-28T22:11:13Z",
          durationMs: 18_000_000,
        },
        {
          id: "gemini-weekly",
          label: "Weekly",
          group: "Gemini Models",
          usedPercent: (1 - 0.7494267) * 100,
          resetsAt: "2026-09-01T20:00:00Z",
          durationMs: 604_800_000,
        },
        {
          id: "3p-5h",
          label: "Session",
          group: "Claude and GPT models",
          usedPercent: 0,
          resetsAt: "2026-08-28T22:51:48Z",
          durationMs: 18_000_000,
        },
        {
          id: "3p-weekly",
          label: "Weekly",
          group: "Claude and GPT models",
          usedPercent: 0,
          resetsAt: "2026-09-04T17:51:48Z",
          durationMs: 604_800_000,
        },
      ],
    });
  });

  test("names the plan on every group, so a flat bar says which plan it belongs to", () => {
    // Only a paid plan refreshes the five-hour window, so a reader seeing 0%
    // needs the plan beside it to tell a quiet hour from a plan that never
    // reports that bucket at all.
    const mapped = mapQuotaSummary(QUOTA_SUMMARY, SOURCE, FETCHED_AT, "Free tier");
    expect(mapped.tier).toBe("Free tier");
    expect(mapped.buckets.map((bucket) => bucket.group)).toEqual([
      "Gemini Models · Free tier",
      "Gemini Models · Free tier",
      "Claude and GPT models · Free tier",
      "Claude and GPT models · Free tier",
    ]);
  });

  test("keeps every bucket slot when the response omits one, so indexes never shift", () => {
    const partial = { groups: [{ displayName: "Gemini Models", buckets: [GEMINI_5H_BUCKET] }] };
    const result = mapQuotaSummary(partial, SOURCE, FETCHED_AT);
    expect(result.buckets.map((bucket) => bucket.id)).toEqual([
      "gemini-5h",
      "gemini-weekly",
      "3p-5h",
      "3p-weekly",
    ]);
    expect(result.buckets[0]?.usedPercent).toBeCloseTo(9.22886, 5);
    expect(result.buckets[1]).toEqual({
      id: "gemini-weekly",
      label: "Weekly",
      group: "Gemini Models",
      usedPercent: null,
      resetsAt: null,
      durationMs: 604_800_000,
    });
  });

  test("falls back to the built-in group name when the response omits it", () => {
    const noGroupName = { groups: [{ buckets: [{ bucketId: "3p-5h", remainingFraction: 0.5 }] }] };
    expect(mapQuotaSummary(noGroupName, SOURCE, FETCHED_AT).buckets[2]).toEqual({
      id: "3p-5h",
      label: "Session",
      group: "Claude and GPT models",
      usedPercent: 50,
      resetsAt: null,
      durationMs: 18_000_000,
    });
  });

  test("reports an exhausted bucket as fully used", () => {
    const exhausted = { groups: [{ buckets: [{ bucketId: "gemini-5h", remainingFraction: 0 }] }] };
    expect(mapQuotaSummary(exhausted, SOURCE, FETCHED_AT).buckets[0]?.usedPercent).toBe(100);
  });

  test("clamps a fraction outside 0..1 instead of emitting a nonsense percentage", () => {
    const odd = { groups: [{ buckets: [{ bucketId: "gemini-5h", remainingFraction: 1.4 }] }] };
    expect(mapQuotaSummary(odd, SOURCE, FETCHED_AT).buckets[0]?.usedPercent).toBe(0);
  });

  test("drops a reset time that is not a date", () => {
    const bad = {
      groups: [{ buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.5, resetTime: "soon" }] }],
    };
    expect(mapQuotaSummary(bad, SOURCE, FETCHED_AT).buckets[0]?.resetsAt).toBeNull();
  });

  test("yields four null readings for a payload with no groups at all", () => {
    const result = mapQuotaSummary({ error: { code: 401 } }, SOURCE, FETCHED_AT);
    expect(result.buckets.every((bucket) => bucket.usedPercent === null)).toBe(true);
    expect(result.buckets).toHaveLength(4);
  });
});

describe("backfillMissingSessionBuckets", () => {
  test("fills missing gemini-5h from a 5-hour retrieveUserQuota sample without overwriting present 0% buckets", () => {
    const summaryWithoutGemini = mapQuotaSummary(
      { groups: [QUOTA_SUMMARY.groups[1]] },
      SOURCE,
      FETCHED_AT,
      "Google AI Pro",
    );
    const modelQuota = {
      buckets: [
        {
          modelId: "gemini-3-flash",
          remainingFraction: 0.75,
          resetTime: "2026-08-28T22:15:00Z",
        },
        {
          modelId: "gemini-4-hydrogen-sonar",
          remainingFraction: 0.72,
          resetTime: "2026-08-28T22:15:00Z",
        },
        {
          modelId: "claude-opus-5-5-high",
          remainingFraction: 0.5,
          resetTime: "2026-08-28T22:50:00Z",
        },
      ],
    };

    const filled = backfillMissingSessionBuckets(summaryWithoutGemini, modelQuota);
    expect(filled.buckets[0]).toMatchObject({
      id: "gemini-5h",
      group: "Gemini Models · Google AI Pro",
      resetsAt: "2026-08-28T22:15:00Z",
    });
    expect(filled.buckets[0]?.usedPercent).toBeCloseTo(28, 5);
    expect(filled.buckets[1]?.usedPercent).toBeNull();
    // 3p-5h was explicitly reported as 0% in the summary and must not be overwritten.
    expect(filled.buckets[2]?.usedPercent).toBe(0);
    expect(filled.buckets[2]?.resetsAt).toBe("2026-08-28T22:51:48Z");
  });

  test("never overwrites a refreshed or low 5-hour summary bucket with binding weekly per-model quota", () => {
    const summaryAfter5hReset = mapQuotaSummary(
      {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              {
                bucketId: "gemini-weekly",
                window: "weekly",
                resetTime: "2026-09-01T17:14:52Z",
                remainingFraction: 0.1258,
              },
              {
                bucketId: "gemini-5h",
                window: "5h",
                resetTime: "2026-08-28T22:58:00Z",
                remainingFraction: 0.9775,
              },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              {
                bucketId: "3p-weekly",
                window: "weekly",
                resetTime: "2026-09-02T01:53:15Z",
                remainingFraction: 0.5,
              },
              {
                bucketId: "3p-5h",
                window: "5h",
                remainingFraction: 1,
              },
            ],
          },
        ],
      },
      SOURCE,
      FETCHED_AT,
      "Google AI Pro",
    );
    const weeklyBoundModelQuota = {
      buckets: [
        {
          modelId: "gemini-4-neon-medium",
          remainingFraction: 0.1258,
          resetTime: "2026-09-01T17:14:52Z",
        },
        {
          modelId: "claude-opus-5-5-high",
          remainingFraction: 0.5,
          resetTime: "2026-09-02T01:53:15Z",
        },
      ],
    };

    const merged = backfillMissingSessionBuckets(summaryAfter5hReset, weeklyBoundModelQuota);
    expect(merged.buckets[0]?.usedPercent).toBeCloseTo(2.25, 5);
    expect(merged.buckets[0]?.resetsAt).toBe("2026-08-28T22:58:00Z");
    expect(merged.buckets[2]?.usedPercent).toBe(0);
    expect(merged.buckets[2]?.resetsAt).toBeNull();
  });

  test("ignores weekly per-model entries (>5h reset) even when gemini-5h is missing from summary", () => {
    const summaryMissing5h = mapQuotaSummary(
      {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              {
                bucketId: "gemini-weekly",
                window: "weekly",
                resetTime: "2026-09-01T17:14:52Z",
                remainingFraction: 0.1258,
              },
            ],
          },
        ],
      },
      SOURCE,
      FETCHED_AT,
      "Google AI Pro",
    );
    const weeklyBoundModelQuota = {
      buckets: [
        {
          modelId: "gemini-4-neon-medium",
          remainingFraction: 0.1258,
          resetTime: "2026-09-01T17:14:52Z",
        },
      ],
    };

    const merged = backfillMissingSessionBuckets(summaryMissing5h, weeklyBoundModelQuota);
    expect(merged.buckets[0]?.usedPercent).toBeNull();
    expect(merged.buckets[0]?.resetsAt).toBeNull();
  });

  test("returns the summary unchanged when retrieveUserQuota has no usable buckets", () => {
    const summary = mapQuotaSummary({ groups: [QUOTA_SUMMARY.groups[1]] }, SOURCE, FETCHED_AT);
    expect(backfillMissingSessionBuckets(summary, null)).toEqual(summary);
    expect(backfillMissingSessionBuckets(summary, { buckets: [] })).toEqual(summary);
  });
});

describe("antigravityCliUserAgent", () => {
  test("formats Go os_type and arch identifiers expected by daily-cloudcode-pa", () => {
    expect(antigravityCliUserAgent("linux", "x64")).toMatch(
      /^antigravity\/cli\/\d+\.\d+\.\d+ \(aidev_client; os_type=linux; arch=amd64; auth_method=consumer\)$/,
    );
    expect(antigravityCliUserAgent("win32", "arm64")).toContain("os_type=windows; arch=arm64;");
  });
});

/**
 * A verbatim `v1internal:loadCodeAssist` 200 body from a Google AI Pro
 * subscriber, with the account's email stripped out of the upgrade link and
 * the privacy notices dropped. The point of the fixture is the two tiers it
 * carries at once: `currentTier` is the Gemini Code Assist tier, which is
 * `free-tier` for every consumer login however much it pays, and `paidTier`
 * is the Antigravity subscription the pool bars are actually metered against.
 */
const AI_PRO_CODE_ASSIST = {
  currentTier: {
    id: "free-tier",
    name: "Antigravity",
    description: "Gemini-powered code suggestions and chat in multiple IDEs",
    upgradeSubscriptionUri: "https://accounts.google.com/AccountChooser",
    upgradeSubscriptionText:
      "Upgrade to get 1,500 model requests per day with Gemini CLI and Gemini Code Assist's agent mode with Google AI Pro.",
    upgradeSubscriptionType: "GOOGLE_ONE_HELIUM",
  },
  allowedTiers: [
    { id: "free-tier", name: "Antigravity", isDefault: true },
    { id: "standard-tier", name: "Antigravity", usesGcpTos: true },
  ],
  cloudaicompanionProject: "aicode-consumers",
  gcpManaged: false,
  upgradeSubscriptionUri: "https://codeassist.google.com/upgrade",
  paidTier: {
    id: "g1-pro-tier",
    name: "Google AI Pro",
    description: "Google AI Pro",
    upgradeSubscriptionUri: "https://antigravity.google/g1-upgrade",
    upgradeSubscriptionText:
      "You can upgrade to a Google AI Ultra plan to receive higher rate limits.",
  },
};

describe("readTierId", () => {
  test("names the paid Antigravity plan, not the Code Assist tier beside it", () => {
    // Reading `currentTier` labelled this subscriber "Free tier" and told them
    // their pool bars could never move.
    expect(readTierId(AI_PRO_CODE_ASSIST)).toBe("g1-pro-tier");
    expect(readTierLabel(AI_PRO_CODE_ASSIST)).toBe("Google AI Pro");
  });

  test("prefers the bare `g1Tier` id the response may carry instead of a tier object", () => {
    expect(readTierId({ ...AI_PRO_CODE_ASSIST, g1Tier: "g1-ultra-tier" })).toBe("g1-ultra-tier");
    expect(readTierLabel({ ...AI_PRO_CODE_ASSIST, g1Tier: "g1-ultra-tier" })).toBe(
      "Google AI Ultra",
    );
  });

  test("falls back to the Code Assist tier for a login that subscribes to nothing", () => {
    const { paidTier: _paidTier, ...unsubscribed } = AI_PRO_CODE_ASSIST;
    expect(readTierId(unsubscribed)).toBe("free-tier");
    expect(readTierLabel(unsubscribed)).toBe("Free tier");
  });

  test("passes an unpublished plan id through rather than reading as unknown", () => {
    expect(readTierLabel({ paidTier: { id: "g1-mega-tier" } })).toBe("g1-mega-tier");
  });

  test("reads as absent when no tier is named, so the card drops the label only", () => {
    expect(readTierId({ error: { code: 401 } })).toBeNull();
    expect(readTierId({ paidTier: { id: "" }, currentTier: {} })).toBeNull();
    expect(readTierLabel(null)).toBeNull();
  });
});
