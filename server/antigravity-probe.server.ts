/**
 * Reads live Antigravity quota — the two shared pools (Gemini models, and the
 * third-party Claude/GPT pool) with their rolling 5-hour and weekly windows —
 * by invoking the official `agy` CLI:
 *
 *   agy -p /usage --output-format json
 *
 * This delegates authentication entirely to the user's installed `agy` CLI
 * sign-in instead of reading the OS keyring, scanning binaries for OAuth
 * secrets, or calling undocumented Google endpoints directly.
 *
 * Run directly to print the raw JSON on stdout, which is how a `command` source
 * would consume it:
 *
 *   node server/antigravity-probe.server.ts
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

export interface AntigravityQuotaBucket {
  id: string;
  label: string;
  group: string | null;
  usedPercent: number | null;
  resetsAt: string | null;
  durationMs: number | null;
}

export interface AntigravityQuota {
  source: string;
  fetchedAt: string;
  tier: string | null;
  buckets: AntigravityQuotaBucket[];
}

export class AntigravityProbeError extends Error {}

const AGY_USAGE_ARGS = ["-p", "/usage", "--output-format", "json"] as const;
const AGY_USAGE_SOURCE = "agy -p /usage --output-format json";
const AGY_USAGE_TIMEOUT_MS = 18_000;
const AGY_USAGE_MAX_BUFFER = 1024 * 1024;
const LOCATE_TIMEOUT_MS = 3_000;

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The buckets `agy -p /usage` reports, in a fixed order so a `readings` entry
 * can address one as `buckets[N]` and keep addressing the same window forever.
 * Every known bucket is always emitted, with null readings when the response
 * omits it, so an absent bucket never shifts the indexes.
 */
const KNOWN_BUCKETS = [
  { id: "gemini-5h", label: "Session", group: "Gemini Models", durationMs: FIVE_HOURS_MS },
  { id: "gemini-weekly", label: "Weekly", group: "Gemini Models", durationMs: SEVEN_DAYS_MS },
  { id: "3p-5h", label: "Session", group: "Claude and GPT models", durationMs: FIVE_HOURS_MS },
  { id: "3p-weekly", label: "Weekly", group: "Claude and GPT models", durationMs: SEVEN_DAYS_MS },
] as const;

const KNOWN_BUCKET_IDS = new Set<string>(KNOWN_BUCKETS.map((bucket) => bucket.id));

const agyUsageResponseSchema = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z
    .object({
      name: z.literal("usage"),
      data: z.object({
        groups: z.array(
          z.object({
            name: z.string(),
            buckets: z.array(
              z.object({
                id: z.string().min(1),
                name: z.string(),
                window: z.string(),
                remaining_fraction: z.number().min(0).max(1).nullish(),
                reset_time: z.string().nullish(),
                disabled: z.boolean().optional(),
              }),
            ),
          }),
        ),
      }),
    })
    .optional(),
});

type AgyBucket = NonNullable<
  z.infer<typeof agyUsageResponseSchema>["command"]
>["data"]["groups"][number]["buckets"][number];

export interface AntigravityProbeAdapters {
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  homeDir: string;
  exists(filePath: string): boolean;
  exec(
    command: string,
    args: readonly string[],
    options: {
      env: Readonly<Record<string, string | undefined>>;
      timeout: number;
      maxBuffer: number;
    },
  ): Promise<{ stdout: string; stderr: string }>;
  now(): Date;
}

export function createNodeAntigravityProbeAdapters(): AntigravityProbeAdapters {
  return {
    env: process.env,
    platform: process.platform,
    homeDir: homedir(),
    exists: existsSync,
    async exec(command, args, options) {
      const { stdout, stderr } = await execFileAsync(command, [...args], {
        env: options.env as NodeJS.ProcessEnv,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
      });
      return { stdout, stderr };
    },
    now: () => new Date(),
  };
}

// agy has no subscription quota to report when it signs in with an API key.
function isApiKeySignIn(message: string): boolean {
  return /GEMINI_API_KEY|api[ _-]?key/i.test(message);
}

// agy reports the Unix epoch as the reset time of a window nobody has used yet.
function parseResetTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed) || parsed <= 0) return null;
  return value;
}

function durationMsForWindow(window: string): number | null {
  switch (window.trim().toLowerCase()) {
    case "5h":
      return FIVE_HOURS_MS;
    case "weekly":
      return SEVEN_DAYS_MS;
    default:
      return null;
  }
}

function labelForWindow(name: string, window: string): string {
  const normalized = window.trim().toLowerCase();
  if (normalized === "5h") return "Session";
  if (normalized === "weekly") return "Weekly";
  return name.trim().replace(/(?:\s+Limit)?\s+Remaining$/i, "") || window.trim();
}

function usedPercentForBucket(bucket: AgyBucket): number | null {
  if (bucket.disabled || bucket.remaining_fraction == null) return null;
  if (!Number.isFinite(bucket.remaining_fraction)) return null;
  return Math.min(100, Math.max(0, (1 - bucket.remaining_fraction) * 100));
}

export async function locateAgyBinary(
  adapters: AntigravityProbeAdapters = createNodeAntigravityProbeAdapters(),
): Promise<string> {
  const override = adapters.env.ANTIGRAVITY_AGY_PATH;
  if (override !== undefined && override !== "" && adapters.exists(override)) {
    return override;
  }

  const candidates = [
    join(adapters.homeDir, ".local", "bin", "agy"),
    "/usr/local/bin/agy",
    "/opt/homebrew/bin/agy",
    join(
      adapters.env.LOCALAPPDATA ?? join(adapters.homeDir, "AppData", "Local"),
      "agy",
      "bin",
      "agy.exe",
    ),
    join(adapters.homeDir, ".local", "bin", "agy.exe"),
  ];
  for (const candidate of candidates) {
    if (adapters.exists(candidate)) return candidate;
  }

  try {
    const { stdout } = await adapters.exec(
      adapters.platform === "win32" ? "where" : "which",
      ["agy"],
      {
        env: adapters.env,
        timeout: LOCATE_TIMEOUT_MS,
        maxBuffer: 8192,
      },
    );
    const resolved = stdout.split(/\r?\n/)[0]?.trim();
    if (resolved !== undefined && resolved !== "" && adapters.exists(resolved)) {
      return resolved;
    }
  } catch {
    // Not on PATH either.
  }

  throw new AntigravityProbeError(
    "cannot find the `agy` binary; install Antigravity CLI or set ANTIGRAVITY_AGY_PATH",
  );
}

/**
 * Maps the `agy -p /usage --output-format json` payload onto the fixed bucket
 * list (plus any extra buckets `agy` reports). The CLI reports what is *left*;
 * the plugin reads what is *used*.
 */
export function mapAgyUsageResponse(
  document: unknown,
  fetchedAt: string,
  source: string = AGY_USAGE_SOURCE,
): AntigravityQuota {
  const parsed = agyUsageResponseSchema.safeParse(document);
  if (!parsed.success) {
    throw new AntigravityProbeError("`agy -p /usage` did not return valid usage JSON");
  }
  const data = parsed.data;
  if (data.status !== "SUCCESS") {
    const message = data.error || data.response || `agy usage returned ${data.status}`;
    if (isApiKeySignIn(message)) {
      throw new AntigravityProbeError(
        "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
      );
    }
    throw new AntigravityProbeError(message);
  }
  if (!data.command) {
    throw new AntigravityProbeError("`agy` did not return usage data");
  }

  const byId = new Map<string, { bucket: AgyBucket; group: string }>();
  const extraBuckets: AntigravityQuotaBucket[] = [];

  for (const group of data.command.data.groups) {
    const groupName = group.name.trim();
    for (const bucket of group.buckets) {
      if (byId.has(bucket.id)) continue;
      byId.set(bucket.id, { bucket, group: groupName });
      if (!KNOWN_BUCKET_IDS.has(bucket.id)) {
        extraBuckets.push({
          id: bucket.id,
          label: labelForWindow(bucket.name, bucket.window),
          group: groupName || null,
          usedPercent: usedPercentForBucket(bucket),
          resetsAt: bucket.disabled ? null : parseResetTime(bucket.reset_time),
          durationMs: durationMsForWindow(bucket.window),
        });
      }
    }
  }

  const buckets: AntigravityQuotaBucket[] = KNOWN_BUCKETS.map(
    ({ id, label, group, durationMs }) => {
      const found = byId.get(id);
      if (found === undefined) {
        return { id, label, group, usedPercent: null, resetsAt: null, durationMs };
      }
      const { bucket, group: groupName } = found;
      return {
        id,
        label,
        group: groupName || group,
        usedPercent: usedPercentForBucket(bucket),
        resetsAt: bucket.disabled ? null : parseResetTime(bucket.reset_time),
        durationMs: durationMsForWindow(bucket.window) ?? durationMs,
      };
    },
  );

  return {
    source,
    fetchedAt,
    tier: null,
    buckets: [...buckets, ...extraBuckets],
  };
}

export async function probeAntigravityQuota(
  adapters: AntigravityProbeAdapters = createNodeAntigravityProbeAdapters(),
): Promise<AntigravityQuota> {
  const binary = await locateAgyBinary(adapters);
  let stdout: string;
  try {
    const result = await adapters.exec(binary, AGY_USAGE_ARGS, {
      env: adapters.env,
      timeout: AGY_USAGE_TIMEOUT_MS,
      maxBuffer: AGY_USAGE_MAX_BUFFER,
    });
    stdout = result.stdout;
  } catch {
    throw new AntigravityProbeError(
      "Antigravity usage command failed or timed out. Check that `agy` is signed in.",
    );
  }

  let document: unknown;
  try {
    document = JSON.parse(stdout);
  } catch {
    throw new AntigravityProbeError("`agy -p /usage` did not return valid JSON");
  }

  return mapAgyUsageResponse(document, adapters.now().toISOString(), AGY_USAGE_SOURCE);
}

// ---------------------------------------------------------------------------
// Direct execution: a `command` source runs this and reads stdout
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  try {
    process.stdout.write(`${JSON.stringify(await probeAntigravityQuota(), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  (import.meta.url === `file://${process.argv[1]}` ||
    import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}`);

if (isDirectRun) {
  void main();
}
