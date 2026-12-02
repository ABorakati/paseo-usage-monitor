import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { findSvgIconProblem } from "../node_modules/@getpaseo/plugin/dist/icons.js";
import type { ConfigAdapters } from "./config.server";
import type { CredentialAdapters } from "./credentials.server";
import { UsageRateLimitedError, UsageSourceError } from "./errors.server";
import {
  CUSTOM_USAGE_SOURCE_ID,
  NATIVE_PRESET_USAGE_SOURCE_SPECS,
  OVERLAPPING_PASEO_BUILTIN_PRESETS,
  USAGE_SOURCE_PREFIX,
  createPaseoUsageSources,
  projectReadingsToUsageReport,
  type PaseoUsageSourceAdapters,
} from "./paseo-usage-sources.server";
import type { UsageSourceAdapters } from "./source.server";
import type { UsageReading } from "../shared/limits.shared";
import { listUsagePresetIds } from "../shared/presets.shared";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PASEO_BUILTIN_SOURCE_IDS = new Set([
  "claude",
  "codex",
  "copilot",
  "cursor",
  "grok",
  "kimi",
  "minimax",
  "opencode-go",
  "openrouter-host",
  "zai",
  "antigravity",
  "muse",
]);

function makeAdapters(overrides?: {
  configText?: string | null;
  env?: NodeJS.ProcessEnv;
  files?: Record<string, string>;
  sqlite?: Record<string, string>;
  fetchJson?: UsageSourceAdapters["fetchJson"];
  runCommand?: UsageSourceAdapters["runCommand"];
  now?: Date;
}): PaseoUsageSourceAdapters {
  const env = overrides?.env ?? {};
  const files = overrides?.files ?? {};
  const sqlite = overrides?.sqlite ?? {};
  const now = overrides?.now ?? new Date("2026-12-02T12:00:00.000Z");

  const config: ConfigAdapters = {
    env,
    homeDir: "/home/tester",
    readConfigFile: () =>
      overrides?.configText !== undefined && overrides.configText !== null
        ? { kind: "text", text: overrides.configText }
        : { kind: "missing" },
  };

  const credentials: CredentialAdapters = {
    env,
    homeDir: "/home/tester",
    now: () => now,
    readTextFile: (target) => files[target] ?? null,
    readSqliteQuery: (dbPath, query) => sqlite[`${dbPath}|${query}`] ?? sqlite[dbPath] ?? null,
  };

  const source: UsageSourceAdapters = {
    fetchJson: overrides?.fetchJson ?? vi.fn(async () => ({})),
    runCommand: overrides?.runCommand ?? vi.fn(async () => ({})),
  };

  return { config, credentials, source, now: () => now };
}

describe("paseo official usage sources catalog", () => {
  test("every registered source has a valid unique ID, label, and sanitized SVG icon", () => {
    const sources = createPaseoUsageSources(makeAdapters());
    const ids = new Set<string>();

    expect(sources.length).toBe(NATIVE_PRESET_USAGE_SOURCE_SPECS.length + 1);

    for (const source of sources) {
      expect(source.id).toMatch(/^[a-z][a-z0-9._-]*$/);
      expect(source.id.startsWith(USAGE_SOURCE_PREFIX)).toBe(true);
      expect(PASEO_BUILTIN_SOURCE_IDS.has(source.id)).toBe(false);
      expect(ids.has(source.id)).toBe(false);
      ids.add(source.id);

      expect(source.label.trim().length).toBeGreaterThan(0);
      expect(typeof source.icon).toBe("string");

      const svgPath = path.resolve(REPO_ROOT, source.icon ?? "");
      const svg = readFileSync(svgPath, "utf8");
      expect(findSvgIconProblem(svg)).toBeNull();
    }
  });

  test("covers every built-in preset except Paseo built-in overlaps and unverified templates", () => {
    const claimed = new Set<string>();
    for (const spec of NATIVE_PRESET_USAGE_SOURCE_SPECS) {
      claimed.add(spec.presetId);
      for (const extra of spec.claimPresetIds ?? []) {
        claimed.add(extra);
      }
    }
    const allPresetIds = listUsagePresetIds();
    const uncovered = allPresetIds.filter(
      (id) =>
        !claimed.has(id) && !OVERLAPPING_PASEO_BUILTIN_PRESETS.has(id) && id !== "opencode-zen",
    );
    expect(uncovered).toEqual([]);
  });
});

describe("paseo official usage source discovery", () => {
  test("auto-discovers a non-built-in preset from environment without leaking secrets", async () => {
    const secret = "sk-deepseek-super-secret-value-123456";
    const sources = createPaseoUsageSources(makeAdapters({ env: { DEEPSEEK_API_KEY: secret } }));
    const deepseek = sources.find((item) => item.id === "usage-monitor.deepseek");
    expect(deepseek).toBeDefined();

    const accounts = await deepseek?.discover({ kind: "global" });
    expect(accounts).toEqual([
      {
        key: "preset.deepseek",
        harness: "Environment",
        input: { origin: "preset", presetId: "deepseek" },
      },
    ]);
    expect(JSON.stringify(accounts)).not.toContain(secret);
  });

  test("auto-discovers from OMP SQLite store and tags harness as OMP", async () => {
    const sources = createPaseoUsageSources(
      makeAdapters({
        sqlite: {
          "/home/tester/.omp/agent/agent.db": JSON.stringify({ key: "sk-novita-token-987654" }),
        },
      }),
    );
    const novita = sources.find((item) => item.id === "usage-monitor.novita");
    const accounts = await novita?.discover({ kind: "global" });
    expect(accounts).toEqual([
      {
        key: "preset.novita",
        harness: "OMP",
        input: { origin: "preset", presetId: "novita" },
      },
    ]);
  });

  test("returns empty list when credentials are absent or preset is schedule-only", async () => {
    const sources = createPaseoUsageSources(makeAdapters());
    const deepseek = sources.find((item) => item.id === "usage-monitor.deepseek");
    const deepseekRate = sources.find((item) => item.id === "usage-monitor.deepseek-rate");
    const statusline = sources.find((item) => item.id === "usage-monitor.claude-statusline");

    expect(await deepseek?.discover({ kind: "global" })).toEqual([]);
    expect(await deepseekRate?.discover({ kind: "global" })).toEqual([]);
    expect(await statusline?.discover({ kind: "global" })).toEqual([]);
  });

  test("does not auto-discover shared-key CN mirrors or openrouter-credits without explicit config", async () => {
    const sources = createPaseoUsageSources(
      makeAdapters({
        env: {
          MOONSHOT_API_KEY: "sk-moonshot-intl-12345",
          SILICONFLOW_API_KEY: "sk-sf-intl-12345",
          STEPFUN_API_KEY: "sk-stepfun-intl-12345",
          OPENROUTER_API_KEY: "sk-or-12345",
        },
      }),
    );
    const byId = (id: string) => sources.find((item) => item.id === id);

    expect(await byId("usage-monitor.moonshot")?.discover({ kind: "global" })).toHaveLength(1);
    expect(await byId("usage-monitor.moonshot-cn")?.discover({ kind: "global" })).toEqual([]);
    expect(await byId("usage-monitor.siliconflow")?.discover({ kind: "global" })).toHaveLength(1);
    expect(await byId("usage-monitor.siliconflow-cn")?.discover({ kind: "global" })).toEqual([]);
    expect(await byId("usage-monitor.stepfun-ai")?.discover({ kind: "global" })).toHaveLength(1);
    expect(await byId("usage-monitor.stepfun")?.discover({ kind: "global" })).toEqual([]);
    expect(await byId("usage-monitor.openrouter")?.discover({ kind: "global" })).toHaveLength(1);
    expect(await byId("usage-monitor.openrouter-credits")?.discover({ kind: "global" })).toEqual(
      [],
    );
  });

  test("discovers configured usage-limits.json entry without duplicating auto-discovered preset", async () => {
    const configText = JSON.stringify({
      deepseek: {
        preset: "deepseek",
        credentials: {
          apiKey: [
            {
              kind: "jsonFile",
              file: "~/.paseo/usage-limits.secrets.json",
              path: "deepseek.apiKey",
            },
          ],
        },
      },
    });
    const sources = createPaseoUsageSources(
      makeAdapters({
        configText,
        env: { DEEPSEEK_API_KEY: "sk-env-secret-123456" },
        files: {
          "/home/tester/.paseo/usage-limits.secrets.json": JSON.stringify({
            deepseek: { apiKey: "sk-stored-secret-123456" },
          }),
        },
      }),
    );
    const deepseek = sources.find((item) => item.id === "usage-monitor.deepseek");
    const accounts = await deepseek?.discover({ kind: "global" });
    expect(accounts).toEqual([
      {
        key: "config.deepseek",
        harness: "Usage Monitor",
        input: { origin: "config", providerId: "deepseek" },
      },
    ]);
  });

  test("discovers multi-account config entries with distinct labels and routes zai alias", async () => {
    const configText = JSON.stringify({
      "deepseek-personal": { preset: "deepseek", label: "DeepSeek Personal" },
      "deepseek-work": { preset: "deepseek", label: "DeepSeek Work" },
      "zai-main": { preset: "zai" },
    });
    const sources = createPaseoUsageSources(makeAdapters({ configText }));
    const deepseek = sources.find((item) => item.id === "usage-monitor.deepseek");
    const zai = sources.find((item) => item.id === "usage-monitor.zai-coding-plan");

    expect(await deepseek?.discover({ kind: "global" })).toEqual([
      {
        key: "config.deepseek-personal",
        label: "DeepSeek Personal",
        harness: "Usage Monitor",
        input: { origin: "config", providerId: "deepseek-personal" },
      },
      {
        key: "config.deepseek-work",
        label: "DeepSeek Work",
        harness: "Usage Monitor",
        input: { origin: "config", providerId: "deepseek-work" },
      },
    ]);
    expect(await zai?.discover({ kind: "global" })).toEqual([
      {
        key: "config.zai-main",
        label: "Z.ai",
        harness: "Usage Monitor",
        input: { origin: "config", providerId: "zai-main" },
      },
    ]);
  });

  test("discovers claude-statusline when local statusline file exists", async () => {
    const sources = createPaseoUsageSources(
      makeAdapters({
        files: {
          "/home/tester/.claude/paseo-rate-limits.json": JSON.stringify({
            five_hour: { utilization: 25 },
          }),
        },
      }),
    );
    const statusline = sources.find((item) => item.id === "usage-monitor.claude-statusline");
    expect(await statusline?.discover({ kind: "global" })).toEqual([
      {
        key: "preset.claude-statusline",
        harness: "Claude Code",
        input: { origin: "preset", presetId: "claude-statusline" },
      },
    ]);
  });

  test("custom source discovers user-defined providers and skips Paseo built-in overlaps and placeholders", async () => {
    const configText = JSON.stringify({
      claude: { preset: "claude" },
      codex: { preset: "codex" },
      antigravity: { preset: "antigravity" },
      "opencode-zen-template": { preset: "opencode-zen" },
      "opencode-zen-live": {
        preset: "opencode-zen",
        label: "Zen Live",
        source: {
          kind: "http",
          url: "https://zen.example.com/balance",
          method: "GET",
          headers: {},
        },
      },
      "my-gateway": {
        label: "My Gateway",
        source: { kind: "http", url: "https://gw.example.com/usage", method: "GET", headers: {} },
        readings: [
          {
            kind: "balance",
            id: "balance",
            label: "Credits",
            unit: "usd",
            remainingPath: "remaining",
          },
        ],
      },
    });
    const sources = createPaseoUsageSources(makeAdapters({ configText }));
    const custom = sources.find((item) => item.id === CUSTOM_USAGE_SOURCE_ID);
    expect(await custom?.discover({ kind: "global" })).toEqual([
      {
        key: "config.my-gateway",
        label: "My Gateway",
        harness: "Usage Monitor",
        input: { origin: "config", providerId: "my-gateway" },
      },
      {
        key: "config.opencode-zen-live",
        label: "Zen Live",
        harness: "Usage Monitor",
        input: { origin: "config", providerId: "opencode-zen-live" },
      },
    ]);
  });

  test("session discovery matches only when model prefix and env match host env", async () => {
    const sources = createPaseoUsageSources(
      makeAdapters({ env: { DEEPSEEK_API_KEY: "sk-deepseek-key-12345" } }),
    );
    const deepseek = sources.find((item) => item.id === "usage-monitor.deepseek");

    expect(
      await deepseek?.discover({
        kind: "session",
        provider: "omp",
        model: "deepseek/deepseek-reasoner",
        env: { DEEPSEEK_API_KEY: "sk-deepseek-key-12345" },
      }),
    ).toEqual([
      {
        key: "preset.deepseek",
        harness: "Environment",
        input: { origin: "preset", presetId: "deepseek" },
      },
    ]);

    expect(
      await deepseek?.discover({
        kind: "session",
        provider: "omp",
        model: "anthropic/claude-sonnet-4-5",
        env: { DEEPSEEK_API_KEY: "sk-deepseek-key-12345" },
      }),
    ).toEqual([]);

    expect(
      await deepseek?.discover({
        kind: "session",
        provider: "omp",
        model: "deepseek/deepseek-reasoner",
        env: { DEEPSEEK_API_KEY: "sk-other-key" },
      }),
    ).toEqual([]);
  });
});

describe("paseo official usage source fetching and mapping", () => {
  test("fetches DeepSeek USD balance as a Paseo UsageBalance", async () => {
    const fetchJson = vi.fn(async () => ({
      is_available: true,
      balance_infos: [{ currency: "USD", total_balance: "18.50" }],
    }));
    const sources = createPaseoUsageSources(
      makeAdapters({
        env: { DEEPSEEK_API_KEY: "sk-deepseek-123456789" },
        fetchJson,
      }),
    );
    const deepseek = sources.find((item) => item.id === "usage-monitor.deepseek");
    const report = await deepseek?.fetch({ origin: "preset", presetId: "deepseek" });

    expect(report).toEqual({
      status: "available",
      windows: [],
      balances: [
        {
          id: "balance",
          label: "Balance",
          remaining: 18.5,
          unit: "usd",
          tone: "ok",
        },
      ],
    });
  });

  test("maps non-USD balance currency to UsageDetail instead of mislabeling as USD", () => {
    const readings: UsageReading[] = [
      {
        kind: "balance",
        id: "balance",
        label: "Balance",
        group: null,
        unit: "usd",
        remaining: 42.5,
        total: null,
        percentRemaining: null,
        currency: "CNY",
      },
    ];
    expect(projectReadingsToUsageReport(readings)).toEqual({
      status: "available",
      windows: [],
      details: [{ id: "balance", label: "Balance", value: "42.50 CNY", tone: "ok" }],
    });
  });

  test("fetches Z.ai Coding Plan quotas as Paseo UsageWindows with summary flags", async () => {
    const fetchJson = vi.fn(async () => ({
      success: true,
      data: {
        limits: [
          {
            type: "TOKENS_LIMIT",
            unit: 3,
            number: 5,
            percentage: 34,
            currentValue: 34,
            usage: 100,
            remaining: 66,
            nextResetTime: 1_796_220_000_000,
          },
          {
            type: "TOKENS_LIMIT",
            unit: 6,
            number: 1,
            percentage: 78,
            currentValue: 78,
            usage: 100,
            remaining: 22,
            nextResetTime: 1_796_600_000_000,
          },
          {
            type: "TIME_LIMIT",
            unit: 5,
            percentage: 12,
            currentValue: 12,
            usage: 100,
            remaining: 88,
          },
        ],
      },
    }));
    const sources = createPaseoUsageSources(
      makeAdapters({
        env: { Z_AI_API_KEY: "zai-secret-123456" },
        fetchJson,
      }),
    );
    const zai = sources.find((item) => item.id === "usage-monitor.zai-coding-plan");
    const report = await zai?.fetch({ origin: "preset", presetId: "zai-coding-plan" });

    expect(report).toMatchObject({
      status: "available",
      windows: [
        {
          id: "session",
          label: "Session",
          shortLabel: "5h",
          summary: true,
          usedPct: 34,
          remainingPct: 66,
          durationSeconds: 18_000,
          tone: "ok",
        },
        {
          id: "weekly",
          label: "Weekly",
          shortLabel: "wk",
          summary: true,
          usedPct: 78,
          remainingPct: 22,
          durationSeconds: 604_800,
          tone: "warning",
        },
        {
          id: "mcp",
          label: "MCP calls",
          shortLabel: "mo",
          usedPct: 12,
          remainingPct: 88,
          tone: "ok",
        },
      ],
    });
  });

  test("maps schedule-only rate readings (deepseek-rate) to UsageDetails", async () => {
    const configText = JSON.stringify({
      "deepseek-rate": { preset: "deepseek-rate" },
    });
    const sources = createPaseoUsageSources(
      makeAdapters({
        configText,
        now: new Date("2026-12-02T18:00:00.000Z"),
      }),
    );
    const rate = sources.find((item) => item.id === "usage-monitor.deepseek-rate");
    const report = await rate?.fetch({ origin: "config", providerId: "deepseek-rate" });
    expect(report?.status).toBe("available");
    if (report?.status === "available") {
      expect(report.details?.length).toBeGreaterThanOrEqual(2);
      expect(report.details?.[0]?.value).toContain("Off-peak");
    }
  });

  test("reports HTTP 401 as unavailable rejected problem with refreshedBy", async () => {
    const sources = createPaseoUsageSources(
      makeAdapters({
        sqlite: {
          "/home/tester/.omp/agent/agent.db": JSON.stringify({ key: "sk-deepseek-expired-key" }),
        },
        fetchJson: vi.fn(async () => {
          throw new UsageSourceError("GET request to api.deepseek.com failed with HTTP 401", {
            status: 401,
          });
        }),
      }),
    );
    const deepseek = sources.find((item) => item.id === "usage-monitor.deepseek");
    const report = await deepseek?.fetch({ origin: "preset", presetId: "deepseek" });
    expect(report).toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status: 401, refreshedBy: "omp" },
    });
  });

  test("reports expired stored token as unavailable expired problem", async () => {
    const configText = JSON.stringify({
      "my-expiring": {
        label: "Expiring API",
        credentials: {
          token: [
            {
              kind: "jsonFile",
              file: "~/.config/expiring.json",
              path: "accessToken",
              expiresAtPath: "expiresAt",
              refreshedBy: "my-cli",
            },
          ],
        },
        source: {
          kind: "http",
          url: "https://api.example.com/usage",
          method: "GET",
          headers: { Authorization: "Bearer ${token}" },
        },
        readings: [
          { kind: "balance", id: "bal", label: "Balance", unit: "usd", remainingPath: "bal" },
        ],
      },
    });
    const expiredIso = "2026-12-02T10:00:00.000Z";
    const sources = createPaseoUsageSources(
      makeAdapters({
        configText,
        files: {
          "/home/tester/.config/expiring.json": JSON.stringify({
            accessToken: "tok-expired-12345",
            expiresAt: expiredIso,
          }),
        },
      }),
    );
    const custom = sources.find((item) => item.id === CUSTOM_USAGE_SOURCE_ID);
    expect(await custom?.discover({ kind: "global" })).toHaveLength(1);
    const report = await custom?.fetch({ origin: "config", providerId: "my-expiring" });
    expect(report).toEqual({
      status: "unavailable",
      problem: { kind: "expired", expiresAt: expiredIso, refreshedBy: "my-cli" },
    });
  });

  test("reports vendor refusal envelope as unavailable no_quota and redacts secrets on error", async () => {
    const secret = "zai-super-secret-token-xyz";
    const zaiSources = createPaseoUsageSources(
      makeAdapters({
        env: { Z_AI_API_KEY: secret },
        fetchJson: vi.fn(async () => ({ success: false, msg: "No active Coding Plan" })),
      }),
    );
    const zai = zaiSources.find((item) => item.id === "usage-monitor.zai-coding-plan");
    const refusal = await zai?.fetch({ origin: "preset", presetId: "zai-coding-plan" });
    expect(refusal?.status).toBe("unavailable");
    if (refusal?.status === "unavailable") {
      expect(refusal.problem.kind).toBe("no_quota");
    }

    const secretErrorSources = createPaseoUsageSources(
      makeAdapters({
        env: { DEEPSEEK_API_KEY: secret },
        fetchJson: vi.fn(async () => {
          throw new Error(`Unexpected response echoing ${secret}`);
        }),
      }),
    );
    const deepseek = secretErrorSources.find((item) => item.id === "usage-monitor.deepseek");
    const errReport = await deepseek?.fetch({ origin: "preset", presetId: "deepseek" });
    expect(errReport).toEqual({
      status: "error",
      error: "Unexpected response echoing <redacted>",
    });
  });

  test("reports HTTP 429 rate limit cleanly and rejects invalid inputs", async () => {
    const sources = createPaseoUsageSources(
      makeAdapters({
        env: { DEEPSEEK_API_KEY: "sk-deepseek-123456789" },
        fetchJson: vi.fn(async () => {
          throw new UsageRateLimitedError("GET failed with HTTP 429", 60_000);
        }),
      }),
    );
    const deepseek = sources.find((item) => item.id === "usage-monitor.deepseek");
    expect(await deepseek?.fetch({ origin: "preset", presetId: "deepseek" })).toEqual({
      status: "error",
      error: "Rate limited by the provider.",
    });
    expect(await deepseek?.fetch({ bogus: true })).toMatchObject({ status: "error" });
  });
});
