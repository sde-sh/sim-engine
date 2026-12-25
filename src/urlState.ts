import { sanitizeSimConfig } from "./engine.js";
import { cloneSimConfig, getPreset } from "./presets.js";
import type { PresetId, SimConfig } from "./types.js";

export const SIM_URL_VERSION = "1";

const VALID_PRESETS = new Set<PresetId>([
  "api-20k",
  "cache-stampede",
  "retry-storm",
  "queue-backlog",
  "multi-region-split-brain",
  "raft-quorum-partition",
]);

function parseQueryMap(query: string): Map<string, string> {
  const map = new Map<string, string>();
  const cleaned = query.startsWith("?") ? query.slice(1) : query;
  if (!cleaned) return map;

  for (const part of cleaned.split("&")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : "";
    try {
      const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      const val = decodeURIComponent(rawVal.replace(/\+/g, " "));
      map.set(key, val);
    } catch {
      // Skip malformed percent-encoding safely
    }
  }
  return map;
}

function parseNum(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return fallback;
}

/**
 * Encodes a SimConfig into a compact, versioned query string (`v=1&...`).
 * Pure ECMAScript (zero DOM or Node globals required).
 */
export function encodeSimState(
  rawConfig: SimConfig,
  options?: { embed?: boolean }
): string {
  const c = sanitizeSimConfig(rawConfig);
  const t = c.topology;
  const w = c.workload;
  const f = c.faults;

  const entries: Array<[string, string]> = [];
  if (options?.embed) {
    entries.push(["embed", "1"]);
  }
  entries.push(
    ["v", SIM_URL_VERSION],
    ["preset", c.presetId],
    ["seed", String(c.seed)],
    ["lb", t.lbMode],
    ["app", String(t.appServers)],
    ["ce", t.cacheEnabled ? "1" : "0"],
    ["cn", String(t.cacheNodes)],
    ["ttl", String(t.cacheTtlSec)],
    ["chr", String(t.cacheBaseHitRate)],
    ["skew", String(t.hotKeySkew)],
    ["dbc", String(t.primaryDbCapacityRps)],
    ["pool", String(t.dbConnPool)],
    ["rep", String(t.readReplicas)],
    ["qe", t.queueEnabled ? "1" : "0"],
    ["qw", String(t.queueWorkers)],
    ["rle", t.rateLimiterEnabled ? "1" : "0"],
    ["rl", String(t.rateLimitRps)],
    ["rps", String(w.incomingRps)],
    ["rw", String(w.readRatio)],
    ["spk", String(w.spikeMultiplier)],
    ["rtt", String(w.networkLatencyMs)],
    ["fc", f.cacheKilled ? "1" : "0"],
    ["fp", f.primaryDbKilled ? "1" : "0"],
    ["fr", f.replicaKilled ? "1" : "0"],
    ["dbs", String(f.dbSlowdownMultiplier)],
    ["rs", f.retryStormEnabled ? "1" : "0"]
  );

  return entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

/**
 * Decodes a query string (with or without leading `?`) into a strictly clamped SimConfig.
 * Supports bare `?preset=cache-stampede` deep links as well as full `?v=1&...` share URLs.
 * Never throws on NaN, negative, malformed, or adversarial parameters.
 */
export function decodeSimState(query: string): SimConfig {
  const params = parseQueryMap(query);
  const rawPreset = params.get("preset") as PresetId | undefined;
  const presetId: PresetId =
    rawPreset && VALID_PRESETS.has(rawPreset) ? rawPreset : "api-20k";
  const base = cloneSimConfig(getPreset(presetId).config);

  const rawLb = params.get("lb");

  return sanitizeSimConfig({
    presetId,
    seed: parseNum(params.get("seed"), base.seed),
    topology: {
      lbMode: rawLb === "l4" ? "l4" : rawLb === "l7" ? "l7" : base.topology.lbMode,
      appServers: parseNum(params.get("app"), base.topology.appServers),
      cacheEnabled: parseBool(params.get("ce"), base.topology.cacheEnabled),
      cacheNodes: parseNum(params.get("cn"), base.topology.cacheNodes),
      cacheTtlSec: parseNum(params.get("ttl"), base.topology.cacheTtlSec),
      cacheBaseHitRate: parseNum(params.get("chr"), base.topology.cacheBaseHitRate),
      hotKeySkew: parseNum(params.get("skew"), base.topology.hotKeySkew),
      primaryDbCapacityRps: parseNum(
        params.get("dbc"),
        base.topology.primaryDbCapacityRps
      ),
      dbConnPool: parseNum(params.get("pool"), base.topology.dbConnPool),
      readReplicas: parseNum(params.get("rep"), base.topology.readReplicas),
      queueEnabled: parseBool(params.get("qe"), base.topology.queueEnabled),
      queueWorkers: parseNum(params.get("qw"), base.topology.queueWorkers),
      rateLimiterEnabled: parseBool(params.get("rle"), base.topology.rateLimiterEnabled),
      rateLimitRps: parseNum(params.get("rl"), base.topology.rateLimitRps),
    },
    workload: {
      incomingRps: parseNum(params.get("rps"), base.workload.incomingRps),
      readRatio: parseNum(params.get("rw"), base.workload.readRatio),
      spikeMultiplier: parseNum(params.get("spk"), base.workload.spikeMultiplier),
      networkLatencyMs: parseNum(params.get("rtt"), base.workload.networkLatencyMs),
    },
    faults: {
      cacheKilled: parseBool(params.get("fc"), base.faults.cacheKilled),
      primaryDbKilled: parseBool(params.get("fp"), base.faults.primaryDbKilled),
      replicaKilled: parseBool(params.get("fr"), base.faults.replicaKilled),
      dbSlowdownMultiplier: parseNum(
        params.get("dbs"),
        base.faults.dbSlowdownMultiplier
      ),
      retryStormEnabled: parseBool(params.get("rs"), base.faults.retryStormEnabled),
    },
  });
}
