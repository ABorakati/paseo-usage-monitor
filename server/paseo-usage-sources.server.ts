import {
  balanceToneFromRemaining,
  toneFromUsedPct,
  unavailable,
  usedPctOf,
  windowFromUsedPct,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { type ConfigAdapters, createNodeConfigAdapters, usageConfigPath } from "./config.server";
import {
  createCredentialResolver,
  createNodeCredentialAdapters,
  expandPath,
  probeCredentials,
  type CredentialAdapters,
  type CredentialProbeResult,
} from "./credentials.server";
import {
  UsageInterpolationError,
  UsageRateLimitedError,
  UsageSourceError,
  UsageVendorError,
} from "./errors.server";
import { interpolateSource } from "./interpolate.server";
import { projectReadings, requiresSourceDocument } from "./readings.server";
import { buildProviderRegistry, type UsageProviderEntry } from "./registry.server";
import { throwIfVendorRefused } from "./service.server";
import {
  createNodeSourceAdapters,
  fetchSourceDocument,
  type UsageSourceAdapters,
} from "./source.server";
import {
  type UsageBalanceReading,
  type UsageCredentialSource,
  type UsageProvider,
  UsageProviderOverridesSchema,
  type UsageProviderOverrides,
  type UsageQuotaReading,
  type UsageRateReading,
  type UsageReading,
  type UsageUnit,
} from "../shared/limits.shared";
import { getUsagePreset } from "../shared/presets.shared";

export const USAGE_SOURCE_PREFIX = "usage-monitor.";
export const CUSTOM_USAGE_SOURCE_ID = `${USAGE_SOURCE_PREFIX}custom`;

/**
 * Presets whose vendor already ships as a built-in Paseo usage source.
 * Skipping them in official app discovery avoids duplicate cards alongside
 * Paseo's built-ins while keeping every unique usage-monitor provider live.
 */
export const OVERLAPPING_PASEO_BUILTIN_PRESETS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "cursor",
  "grok",
  "kimi",
  "minimax",
  "opencode-go",
  "github-copilot",
  "antigravity",
]);

export interface NativePresetUsageSourceSpec {
  readonly presetId: string;
  readonly sourceId: string;
  readonly label: string;
  readonly icon: string;
  /** Additional preset IDs from usage-limits.json routed to this source. */
  readonly claimPresetIds?: readonly string[];
  /** Auto-discover from host env/files/sqlite when not explicitly in usage-limits.json. */
  readonly autoDiscover: boolean;
  /** Model prefixes (before "/") used to match session discovery scopes. */
  readonly modelPrefixes?: readonly string[];
}

export const NATIVE_PRESET_USAGE_SOURCE_SPECS: readonly NativePresetUsageSourceSpec[] = [
  {
    presetId: "deepseek",
    sourceId: `${USAGE_SOURCE_PREFIX}deepseek`,
    label: "DeepSeek",
    icon: "assets/icons/deepseek.svg",
    autoDiscover: true,
    modelPrefixes: ["deepseek"],
  },
  {
    presetId: "deepseek-rate",
    sourceId: `${USAGE_SOURCE_PREFIX}deepseek-rate`,
    label: "DeepSeek pricing",
    icon: "assets/icons/deepseek-rate.svg",
    autoDiscover: false,
  },
  {
    presetId: "openrouter",
    sourceId: `${USAGE_SOURCE_PREFIX}openrouter`,
    label: "OpenRouter",
    icon: "assets/icons/openrouter.svg",
    autoDiscover: true,
    modelPrefixes: ["openrouter"],
  },
  {
    presetId: "openrouter-credits",
    sourceId: `${USAGE_SOURCE_PREFIX}openrouter-credits`,
    label: "OpenRouter credits",
    icon: "assets/icons/openrouter-credits.svg",
    autoDiscover: false,
    modelPrefixes: ["openrouter"],
  },
  {
    presetId: "novita",
    sourceId: `${USAGE_SOURCE_PREFIX}novita`,
    label: "Novita",
    icon: "assets/icons/novita.svg",
    autoDiscover: true,
    modelPrefixes: ["novita"],
  },
  {
    presetId: "deepinfra",
    sourceId: `${USAGE_SOURCE_PREFIX}deepinfra`,
    label: "DeepInfra",
    icon: "assets/icons/deepinfra.svg",
    autoDiscover: true,
    modelPrefixes: ["deepinfra"],
  },
  {
    presetId: "siliconflow",
    sourceId: `${USAGE_SOURCE_PREFIX}siliconflow`,
    label: "SiliconFlow",
    icon: "assets/icons/siliconflow.svg",
    autoDiscover: true,
    modelPrefixes: ["siliconflow"],
  },
  {
    presetId: "siliconflow-cn",
    sourceId: `${USAGE_SOURCE_PREFIX}siliconflow-cn`,
    label: "SiliconFlow (CN)",
    icon: "assets/icons/siliconflow-cn.svg",
    autoDiscover: false,
    modelPrefixes: ["siliconflow-cn"],
  },
  {
    presetId: "stepfun-ai",
    sourceId: `${USAGE_SOURCE_PREFIX}stepfun-ai`,
    label: "StepFun",
    icon: "assets/icons/stepfun-ai.svg",
    autoDiscover: true,
    modelPrefixes: ["stepfun-ai", "stepfun"],
  },
  {
    presetId: "stepfun",
    sourceId: `${USAGE_SOURCE_PREFIX}stepfun`,
    label: "StepFun (CN)",
    icon: "assets/icons/stepfun.svg",
    autoDiscover: false,
    modelPrefixes: ["stepfun"],
  },
  {
    presetId: "moonshot",
    sourceId: `${USAGE_SOURCE_PREFIX}moonshot`,
    label: "Moonshot",
    icon: "assets/icons/moonshot.svg",
    autoDiscover: true,
    modelPrefixes: ["moonshot", "moonshotai"],
  },
  {
    presetId: "moonshot-cn",
    sourceId: `${USAGE_SOURCE_PREFIX}moonshot-cn`,
    label: "Moonshot (CN)",
    icon: "assets/icons/moonshot-cn.svg",
    autoDiscover: false,
    modelPrefixes: ["moonshot-cn", "moonshotai-cn"],
  },
  {
    presetId: "venice",
    sourceId: `${USAGE_SOURCE_PREFIX}venice`,
    label: "Venice",
    icon: "assets/icons/venice.svg",
    autoDiscover: true,
    modelPrefixes: ["venice"],
  },
  {
    presetId: "minimax-cn",
    sourceId: `${USAGE_SOURCE_PREFIX}minimax-cn`,
    label: "MiniMax (CN)",
    icon: "assets/icons/minimax-cn.svg",
    autoDiscover: false,
    modelPrefixes: ["minimax-cn"],
  },
  {
    presetId: "zai-coding-plan",
    sourceId: `${USAGE_SOURCE_PREFIX}zai-coding-plan`,
    label: "Z.ai Coding Plan",
    icon: "assets/icons/zai-coding-plan.svg",
    claimPresetIds: ["zai"],
    autoDiscover: true,
    modelPrefixes: ["zai-coding-plan", "zai"],
  },
  {
    presetId: "zhipuai-coding-plan",
    sourceId: `${USAGE_SOURCE_PREFIX}zhipuai-coding-plan`,
    label: "Zhipu Coding Plan",
    icon: "assets/icons/zhipuai-coding-plan.svg",
    autoDiscover: true,
    modelPrefixes: ["zhipuai-coding-plan", "zhipuai"],
  },
  {
    presetId: "xai",
    sourceId: `${USAGE_SOURCE_PREFIX}xai`,
    label: "xAI",
    icon: "assets/icons/xai.svg",
    autoDiscover: true,
    modelPrefixes: ["xai"],
  },
  {
    presetId: "vercel",
    sourceId: `${USAGE_SOURCE_PREFIX}vercel`,
    label: "Vercel AI Gateway",
    icon: "assets/icons/vercel.svg",
    autoDiscover: true,
    modelPrefixes: ["vercel"],
  },
  {
    presetId: "nano-gpt",
    sourceId: `${USAGE_SOURCE_PREFIX}nano-gpt`,
    label: "NanoGPT",
    icon: "assets/icons/nano-gpt.svg",
    autoDiscover: true,
    modelPrefixes: ["nano-gpt", "nanogpt"],
  },
  {
    presetId: "poe",
    sourceId: `${USAGE_SOURCE_PREFIX}poe`,
    label: "Poe",
    icon: "assets/icons/poe.svg",
    autoDiscover: true,
    modelPrefixes: ["poe"],
  },
  {
    presetId: "synthetic",
    sourceId: `${USAGE_SOURCE_PREFIX}synthetic`,
    label: "Synthetic",
    icon: "assets/icons/synthetic.svg",
    autoDiscover: true,
    modelPrefixes: ["synthetic"],
  },
  {
    presetId: "chutes",
    sourceId: `${USAGE_SOURCE_PREFIX}chutes`,
    label: "Chutes",
    icon: "assets/icons/chutes.svg",
    autoDiscover: true,
    modelPrefixes: ["chutes"],
  },
  {
    presetId: "zenmux",
    sourceId: `${USAGE_SOURCE_PREFIX}zenmux`,
    label: "ZenMux",
    icon: "assets/icons/zenmux.svg",
    autoDiscover: true,
    modelPrefixes: ["zenmux"],
  },
  {
    presetId: "claude-statusline",
    sourceId: `${USAGE_SOURCE_PREFIX}claude-statusline`,
    label: "Claude (Statusline)",
    icon: "assets/icons/claude-statusline.svg",
    autoDiscover: true,
  },
];

const CLAIMED_PRESET_IDS: ReadonlySet<string> = new Set(
  NATIVE_PRESET_USAGE_SOURCE_SPECS.flatMap((spec) => [
    spec.presetId,
    ...(spec.claimPresetIds ?? []),
  ]),
);

/**
 * Inputs persisted by Paseo name only the config entry or preset ID — never
 * tokens, keys, or credential values.
 */
export const UsageMonitorSourceInputSchema = z.discriminatedUnion("origin", [
  z.strictObject({
    origin: z.literal("config"),
    providerId: z.string().min(1),
  }),
  z.strictObject({
    origin: z.literal("preset"),
    presetId: z.string().min(1),
  }),
]);

export type UsageMonitorSourceInput = z.infer<typeof UsageMonitorSourceInputSchema>;

export interface PaseoUsageSourceAdapters {
  config: ConfigAdapters;
  credentials: CredentialAdapters;
  source: UsageSourceAdapters;
  now(): Date;
}

const SECRETS_FILE_NAME = "usage-limits.secrets.json";
const BALANCE_UNITS: Readonly<Record<UsageBalance["unit"], true>> = {
  usd: true,
  credits: true,
  requests: true,
  tokens: true,
};
const ACCOUNT_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function createDefaultAdapters(): PaseoUsageSourceAdapters {
  return {
    config: createNodeConfigAdapters(),
    credentials: createNodeCredentialAdapters(),
    source: createNodeSourceAdapters(),
    now: () => new Date(),
  };
}

function isPlaceholderSource(provider: UsageProvider): boolean {
  if (provider.source?.kind !== "http") return false;
  try {
    return new URL(provider.source.url).hostname === "example.invalid";
  } catch {
    return false;
  }
}

function readUserOverrides(adapters: ConfigAdapters): UsageProviderOverrides {
  const target = usageConfigPath(adapters);
  const read = adapters.readConfigFile(target);
  if (read.kind === "missing") return {};
  try {
    const document: unknown = JSON.parse(read.text);
    const parsed = UsageProviderOverridesSchema.safeParse(document);
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function formatHarness(source: UsageCredentialSource | undefined): string | undefined {
  if (source === undefined) return undefined;
  if (source.kind === "env") return "Environment";
  if (source.kind === "jsonFile" && source.file.endsWith(SECRETS_FILE_NAME)) {
    return "Usage Monitor";
  }
  const owner = source.refreshedBy;
  if (owner === undefined) return undefined;
  if (owner === "omp") return "OMP";
  if (owner === "opencode") return "OpenCode";
  if (owner === "claude") return "Claude Code";
  if (owner === "codex") return "Codex";
  return owner;
}

function detectHarness(probe: CredentialProbeResult): string | undefined {
  for (const source of Object.values(probe.resolvedSources)) {
    const harness = formatHarness(source);
    if (harness !== undefined) return harness;
  }
  if (probe.expiredSource !== null) {
    return formatHarness(probe.expiredSource.source);
  }
  return undefined;
}

function hasReadableFileSource(provider: UsageProvider, adapters: CredentialAdapters): boolean {
  if (provider.source?.kind !== "file") return false;
  for (const candidate of provider.source.files) {
    try {
      const expanded = expandPath(candidate, adapters);
      const text = adapters.readTextFile(expanded);
      if (text !== null && text.trim() !== "") return true;
    } catch (error) {
      if (!(error instanceof UsageInterpolationError)) throw error;
    }
  }
  return false;
}

function matchesSessionEnv(
  credentials: UsageProvider["credentials"],
  sessionEnv: Record<string, string>,
  hostAdapters: CredentialAdapters,
): boolean {
  const credentialNames = Object.keys(credentials);
  if (credentialNames.length === 0) return false;
  for (const chain of Object.values(credentials)) {
    let matched = false;
    for (const source of chain) {
      if (source.kind !== "env") continue;
      const hostValue = hostAdapters.env[source.variable]?.trim();
      const sessionValue = sessionEnv[source.variable]?.trim();
      if (hostValue && sessionValue === hostValue) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

function modelPrefix(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0) return undefined;
  return model.slice(0, slash).toLowerCase();
}

function shortWindowLabel(reading: UsageQuotaReading): string | undefined {
  const durationMs = reading.window?.durationMs ?? null;
  let suffix: string | undefined;
  if (durationMs === 18_000_000) suffix = "5h";
  else if (durationMs === 604_800_000) suffix = "wk";
  else if (durationMs === 86_400_000) suffix = "1d";
  else if (durationMs !== null && durationMs > 0 && durationMs % 3_600_000 === 0) {
    suffix = `${durationMs / 3_600_000}h`;
  } else if (reading.window?.label.toLowerCase() === "monthly") {
    suffix = "mo";
  }

  if (reading.group !== null) {
    return suffix === undefined ? reading.group : `${reading.group} ${suffix}`;
  }
  return suffix;
}

function quotaLabel(reading: UsageQuotaReading): string {
  if (reading.group !== null && !reading.label.startsWith(reading.group)) {
    return `${reading.group} · ${reading.label}`;
  }
  return reading.label;
}

function isBalanceUnit(unit: UsageUnit): unit is UsageBalance["unit"] {
  return unit in BALANCE_UNITS;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function mapQuotaReading(
  reading: UsageQuotaReading,
  summaryCount: number,
  windows: UsageWindow[],
  balances: UsageBalance[],
  details: UsageDetail[],
): number {
  if (reading.percent !== null || reading.window !== null) {
    const durationMs = reading.window?.durationMs ?? null;
    const durationSeconds =
      durationMs !== null && Number.isFinite(durationMs) && durationMs > 0
        ? Math.round(durationMs / 1000)
        : undefined;
    const window = windowFromUsedPct({
      id: reading.id,
      label: quotaLabel(reading),
      shortLabel: shortWindowLabel(reading),
      summary: summaryCount < 2,
      utilizationPct: reading.percent,
      durationSeconds,
      resetsAt: reading.window?.resetsAt ?? null,
      tone: toneFromUsedPct(reading.percent),
    });
    windows.push(window);
    return summaryCount + 1;
  }

  const hasAmount = reading.used !== null || reading.remaining !== null || reading.limit !== null;
  if (!hasAmount) return summaryCount;

  if (isBalanceUnit(reading.unit)) {
    const tone =
      reading.limit !== null && reading.limit > 0
        ? toneFromUsedPct(usedPctOf(reading.used, reading.limit))
        : balanceToneFromRemaining(reading.remaining);
    balances.push({
      id: reading.id,
      label: quotaLabel(reading),
      used: reading.used,
      remaining: reading.remaining,
      limit: reading.limit,
      unit: reading.unit,
      tone,
    });
    return summaryCount;
  }

  const label = quotaLabel(reading);
  const value =
    reading.used !== null && reading.limit !== null
      ? `${formatNumber(reading.used)} / ${formatNumber(reading.limit)} ${reading.unit}`
      : reading.used !== null
        ? `${formatNumber(reading.used)} ${reading.unit}`
        : `${formatNumber(reading.remaining ?? reading.limit ?? 0)} ${reading.unit}`;
  details.push({ id: reading.id, label, value });
  return summaryCount;
}

function mapBalanceReading(
  reading: UsageBalanceReading,
  balances: UsageBalance[],
  details: UsageDetail[],
): void {
  if (reading.remaining === null && reading.total === null && reading.percentRemaining === null) {
    return;
  }

  const label =
    reading.group !== null && !reading.label.startsWith(reading.group)
      ? `${reading.group} · ${reading.label}`
      : reading.label;

  const currency = reading.currency?.trim() ?? null;
  const nonUsdCurrency = currency !== null && currency !== "" && currency.toUpperCase() !== "USD";

  if (nonUsdCurrency || !isBalanceUnit(reading.unit)) {
    const unitLabel = currency && currency !== "" ? currency.toUpperCase() : reading.unit;
    const tone =
      reading.total !== null && reading.total > 0 && reading.remaining !== null
        ? toneFromUsedPct(usedPctOf(Math.max(0, reading.total - reading.remaining), reading.total))
        : balanceToneFromRemaining(reading.remaining);
    let value: string;
    if (reading.remaining !== null && reading.total !== null) {
      value = `${reading.remaining.toFixed(2)} ${unitLabel} / ${reading.total.toFixed(2)} ${unitLabel}`;
    } else if (reading.remaining !== null) {
      value = `${reading.remaining.toFixed(2)} ${unitLabel}`;
    } else if (reading.percentRemaining !== null) {
      value = `${formatNumber(reading.percentRemaining)}% remaining`;
    } else {
      return;
    }
    details.push({ id: reading.id, label, value, tone });
    return;
  }

  const used =
    reading.total !== null && reading.remaining !== null
      ? Math.max(0, reading.total - reading.remaining)
      : null;
  const tone =
    reading.total !== null && reading.total > 0
      ? toneFromUsedPct(usedPctOf(used, reading.total))
      : balanceToneFromRemaining(reading.remaining);

  const balance: UsageBalance = {
    id: reading.id,
    label,
    remaining: reading.remaining,
    unit: reading.unit,
    tone,
  };
  if (reading.total !== null) {
    balance.limit = reading.total;
    balance.used = used;
  }
  balances.push(balance);
}

function mapRateReading(reading: UsageRateReading, details: UsageDetail[]): void {
  const multiplierText = reading.multiplier === null ? "" : ` (${reading.multiplier}x)`;
  const tone: UsageDetail["tone"] =
    reading.multiplier !== null && reading.multiplier < 1 ? "ok" : "default";
  details.push({
    id: reading.id,
    label: reading.label,
    value: `${reading.state}${multiplierText}`,
    tone,
  });
  if (reading.detail !== null) {
    details.push({
      id: `${reading.id}_schedule`,
      label: "Schedule",
      value: reading.detail,
    });
  }
  if (reading.changesAt !== null) {
    details.push({
      id: `${reading.id}_changes_at`,
      label: "Next change",
      value: reading.changesAt,
    });
  }
}

export function projectReadingsToUsageReport(readings: readonly UsageReading[]): UsageReport {
  const windows: UsageWindow[] = [];
  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];
  let summaryCount = 0;

  for (const reading of readings) {
    switch (reading.kind) {
      case "quota":
        summaryCount = mapQuotaReading(reading, summaryCount, windows, balances, details);
        break;
      case "balance":
        mapBalanceReading(reading, balances, details);
        break;
      case "rate":
        mapRateReading(reading, details);
        break;
    }
  }

  if (windows.length === 0 && balances.length === 0 && details.length === 0) {
    return unavailable({
      kind: "no_quota",
      detail: "Provider returned no quota or balance figures.",
    });
  }

  return {
    status: "available",
    windows,
    ...(balances.length > 0 ? { balances } : {}),
    ...(details.length > 0 ? { details } : {}),
  };
}

function accountKey(prefix: "config" | "preset", id: string): string {
  const candidate = `${prefix}.${id}`;
  if (ACCOUNT_KEY_PATTERN.test(candidate)) return candidate;
  return `${prefix}.${id.replace(/[^A-Za-z0-9._-]/g, "_")}`.slice(0, 128);
}

function configEntryToAccount(
  entry: UsageProviderEntry,
  sourceLabel: string,
  alwaysLabel: boolean,
  adapters: CredentialAdapters,
): UsageAccount | null {
  const provider = entry.provider;
  if (provider === null || !provider.enabled || isPlaceholderSource(provider)) return null;
  const probe = probeCredentials(provider.credentials, adapters);
  const harness =
    detectHarness(probe) ?? (provider.source?.kind === "file" ? "Local file" : "Usage Monitor");
  const showLabel = alwaysLabel || provider.label !== sourceLabel;
  return {
    key: accountKey("config", entry.id),
    ...(showLabel ? { label: provider.label } : {}),
    harness,
    input: { origin: "config", providerId: entry.id },
  };
}

function resolvedRefreshedBy(
  credentials: UsageProvider["credentials"],
  resolved: (name: string) => UsageCredentialSource | undefined,
): string | undefined {
  for (const name of Object.keys(credentials)) {
    const source = resolved(name);
    if (source !== undefined && source.kind !== "env" && source.refreshedBy !== undefined) {
      return source.refreshedBy;
    }
  }
  return undefined;
}

async function fetchResolvedProvider(
  provider: UsageProvider,
  adapters: PaseoUsageSourceAdapters,
): Promise<UsageReport> {
  if (!provider.enabled) {
    return { status: "error", error: "Usage provider is disabled in usage-limits.json." };
  }
  if (isPlaceholderSource(provider)) {
    return unavailable({
      kind: "no_quota",
      detail: "This preset is a template without a configured endpoint URL.",
    });
  }

  if (Object.keys(provider.credentials).length > 0) {
    const probe = probeCredentials(provider.credentials, adapters.credentials);
    if (probe.status === "expired" && probe.expiredSource !== null) {
      const refreshedBy =
        probe.expiredSource.source.kind === "env"
          ? undefined
          : probe.expiredSource.source.refreshedBy;
      return unavailable({
        kind: "expired",
        expiresAt: probe.expiredSource.expiresAt,
        ...(refreshedBy ? { refreshedBy } : {}),
      });
    }
  }

  const now = adapters.now();
  const resolver = createCredentialResolver(provider.credentials, adapters.credentials);
  try {
    let document: unknown;
    if (requiresSourceDocument(provider.readings)) {
      if (!provider.source) {
        return {
          status: "error",
          error: "Usage provider reads from a response but declares no source.",
        };
      }
      const interpolated = interpolateSource(provider.source, (name) => resolver.resolve(name));
      document = await fetchSourceDocument(interpolated, adapters.source, adapters.credentials);
      if (provider.source.kind === "http") {
        throwIfVendorRefused(document, provider.source.failure);
      }
    }
    const readings = projectReadings({ readings: provider.readings, document, now });
    return projectReadingsToUsageReport(readings);
  } catch (error) {
    if (error instanceof UsageRateLimitedError) {
      return { status: "error", error: "Rate limited by the provider." };
    }
    if (error instanceof UsageVendorError) {
      const detail =
        [error.vendorMessage, error.hint]
          .filter((part): part is string => part !== null)
          .join(" — ") || error.message;
      return unavailable({ kind: "no_quota", detail: resolver.redact(detail) });
    }
    if (error instanceof UsageSourceError && (error.status === 401 || error.status === 403)) {
      const refreshedBy = resolvedRefreshedBy(provider.credentials, (name) =>
        resolver.resolvedSource(name),
      );
      return unavailable({
        kind: "rejected",
        status: error.status,
        ...(refreshedBy ? { refreshedBy } : {}),
      });
    }
    const message = error instanceof Error ? error.message : String(error);
    return { status: "error", error: resolver.redact(message) };
  }
}

function resolveProviderForInput(
  input: UsageMonitorSourceInput,
  allowedPresets: ReadonlySet<string> | null,
  adapters: PaseoUsageSourceAdapters,
): { provider: UsageProvider } | { error: string } {
  if (input.origin === "preset") {
    if (allowedPresets !== null && !allowedPresets.has(input.presetId)) {
      return { error: `Unexpected preset "${input.presetId}" for this usage source.` };
    }
    const preset = getUsagePreset(input.presetId);
    if (!preset) return { error: `Unknown usage preset "${input.presetId}".` };
    return { provider: preset };
  }

  const overrides = readUserOverrides(adapters.config);
  const entry = buildProviderRegistry(overrides).find((item) => item.id === input.providerId);
  if (!entry) {
    return { error: `Usage provider "${input.providerId}" is no longer in usage-limits.json.` };
  }
  if (!entry.provider) {
    return { error: entry.error ?? `Usage provider "${input.providerId}" is invalid.` };
  }
  return { provider: entry.provider };
}

function createPresetUsageSource(
  spec: NativePresetUsageSourceSpec,
  adapters: PaseoUsageSourceAdapters,
): UsageSourceRegistration {
  const claimedPresets = new Set([spec.presetId, ...(spec.claimPresetIds ?? [])]);
  const prefixSet = new Set(spec.modelPrefixes ?? []);

  return {
    id: spec.sourceId,
    label: spec.label,
    icon: spec.icon,
    input: UsageMonitorSourceInputSchema,
    async discover(scope: UsageScope): Promise<UsageAccount[]> {
      if (scope.kind === "session") {
        const prefix = modelPrefix(scope.model);
        const matches =
          (prefix !== undefined && prefixSet.has(prefix)) || prefixSet.has(scope.provider);
        if (!matches) return [];
        const preset = getUsagePreset(spec.presetId);
        if (!preset || !matchesSessionEnv(preset.credentials, scope.env, adapters.credentials)) {
          return [];
        }
        return [
          {
            key: accountKey("preset", spec.presetId),
            harness: "Environment",
            input: { origin: "preset", presetId: spec.presetId },
          },
        ];
      }

      const overrides = readUserOverrides(adapters.config);
      const entries = buildProviderRegistry(overrides);
      const matchingEntries = entries.filter((entry) => {
        const presetName = overrides[entry.id]?.preset;
        return presetName !== undefined && claimedPresets.has(presetName);
      });

      const configuredAccounts = matchingEntries
        .map((entry) =>
          configEntryToAccount(entry, spec.label, matchingEntries.length > 1, adapters.credentials),
        )
        .filter((account): account is UsageAccount => account !== null);

      if (configuredAccounts.length > 0 || !spec.autoDiscover) {
        return configuredAccounts;
      }

      const preset = getUsagePreset(spec.presetId);
      if (!preset || isPlaceholderSource(preset)) return [];

      if (preset.source?.kind === "file") {
        if (!hasReadableFileSource(preset, adapters.credentials)) return [];
        return [
          {
            key: accountKey("preset", spec.presetId),
            harness: "Claude Code",
            input: { origin: "preset", presetId: spec.presetId },
          },
        ];
      }

      if (Object.keys(preset.credentials).length === 0) return [];
      const probe = probeCredentials(preset.credentials, adapters.credentials);
      if (probe.status !== "resolved" && probe.status !== "expired") return [];

      const harness = detectHarness(probe);
      return [
        {
          key: accountKey("preset", spec.presetId),
          ...(harness ? { harness } : {}),
          input: { origin: "preset", presetId: spec.presetId },
        },
      ];
    },
    async fetch(rawInput: unknown): Promise<UsageReport> {
      const parsed = UsageMonitorSourceInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { status: "error", error: `Invalid input for usage source "${spec.sourceId}".` };
      }
      const resolved = resolveProviderForInput(parsed.data, claimedPresets, adapters);
      if ("error" in resolved) {
        return { status: "error", error: resolved.error };
      }
      return fetchResolvedProvider(resolved.provider, adapters);
    },
  };
}

function createCustomUsageSource(adapters: PaseoUsageSourceAdapters): UsageSourceRegistration {
  const label = "Custom Usage Provider";
  return {
    id: CUSTOM_USAGE_SOURCE_ID,
    label,
    icon: "assets/icons/custom.svg",
    input: UsageMonitorSourceInputSchema,
    async discover(scope: UsageScope): Promise<UsageAccount[]> {
      if (scope.kind !== "global") return [];
      const overrides = readUserOverrides(adapters.config);
      const entries = buildProviderRegistry(overrides);
      const accounts: UsageAccount[] = [];
      for (const entry of entries) {
        const presetName = overrides[entry.id]?.preset;
        if (
          presetName !== undefined &&
          (CLAIMED_PRESET_IDS.has(presetName) || OVERLAPPING_PASEO_BUILTIN_PRESETS.has(presetName))
        ) {
          continue;
        }
        const account = configEntryToAccount(entry, label, true, adapters.credentials);
        if (account !== null) accounts.push(account);
      }
      return accounts;
    },
    async fetch(rawInput: unknown): Promise<UsageReport> {
      const parsed = UsageMonitorSourceInputSchema.safeParse(rawInput);
      if (!parsed.success || parsed.data.origin !== "config") {
        return { status: "error", error: "Invalid input for custom usage source." };
      }
      const resolved = resolveProviderForInput(parsed.data, null, adapters);
      if ("error" in resolved) {
        return { status: "error", error: resolved.error };
      }
      return fetchResolvedProvider(resolved.provider, adapters);
    },
  };
}

/**
 * Registers usage-monitor's non-built-in presets plus user-configured custom
 * providers as official Paseo usage sources (`server.registerUsageSource`).
 */
export function createPaseoUsageSources(
  adapters: PaseoUsageSourceAdapters = createDefaultAdapters(),
): UsageSourceRegistration[] {
  return [
    ...NATIVE_PRESET_USAGE_SOURCE_SPECS.map((spec) => createPresetUsageSource(spec, adapters)),
    createCustomUsageSource(adapters),
  ];
}
