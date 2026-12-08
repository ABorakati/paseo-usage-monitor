import { describe, expect, test } from "vitest";
import {
  type AntigravityProbeAdapters,
  AntigravityProbeError,
  locateAgyBinary,
  mapAgyUsageResponse,
  probeAntigravityQuota,
} from "./antigravity-probe.server";

const FETCHED_AT = "2026-12-08T16:54:00.000Z";

/** Captured from `agy 1.5.26` running `agy -p /usage --output-format json`. */
const LIVE_AGY_USAGE = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      description: "",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.8859087824821472,
              reset_time: "2026-12-15T13:18:10Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.5436351895332336,
              reset_time: "2026-12-08T18:18:10Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

function createAdapters(
  overrides: Partial<AntigravityProbeAdapters> = {},
): AntigravityProbeAdapters {
  return {
    env: {},
    platform: "linux",
    homeDir: "/home/tester",
    exists: () => false,
    exec: async () => ({ stdout: "", stderr: "" }),
    now: () => new Date(FETCHED_AT),
    ...overrides,
  };
}

describe("locateAgyBinary", () => {
  test("prefers ANTIGRAVITY_AGY_PATH when it exists", async () => {
    const found = await locateAgyBinary(
      createAdapters({
        env: { ANTIGRAVITY_AGY_PATH: "/custom/bin/agy" },
        exists: (path) => path === "/custom/bin/agy" || path === "/usr/local/bin/agy",
      }),
    );
    expect(found).toBe("/custom/bin/agy");
  });

  test("finds agy in standard install locations", async () => {
    const found = await locateAgyBinary(
      createAdapters({
        exists: (path) => path === "/home/tester/.local/bin/agy",
      }),
    );
    expect(found).toBe("/home/tester/.local/bin/agy");
  });

  test("falls back to which on PATH", async () => {
    const found = await locateAgyBinary(
      createAdapters({
        exists: (path) => path === "/opt/custom/agy",
        exec: async (command, args) => {
          expect(command).toBe("which");
          expect(args).toEqual(["agy"]);
          return { stdout: "/opt/custom/agy\n", stderr: "" };
        },
      }),
    );
    expect(found).toBe("/opt/custom/agy");
  });

  test("throws AntigravityProbeError when agy cannot be found", async () => {
    await expect(
      locateAgyBinary(
        createAdapters({
          exec: async () => {
            throw new Error("not found");
          },
        }),
      ),
    ).rejects.toThrow(AntigravityProbeError);
  });
});

describe("mapAgyUsageResponse", () => {
  test("maps live agy /usage output onto fixed buckets and hides epoch reset times", () => {
    const quota = mapAgyUsageResponse(LIVE_AGY_USAGE, FETCHED_AT);
    expect(quota.source).toBe("agy -p /usage --output-format json");
    expect(quota.fetchedAt).toBe(FETCHED_AT);
    expect(quota.tier).toBeNull();
    expect(quota.buckets).toHaveLength(4);
    expect(quota.buckets[0]).toMatchObject({
      id: "gemini-5h",
      label: "Session",
      group: "Gemini Models",
      resetsAt: "2026-12-08T18:18:10Z",
      durationMs: 5 * 60 * 60 * 1000,
    });
    expect(quota.buckets[0]?.usedPercent).toBeCloseTo(45.6365, 3);
    expect(quota.buckets[1]).toMatchObject({
      id: "gemini-weekly",
      label: "Weekly",
      group: "Gemini Models",
      resetsAt: "2026-12-15T13:18:10Z",
      durationMs: 7 * 24 * 60 * 60 * 1000,
    });
    expect(quota.buckets[1]?.usedPercent).toBeCloseTo(11.4091, 3);
    expect(quota.buckets[2]).toEqual({
      id: "3p-5h",
      label: "Session",
      group: "Claude and GPT models",
      usedPercent: 0,
      resetsAt: null,
      durationMs: 5 * 60 * 60 * 1000,
    });
    expect(quota.buckets[3]).toEqual({
      id: "3p-weekly",
      label: "Weekly",
      group: "Claude and GPT models",
      usedPercent: 0,
      resetsAt: null,
      durationMs: 7 * 24 * 60 * 60 * 1000,
    });
  });

  test("emits null readings for omitted known buckets and disabled buckets", () => {
    const quota = mapAgyUsageResponse(
      {
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 0.25,
                    reset_time: "2026-12-08T18:18:10Z",
                  },
                  {
                    id: "gemini-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    disabled: true,
                    remaining_fraction: 1,
                    reset_time: "2026-12-15T13:18:10Z",
                  },
                ],
              },
            ],
          },
        },
      },
      FETCHED_AT,
    );

    expect(quota.buckets[0]?.usedPercent).toBe(75);
    expect(quota.buckets[1]).toMatchObject({
      id: "gemini-weekly",
      usedPercent: null,
      resetsAt: null,
    });
    expect(quota.buckets[2]).toMatchObject({
      id: "3p-5h",
      usedPercent: null,
      resetsAt: null,
    });
    expect(quota.buckets[3]).toMatchObject({
      id: "3p-weekly",
      usedPercent: null,
      resetsAt: null,
    });
  });

  test("appends unknown buckets after the known ones", () => {
    const quota = mapAgyUsageResponse(
      {
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Future Models",
                buckets: [
                  {
                    id: "future-monthly",
                    name: "Monthly Limit Remaining",
                    window: "monthly",
                    remaining_fraction: 0.4,
                    reset_time: "2027-01-01T00:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      },
      FETCHED_AT,
    );

    expect(quota.buckets).toHaveLength(5);
    expect(quota.buckets[4]).toEqual({
      id: "future-monthly",
      label: "Monthly",
      group: "Future Models",
      usedPercent: 60,
      resetsAt: "2027-01-01T00:00:00Z",
      durationMs: null,
    });
  });

  test("surfaces CLI status errors", () => {
    expect(() =>
      mapAgyUsageResponse({ status: "ERROR", error: "Authentication required" }, FETCHED_AT),
    ).toThrow("Authentication required");
  });

  test("explains that API key sign-in has no subscription quota", () => {
    expect(() =>
      mapAgyUsageResponse(
        {
          status: "ERROR",
          error: "/usage is not supported when authenticated with GEMINI_API_KEY",
        },
        FETCHED_AT,
      ),
    ).toThrow(
      "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
    );
  });

  test("throws when usage data is absent", () => {
    expect(() => mapAgyUsageResponse({ status: "SUCCESS" }, FETCHED_AT)).toThrow(
      "`agy` did not return usage data",
    );
  });
});

describe("probeAntigravityQuota", () => {
  test("runs agy -p /usage --output-format json and maps stdout", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const quota = await probeAntigravityQuota(
      createAdapters({
        exists: (path) => path === "/home/tester/.local/bin/agy",
        exec: async (command, args) => {
          calls.push({ command, args });
          return { stdout: JSON.stringify(LIVE_AGY_USAGE), stderr: "" };
        },
      }),
    );

    expect(calls).toEqual([
      {
        command: "/home/tester/.local/bin/agy",
        args: ["-p", "/usage", "--output-format", "json"],
      },
    ]);
    expect(quota.buckets[0]?.id).toBe("gemini-5h");
    expect(quota.buckets[0]?.usedPercent).toBeCloseTo(45.6365, 3);
  });

  test("hides raw stderr when agy exits non-zero", async () => {
    await expect(
      probeAntigravityQuota(
        createAdapters({
          exists: (path) => path === "/home/tester/.local/bin/agy",
          exec: async () => {
            throw new Error("authentication token=super-secret");
          },
        }),
      ),
    ).rejects.toThrow(
      "Antigravity usage command failed or timed out. Check that `agy` is signed in.",
    );
  });

  test("throws on invalid JSON stdout", async () => {
    await expect(
      probeAntigravityQuota(
        createAdapters({
          exists: (path) => path === "/home/tester/.local/bin/agy",
          exec: async () => ({ stdout: "not json", stderr: "" }),
        }),
      ),
    ).rejects.toThrow("`agy -p /usage` did not return valid JSON");
  });
});
