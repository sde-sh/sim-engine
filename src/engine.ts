import { nextMulberry32 } from "./prng.js";
import { cloneSimConfig, getPreset, SIM_LIMITS } from "./presets.js";
import type {
  NodeHealthStatus,
  NodeSnapshot,
  PresetId,
  SimCarryState,
  SimConfig,
  SimMetrics,
  SimRuntimeState,
  SloEvaluation,
  SloTarget,
  TickSnapshot,
} from "./types.js";

const APP_NODE_CAPACITY_RPS = 2200;
const CACHE_NODE_CAPACITY_RPS = 35_000;
const REPLICA_CAPACITY_RPS = 5000;
const WORKER_DRAIN_RPS = 1400;
const MAX_QUEUE_RETENTION = 500_000;
const QUEUE_BACKPRESSURE_LIMIT = 150_000;
const MAX_HISTORY_TICKS = 40;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Smooth, strictly monotonically increasing M/M/1-inspired queuing delay curve.
 * Bounded at `maxDelayMs` so extreme saturation never produces Infinity or NaN.
 */
function queuingDelayMs(rho: number, serviceMs: number, maxDelayMs: number): number {
  const safeRho = Math.max(0, Number.isFinite(rho) ? rho : 10);
  if (safeRho <= 0.0001) return 0;
  if (safeRho <= 0.85) {
    return Math.min(maxDelayMs, serviceMs * (safeRho / (1 - safeRho)));
  }
  const baseAtKnee = serviceMs * (0.85 / 0.15);
  const excess = safeRho - 0.85;
  const slope = serviceMs * 42;
  const delay = baseAtKnee + excess * slope + excess * excess * serviceMs * 18;
  return Math.min(maxDelayMs, delay);
}

function healthStatus(
  enabled: boolean,
  killed: boolean,
  loadPct: number
): NodeHealthStatus {
  if (killed) return "down";
  if (!enabled) return "idle";
  if (loadPct >= 82) return "hot";
  if (loadPct >= 8) return "active";
  return "idle";
}

/**
 * Normalize & clamp any SimConfig into safe physical bounds.
 */
export function sanitizeSimConfig(input: SimConfig): SimConfig {
  const presetId: PresetId =
    input.presetId === "api-20k" ||
    input.presetId === "cache-stampede" ||
    input.presetId === "retry-storm" ||
    input.presetId === "queue-backlog" ||
    input.presetId === "multi-region-split-brain" ||
    input.presetId === "raft-quorum-partition"
      ? input.presetId
      : "api-20k";

  return {
    presetId,
    seed: Math.round(clamp(input.seed, SIM_LIMITS.seed.min, SIM_LIMITS.seed.max)),
    topology: {
      lbMode: input.topology.lbMode === "l4" ? "l4" : "l7",
      appServers: Math.round(
        clamp(input.topology.appServers, SIM_LIMITS.appServers.min, SIM_LIMITS.appServers.max)
      ),
      cacheEnabled: Boolean(input.topology.cacheEnabled),
      cacheNodes: Math.round(
        clamp(input.topology.cacheNodes, SIM_LIMITS.cacheNodes.min, SIM_LIMITS.cacheNodes.max)
      ),
      cacheTtlSec: Math.round(
        clamp(input.topology.cacheTtlSec, SIM_LIMITS.cacheTtlSec.min, SIM_LIMITS.cacheTtlSec.max)
      ),
      cacheBaseHitRate: round2(
        clamp(
          input.topology.cacheBaseHitRate,
          SIM_LIMITS.cacheBaseHitRate.min,
          SIM_LIMITS.cacheBaseHitRate.max
        )
      ),
      hotKeySkew: round2(
        clamp(input.topology.hotKeySkew, SIM_LIMITS.hotKeySkew.min, SIM_LIMITS.hotKeySkew.max)
      ),
      primaryDbCapacityRps: Math.round(
        clamp(
          input.topology.primaryDbCapacityRps,
          SIM_LIMITS.primaryDbCapacityRps.min,
          SIM_LIMITS.primaryDbCapacityRps.max
        )
      ),
      dbConnPool: Math.round(
        clamp(input.topology.dbConnPool, SIM_LIMITS.dbConnPool.min, SIM_LIMITS.dbConnPool.max)
      ),
      readReplicas: Math.round(
        clamp(
          input.topology.readReplicas,
          SIM_LIMITS.readReplicas.min,
          SIM_LIMITS.readReplicas.max
        )
      ),
      queueEnabled: Boolean(input.topology.queueEnabled),
      queueWorkers: Math.round(
        clamp(
          input.topology.queueWorkers,
          SIM_LIMITS.queueWorkers.min,
          SIM_LIMITS.queueWorkers.max
        )
      ),
      rateLimiterEnabled: Boolean(input.topology.rateLimiterEnabled),
      rateLimitRps: Math.round(
        clamp(
          input.topology.rateLimitRps,
          SIM_LIMITS.rateLimitRps.min,
          SIM_LIMITS.rateLimitRps.max
        )
      ),
    },
    workload: {
      incomingRps: Math.round(
        clamp(
          input.workload.incomingRps,
          SIM_LIMITS.incomingRps.min,
          SIM_LIMITS.incomingRps.max
        )
      ),
      readRatio: Math.round(
        clamp(input.workload.readRatio, SIM_LIMITS.readRatio.min, SIM_LIMITS.readRatio.max)
      ),
      spikeMultiplier: round2(
        clamp(
          input.workload.spikeMultiplier,
          SIM_LIMITS.spikeMultiplier.min,
          SIM_LIMITS.spikeMultiplier.max
        )
      ),
      networkLatencyMs: Math.round(
        clamp(
          input.workload.networkLatencyMs,
          SIM_LIMITS.networkLatencyMs.min,
          SIM_LIMITS.networkLatencyMs.max
        )
      ),
    },
    faults: {
      cacheKilled: Boolean(input.faults.cacheKilled),
      primaryDbKilled: Boolean(input.faults.primaryDbKilled),
      replicaKilled: Boolean(input.faults.replicaKilled),
      dbSlowdownMultiplier: round2(
        clamp(
          input.faults.dbSlowdownMultiplier,
          SIM_LIMITS.dbSlowdownMultiplier.min,
          SIM_LIMITS.dbSlowdownMultiplier.max
        )
      ),
      retryStormEnabled: Boolean(input.faults.retryStormEnabled),
    },
  };
}

/**
 * Strictly monotonic estimated monthly infrastructure cost ($/mo).
 */
export function calculateMonthlyCost(config: SimConfig): number {
  const t = sanitizeSimConfig(config).topology;
  const lbCost = t.lbMode === "l7" ? 95 : 45;
  const appCost = t.appServers * 140;
  const cacheCost = t.cacheEnabled ? t.cacheNodes * 180 : 0;
  const primaryDbCost = 180 + Math.round(t.primaryDbCapacityRps * 0.07);
  const replicaCost = t.readReplicas * 380;
  const queueCost = t.queueEnabled ? 120 + t.queueWorkers * 95 : 0;
  const rateLimitCost = t.rateLimiterEnabled ? 75 : 0;

  return (
    lbCost +
    appCost +
    cacheCost +
    primaryDbCost +
    replicaCost +
    queueCost +
    rateLimitCost
  );
}

interface InternalLoadPass {
  appUtilRaw: number;
  appSuccessRatio: number;
  appLatMs: number;
  cacheActive: boolean;
  effectiveHitRate: number;
  cacheLoadRaw: number;
  cacheSuccessRatio: number;
  cacheLatMs: number;
  cacheMemPct: number;
  cacheMissReadRps: number;
  healthyReplicas: number;
  replicaShare: number;
  replicaReadRps: number;
  primaryReadRps: number;
  primaryWriteRps: number;
  primaryLoadRaw: number;
  replicaLoadRaw: number;
  dbPressureRatio: number;
  primaryLatMs: number;
  replicaLatMs: number;
  connPoolRaw: number;
  connSuccessRatio: number;
  primarySuccessRatio: number;
  replicaSuccessRatio: number;
  nextQueueDepth: number;
  consumerLagSec: number;
  queueAcceptRatio: number;
  admittedSuccessProb: number;
}

function evaluateDownstreamPass(
  config: SimConfig,
  internalAppRps: number,
  prevQueueDepth: number
): InternalLoadPass {
  const { topology, workload, faults } = config;
  const readFrac = workload.readRatio / 100;
  const writeFrac = 1 - readFrac;

  // App tier
  const appCapacityRps = topology.appServers * APP_NODE_CAPACITY_RPS;
  const appUtilRaw = internalAppRps / Math.max(1, appCapacityRps);
  const appLatMs = 6 + queuingDelayMs(appUtilRaw, 6, 2200);
  const appSuccessRatio =
    appUtilRaw <= 1.0 ? 1.0 : clamp(1 / Math.pow(appUtilRaw, 1.15), 0.05, 1.0);

  const readRps = internalAppRps * readFrac;
  const writeRps = internalAppRps * writeFrac;

  // Cache tier (Redis/Valkey)
  const cacheActive = topology.cacheEnabled && !faults.cacheKilled;
  let effectiveHitRate = 0;
  let cacheLoadRaw = 0;
  let cacheSuccessRatio = 1;
  let cacheLatMs = 0;
  let cacheMemPct = 0;
  let cacheMissReadRps = readRps;

  if (cacheActive) {
    // Hot-key skew pins one shard, reducing horizontal cache scaling efficiency
    const effectiveNodes =
      1 + (topology.cacheNodes - 1) * (1 - 0.8 * topology.hotKeySkew);
    const cacheCapacityRps = Math.max(1, effectiveNodes * CACHE_NODE_CAPACITY_RPS);
    cacheLoadRaw = readRps / cacheCapacityRps;

    const ttlFactor = clamp(
      0.72 + 0.28 * (Math.log10(Math.max(5, topology.cacheTtlSec)) / Math.log10(300)),
      0.72,
      1.0
    );
    const overloadPenalty =
      cacheLoadRaw > 1.0 ? clamp(1 / Math.sqrt(cacheLoadRaw), 0.45, 1.0) : 1.0;
    const stampedeExpiryPenalty =
      topology.hotKeySkew > 0.45 && topology.cacheTtlSec < 90
        ? 1 - 0.14 * topology.hotKeySkew * (1 - topology.cacheTtlSec / 90)
        : 1.0;

    effectiveHitRate = clamp(
      topology.cacheBaseHitRate * ttlFactor * overloadPenalty * stampedeExpiryPenalty,
      0,
      0.98
    );
    cacheMissReadRps = readRps * (1 - effectiveHitRate);
    cacheSuccessRatio =
      cacheLoadRaw <= 1.0 ? 1.0 : clamp(1 / Math.pow(cacheLoadRaw, 1.05), 0.2, 1.0);
    cacheLatMs = 1.4 + queuingDelayMs(cacheLoadRaw, 1.4, 180);

    const workingSetLoad =
      (readRps / (topology.cacheNodes * 18_000)) * 65 +
      topology.hotKeySkew * 18 +
      (Math.log10(topology.cacheTtlSec) / Math.log10(3600)) * 16;
    cacheMemPct = clamp(workingSetLoad, 12, 100);
  } else if (topology.cacheEnabled && faults.cacheKilled) {
    // Cache crash with hot-key skew triggers thundering-herd miss amplification
    const stampedeMultiplier = 1 + topology.hotKeySkew * 0.65;
    cacheMissReadRps = readRps * stampedeMultiplier;
  }

  // Message Queue & Consumer Workers (async write buffering)
  let primaryWriteRps = writeRps;
  let nextQueueDepth = 0;
  let consumerLagSec = 0;
  let queueAcceptRatio = 1.0;

  if (topology.queueEnabled) {
    const effectiveDrainCap =
      (topology.queueWorkers * WORKER_DRAIN_RPS) /
      Math.sqrt(faults.dbSlowdownMultiplier);
    const availableWork = prevQueueDepth + writeRps;
    const drainedWrites = faults.primaryDbKilled
      ? 0
      : Math.min(availableWork, effectiveDrainCap);
    nextQueueDepth = clamp(availableWork - drainedWrites, 0, MAX_QUEUE_RETENTION);
    const lagRate = Math.max(1, drainedWrites > 0 ? drainedWrites : effectiveDrainCap);
    consumerLagSec = nextQueueDepth > 0 ? round2(nextQueueDepth / lagRate) : 0;
    primaryWriteRps = drainedWrites;

    if (nextQueueDepth > QUEUE_BACKPRESSURE_LIMIT) {
      const overflowFrac =
        (nextQueueDepth - QUEUE_BACKPRESSURE_LIMIT) /
        (MAX_QUEUE_RETENTION - QUEUE_BACKPRESSURE_LIMIT);
      queueAcceptRatio = clamp(1 - overflowFrac * 0.85, 0.1, 1.0);
    }
  }

  // Primary DB & Read Replicas
  const healthyReplicas = Math.max(
    0,
    topology.readReplicas - (faults.replicaKilled ? 1 : 0)
  );
  const lbReadBonus = topology.lbMode === "l7" ? 0.3 : 0.4;
  const replicaShare =
    healthyReplicas > 0 ? healthyReplicas / (healthyReplicas + lbReadBonus) : 0;

  const replicaReadRps = cacheMissReadRps * replicaShare;
  const primaryReadRps = cacheMissReadRps - replicaReadRps;

  const effectivePrimaryCap = faults.primaryDbKilled
    ? 0
    : topology.primaryDbCapacityRps / faults.dbSlowdownMultiplier;
  const replicaSlowdown = 1 + (faults.dbSlowdownMultiplier - 1) * 0.7;
  const effectiveReplicaCap = (healthyReplicas * REPLICA_CAPACITY_RPS) / replicaSlowdown;

  // Writes carry 1.5x query weight (WAL + index updates)
  const primaryDbUnits = primaryReadRps + primaryWriteRps * 1.5;
  const primaryLoadRaw = faults.primaryDbKilled
    ? primaryDbUnits > 0
      ? 4.0
      : 0
    : primaryDbUnits / Math.max(1, effectivePrimaryCap);

  const replicaLoadRaw =
    healthyReplicas > 0 ? replicaReadRps / Math.max(1, effectiveReplicaCap) : 0;

  const totalDbDemand = primaryDbUnits + replicaReadRps;
  const totalDbCap = effectivePrimaryCap + effectiveReplicaCap;
  const clusterLoadRaw =
    totalDbCap > 0 ? totalDbDemand / totalDbCap : totalDbDemand > 0 ? 4.0 : 0;
  const dbPressureRatio = Math.max(primaryLoadRaw, clusterLoadRaw);

  const dbBaseMs = 8 * faults.dbSlowdownMultiplier;
  const primaryLatMs = faults.primaryDbKilled
    ? 2500
    : dbBaseMs + queuingDelayMs(primaryLoadRaw, dbBaseMs, 2400);
  const replicaLatMs =
    healthyReplicas > 0
      ? dbBaseMs * 0.85 + queuingDelayMs(replicaLoadRaw, dbBaseMs * 0.85, 2200)
      : primaryLatMs;

  // Connection pool pressure via Little's Law: L = lambda * W
  const syncPrimaryRps = primaryReadRps + primaryWriteRps;
  const activeConns =
    syncPrimaryRps * (Math.min(primaryLatMs, 1600) / 1000) +
    replicaReadRps * (Math.min(replicaLatMs, 1600) / 1000) * 0.35;
  const connPoolRaw = faults.primaryDbKilled
    ? syncPrimaryRps > 0
      ? 2.5
      : 0
    : activeConns / Math.max(1, topology.dbConnPool);

  const connSuccessRatio =
    connPoolRaw <= 1.0 ? 1.0 : clamp(1 / Math.pow(connPoolRaw, 1.15), 0.05, 1.0);
  const primarySuccessRatio = faults.primaryDbKilled
    ? 0
    : primaryLoadRaw <= 1.0
      ? 1.0
      : clamp(1 / Math.pow(primaryLoadRaw, 1.15), 0.05, 1.0);
  const replicaSuccessRatio =
    healthyReplicas === 0
      ? 0
      : replicaLoadRaw <= 1.0
        ? 1.0
        : clamp(1 / Math.pow(replicaLoadRaw, 1.15), 0.05, 1.0);

  // Path success probability for admitted requests
  const readHitSuccess = appSuccessRatio * cacheSuccessRatio;
  const readMissReplicaSuccess = appSuccessRatio * replicaSuccessRatio * connSuccessRatio;
  const readMissPrimarySuccess = appSuccessRatio * primarySuccessRatio * connSuccessRatio;
  const readMissSuccess =
    healthyReplicas > 0
      ? replicaShare * readMissReplicaSuccess + (1 - replicaShare) * readMissPrimarySuccess
      : readMissPrimarySuccess;

  const readSuccessProb =
    effectiveHitRate * readHitSuccess + (1 - effectiveHitRate) * readMissSuccess;

  const writeSuccessProb = topology.queueEnabled
    ? appSuccessRatio * queueAcceptRatio
    : appSuccessRatio * primarySuccessRatio * connSuccessRatio;

  const admittedSuccessProb = clamp(
    readFrac * readSuccessProb + writeFrac * writeSuccessProb,
    0,
    1
  );

  return {
    appUtilRaw,
    appSuccessRatio,
    appLatMs,
    cacheActive,
    effectiveHitRate,
    cacheLoadRaw,
    cacheSuccessRatio,
    cacheLatMs,
    cacheMemPct,
    cacheMissReadRps,
    healthyReplicas,
    replicaShare,
    replicaReadRps,
    primaryReadRps,
    primaryWriteRps,
    primaryLoadRaw,
    replicaLoadRaw,
    dbPressureRatio,
    primaryLatMs,
    replicaLatMs,
    connPoolRaw,
    connSuccessRatio,
    primarySuccessRatio,
    replicaSuccessRatio,
    nextQueueDepth,
    consumerLagSec,
    queueAcceptRatio,
    admittedSuccessProb,
  };
}

export function evaluateSlos(metrics: SimMetrics, slos: SloTarget[]): SloEvaluation[] {
  return slos.map((target) => {
    const actual = metrics[target.metric];
    let passed = false;
    if (target.operator === ">=") passed = actual >= target.threshold;
    else if (target.operator === "<=") passed = actual <= target.threshold;
    else passed = actual < target.threshold;
    return { target, actual, passed };
  });
}

function summarizeBottleneck(config: SimConfig, metrics: SimMetrics): string {
  if (config.faults.primaryDbKilled) {
    return "Primary DB is DOWN — synchronous writes and uncached primary reads are failing.";
  }
  if (config.topology.cacheEnabled && config.faults.cacheKilled && config.workload.readRatio >= 40) {
    return "Cache cluster is DOWN — uncached read stampede is hammering Primary DB.";
  }
  if (config.faults.retryStormEnabled && metrics.retryAmplification > 1.15) {
    return `Cascading retry storm active (${metrics.retryAmplification.toFixed(2)}× internal load amplification) saturating downstream pools.`;
  }
  if (metrics.dbConnPoolPct >= 90) {
    return "DB connection pool saturated (Little's Law: high query latency × RPS exhausting connections).";
  }
  if (metrics.dbLoadPct >= 88) {
    return "Database tier saturated — offload reads via Redis Cache / Read Replicas or buffer writes via Queue.";
  }
  if (metrics.appCpuPct >= 88) {
    return "App Server pool CPU saturated — scale App instances or enable Edge Rate Limiter.";
  }
  if (metrics.consumerLagSec >= 5) {
    return `Message Queue backlog growing (${Math.round(metrics.queueDepth).toLocaleString()} queued, ${metrics.consumerLagSec.toFixed(1)}s lag) — add Consumer Workers or throttle spikes.`;
  }
  if (metrics.rateLimitedRps > 0 && metrics.availabilityPct < 99) {
    return `Edge Rate Limiter is shedding ${metrics.rateLimitedRps.toLocaleString()} req/s (429) to protect admitted p99 latency (${Math.round(metrics.p99Ms)}ms).`;
  }
  return "System operating within healthy capacity margins across all tiers.";
}

/**
 * Pure single-tick advancement. Identical (config, carry) -> bit-identical output.
 */
export function stepSimulation(
  rawConfig: SimConfig,
  carry: SimCarryState
): { nextCarry: SimCarryState; snapshot: TickSnapshot } {
  const config = sanitizeSimConfig(rawConfig);
  const { topology, workload, faults } = config;
  const preset = getPreset(config.presetId);

  const prngStep = nextMulberry32(carry.prngState);
  // Multiplicative repeatable sampling jitter (±1.5%), identical across configs sharing the same seed & tick
  const jitterFactor = 1 + (prngStep.value - 0.5) * 0.03;

  const clientIncomingRps = Math.max(
    1,
    Math.round(workload.incomingRps * workload.spikeMultiplier)
  );
  const admittedClientRps = topology.rateLimiterEnabled
    ? Math.min(clientIncomingRps, topology.rateLimitRps)
    : clientIncomingRps;
  const rateLimitedRps = clientIncomingRps - admittedClientRps;

  // Pass 1: estimate base downstream failure fraction for retry-storm amplification
  const basePass = evaluateDownstreamPass(config, admittedClientRps, carry.queueDepth);
  const baseFailFrac = 1 - basePass.admittedSuccessProb;

  const retryAmplification = faults.retryStormEnabled
    ? round2(
        1 +
          Math.min(
            2.2,
            (carry.prevDownstreamFailFrac * 0.55 + baseFailFrac * 0.45) * 3.0
          )
      )
    : 1.0;

  const internalAppRps = Math.round(admittedClientRps * retryAmplification);
  const pass =
    retryAmplification > 1.001
      ? evaluateDownstreamPass(config, internalAppRps, carry.queueDepth)
      : basePass;

  // Exact integer client request conservation: throughputRps + failedRps === clientIncomingRps
  const throughputRps = Math.round(admittedClientRps * pass.admittedSuccessProb);
  const downstreamFailedRps = admittedClientRps - throughputRps;
  const failedRps = rateLimitedRps + downstreamFailedRps;

  const availabilityPct = round2((throughputRps / clientIncomingRps) * 100);
  const errorRatePct = round2(100 - availabilityPct);

  // Split downstream failures into timeouts (congestion/pool) vs 5xx (down node/overload)
  const timeoutShare = faults.primaryDbKilled
    ? 0.25
    : clamp(
        (pass.connPoolRaw > 0.9 ? 0.55 : 0.25) +
          (faults.dbSlowdownMultiplier > 1 ? 0.25 : 0),
        0.15,
        0.85
      );
  const timeoutErrorRps = Math.round(downstreamFailedRps * timeoutShare);
  const serverErrorRps = downstreamFailedRps - timeoutErrorRps;

  // Latency distribution of admitted traffic (separate constant network RTT from queuing server time)
  const lbBaseMs = topology.lbMode === "l7" ? 2.8 : 1.1;
  const readFrac = workload.readRatio / 100;
  const writeFrac = 1 - readFrac;

  const baseServerMs = lbBaseMs + pass.appLatMs;
  const readHitServerMs = baseServerMs + pass.cacheLatMs;
  const readMissDbMs =
    pass.healthyReplicas > 0
      ? pass.replicaShare * pass.replicaLatMs + (1 - pass.replicaShare) * pass.primaryLatMs
      : pass.primaryLatMs;
  const readMissServerMs =
    baseServerMs + (pass.cacheActive ? pass.cacheLatMs : 0) + readMissDbMs;
  const writeServerMs = baseServerMs + (topology.queueEnabled ? 4.5 : pass.primaryLatMs);
  const connWaitMs =
    pass.connPoolRaw > 0.65 ? queuingDelayMs(pass.connPoolRaw, 18, 1800) : 0;

  const meanServerMs =
    readFrac *
      (pass.effectiveHitRate * readHitServerMs +
        (1 - pass.effectiveHitRate) * (readMissServerMs + connWaitMs)) +
    writeFrac * (writeServerMs + (topology.queueEnabled ? 0 : connWaitMs));

  const maxUtil = Math.max(
    pass.appUtilRaw,
    pass.primaryLoadRaw,
    pass.replicaLoadRaw,
    pass.connPoolRaw
  );
  const p50Ms = round1(
    clamp((workload.networkLatencyMs + meanServerMs * 0.85) * jitterFactor, 1, 5000)
  );
  const tailSpread95 = 1.38 + Math.min(2.2, maxUtil * 0.8);
  const tailSpread99 = 1.9 + Math.min(4.0, maxUtil * 1.55);
  const p95Ms = round1(
    clamp(
      Math.max(
        p50Ms * 1.12,
        (workload.networkLatencyMs * 1.2 + meanServerMs * tailSpread95) * jitterFactor
      ),
      p50Ms,
      8000
    )
  );
  const p99Ms = round1(
    clamp(
      Math.max(
        p95Ms * 1.1,
        (workload.networkLatencyMs * 1.45 + meanServerMs * tailSpread99) * jitterFactor
      ),
      p95Ms,
      10_000
    )
  );

  // Resource utilizations & DB load
  const appCpuPct = round1(clamp(pass.appUtilRaw * 100, 0, 100));
  const primaryLoadPct = faults.primaryDbKilled
    ? 0
    : round1(clamp(pass.primaryLoadRaw * 100, 0, 100));
  const replicaLoadPct =
    pass.healthyReplicas > 0 ? round1(clamp(pass.replicaLoadRaw * 100, 0, 100)) : 0;
  const dbLoadPct = faults.primaryDbKilled
    ? 100
    : round1(clamp(pass.dbPressureRatio * 100, 0, 100));
  const dbConnPoolPct = round1(clamp(pass.connPoolRaw * 100, 0, 100));
  const cacheMemPct = round1(pass.cacheMemPct);
  const cacheHitRatePct = round1(pass.effectiveHitRate * 100);

  const networkCapRps = topology.appServers * 6500 + 25_000;
  const networkPressurePct = round1(
    clamp(((clientIncomingRps + internalAppRps * 0.45) / networkCapRps) * 100, 1, 100)
  );

  const monthlyCostUsd = calculateMonthlyCost(config);

  const metrics: SimMetrics = {
    clientIncomingRps,
    admittedClientRps,
    internalAppRps,
    throughputRps,
    failedRps,
    rateLimitedRps,
    timeoutErrorRps,
    serverErrorRps,
    p50Ms,
    p95Ms,
    p99Ms,
    availabilityPct,
    errorRatePct,
    queueDepth: Math.round(pass.nextQueueDepth),
    consumerLagSec: pass.consumerLagSec,
    dbLoadPct,
    dbPressureRatio: round2(pass.dbPressureRatio),
    primaryLoadPct,
    replicaLoadPct,
    dbConnPoolPct,
    appCpuPct,
    cacheMemPct,
    cacheHitRatePct,
    networkPressurePct,
    monthlyCostUsd,
    retryAmplification,
  };

  const edgeUtilPct = round1(
    clamp(
      topology.rateLimiterEnabled
        ? (clientIncomingRps / Math.max(1, topology.rateLimitRps)) * 75
        : (clientIncomingRps / 200_000) * 100,
      5,
      100
    )
  );

  const queueLoadPct = topology.queueEnabled
    ? round1(clamp((pass.nextQueueDepth / 25_000) * 100 + (pass.consumerLagSec > 1 ? 35 : 10), 0, 100))
    : 0;

  const nodes: NodeSnapshot[] = [
    {
      id: "clients",
      label: "Client Traffic",
      sublabel: `${workload.readRatio}% R / ${100 - workload.readRatio}% W · ${workload.spikeMultiplier}×`,
      status: workload.spikeMultiplier >= 2 ? "hot" : "active",
      loadPct: round1(clamp((clientIncomingRps / 60_000) * 100, 5, 100)),
      rps: clientIncomingRps,
      enabled: true,
      killed: false,
    },
    {
      id: "edge",
      label: `${topology.lbMode.toUpperCase()} LB${topology.rateLimiterEnabled ? " + Rate Limit" : ""}`,
      sublabel: topology.rateLimiterEnabled
        ? `Cap ${(topology.rateLimitRps / 1000).toFixed(1)}k/s (${rateLimitedRps.toLocaleString()} 429s)`
        : `${topology.lbMode.toUpperCase()} routing · No cap`,
      status: rateLimitedRps > clientIncomingRps * 0.15 ? "hot" : "active",
      loadPct: edgeUtilPct,
      rps: admittedClientRps,
      enabled: true,
      killed: false,
    },
    {
      id: "app",
      label: `App Pool (${topology.appServers}×)`,
      sublabel: `CPU ${appCpuPct.toFixed(0)}% · ${Math.round(pass.appLatMs)}ms`,
      status: healthStatus(true, false, appCpuPct),
      loadPct: appCpuPct,
      rps: internalAppRps,
      enabled: true,
      killed: false,
    },
    {
      id: "cache",
      label: `Redis Cache (${topology.cacheNodes}×)`,
      sublabel: faults.cacheKilled
        ? "CRASHED · Stampede!"
        : topology.cacheEnabled
          ? `${cacheHitRatePct.toFixed(0)}% hit · TTL ${topology.cacheTtlSec}s`
          : "Disabled (bypassed)",
      status: healthStatus(
        topology.cacheEnabled,
        topology.cacheEnabled && faults.cacheKilled,
        pass.cacheActive ? round1(clamp(pass.cacheLoadRaw * 100, 0, 100)) : 0
      ),
      loadPct: pass.cacheActive ? round1(clamp(pass.cacheLoadRaw * 100, 0, 100)) : 0,
      rps: pass.cacheActive ? Math.round(internalAppRps * readFrac) : 0,
      enabled: topology.cacheEnabled,
      killed: topology.cacheEnabled && faults.cacheKilled,
    },
    {
      id: "queue",
      label: `Queue (${topology.queueWorkers}w)`,
      sublabel: topology.queueEnabled
        ? `Depth ${Math.round(pass.nextQueueDepth).toLocaleString()} · Lag ${pass.consumerLagSec.toFixed(1)}s`
        : "Disabled (sync writes)",
      status: healthStatus(topology.queueEnabled, false, queueLoadPct),
      loadPct: queueLoadPct,
      rps: topology.queueEnabled ? Math.round(internalAppRps * writeFrac) : 0,
      enabled: topology.queueEnabled,
      killed: false,
    },
    {
      id: "primary-db",
      label: "Primary DB",
      sublabel: faults.primaryDbKilled
        ? "CRASHED · Outage!"
        : `Load ${primaryLoadPct.toFixed(0)}% · Pool ${dbConnPoolPct.toFixed(0)}%`,
      status: healthStatus(true, faults.primaryDbKilled, Math.max(primaryLoadPct, dbConnPoolPct)),
      loadPct: faults.primaryDbKilled ? 0 : Math.max(primaryLoadPct, dbConnPoolPct),
      rps: Math.round(pass.primaryReadRps + pass.primaryWriteRps),
      enabled: true,
      killed: faults.primaryDbKilled,
    },
    {
      id: "replicas",
      label: `Replicas (${pass.healthyReplicas}/${topology.readReplicas})`,
      sublabel:
        topology.readReplicas === 0
          ? "0 replicas provisioned"
          : faults.replicaKilled
            ? `1 down · Load ${replicaLoadPct.toFixed(0)}%`
            : `Read load ${replicaLoadPct.toFixed(0)}%`,
      status:
        topology.readReplicas === 0
          ? "idle"
          : pass.healthyReplicas === 0
            ? "down"
            : healthStatus(true, false, replicaLoadPct),
      loadPct: replicaLoadPct,
      rps: Math.round(pass.replicaReadRps),
      enabled: topology.readReplicas > 0,
      killed: topology.readReplicas > 0 && faults.replicaKilled && pass.healthyReplicas === 0,
    },
  ];

  const slos = evaluateSlos(metrics, preset.slos);
  const allSlosPassing = slos.every((s) => s.passed);
  const bottleneckSummary = summarizeBottleneck(config, metrics);

  const nextTick = carry.tick + 1;
  const nextCarry: SimCarryState = {
    tick: nextTick,
    prngState: prngStep.nextState,
    queueDepth: pass.nextQueueDepth,
    prevDownstreamFailFrac: clamp(
      admittedClientRps > 0 ? downstreamFailedRps / admittedClientRps : 0,
      0,
      1
    ),
  };

  return {
    nextCarry,
    snapshot: {
      tick: nextTick,
      metrics,
      nodes,
      slos,
      allSlosPassing,
      bottleneckSummary,
    },
  };
}

export function createSimulation(config: SimConfig, warmupTicks = 6): SimRuntimeState {
  const sanitized = sanitizeSimConfig(config);
  let carry: SimCarryState = {
    tick: 0,
    prngState: sanitized.seed | 0,
    queueDepth: 0,
    prevDownstreamFailFrac: 0,
  };
  const history: TickSnapshot[] = [];
  const count = Math.max(1, Math.min(60, Math.round(warmupTicks)));
  let latest!: TickSnapshot;

  for (let i = 0; i < count; i++) {
    const res = stepSimulation(sanitized, carry);
    carry = res.nextCarry;
    latest = res.snapshot;
    history.push(latest);
  }

  return {
    config: cloneSimConfig(sanitized),
    carry,
    latest,
    history: history.slice(-MAX_HISTORY_TICKS),
  };
}

export function advanceSimulation(
  state: SimRuntimeState,
  configOverride?: SimConfig
): SimRuntimeState {
  const nextConfig = sanitizeSimConfig(configOverride ?? state.config);
  const res = stepSimulation(nextConfig, state.carry);
  const nextHistory = [...state.history, res.snapshot].slice(-MAX_HISTORY_TICKS);
  return {
    config: cloneSimConfig(nextConfig),
    carry: res.nextCarry,
    latest: res.snapshot,
    history: nextHistory,
  };
}

export function runTicks(config: SimConfig, ticks: number): TickSnapshot[] {
  const sanitized = sanitizeSimConfig(config);
  let carry: SimCarryState = {
    tick: 0,
    prngState: sanitized.seed | 0,
    queueDepth: 0,
    prevDownstreamFailFrac: 0,
  };
  const out: TickSnapshot[] = [];
  const count = Math.max(1, Math.round(ticks));
  for (let i = 0; i < count; i++) {
    const res = stepSimulation(sanitized, carry);
    carry = res.nextCarry;
    out.push(res.snapshot);
  }
  return out;
}

export function formatMarkdownBrief(
  config: SimConfig,
  snapshot: TickSnapshot,
  shareUrl: string
): string {
  const preset = getPreset(config.presetId);
  const { topology: t, workload: w, faults: f } = config;
  const m = snapshot.metrics;

  const activeFaults = [
    f.cacheKilled ? "Cache Killed" : null,
    f.primaryDbKilled ? "Primary DB Killed" : null,
    f.replicaKilled ? "Replica Killed" : null,
    f.dbSlowdownMultiplier > 1 ? `DB Slowdown ${f.dbSlowdownMultiplier}×` : null,
    f.retryStormEnabled ? "Cascading Retry Storm" : null,
  ].filter(Boolean);

  const sloLines = snapshot.slos
    .map(
      (s) =>
        `- ${s.passed ? "PASS" : "FAIL"} **${s.target.label}** (actual: \`${s.actual}${s.target.unit}\`)`
    )
    .join("\n");

  return [
    `### sde.sh Distributed Systems Architecture Brief — ${preset.title}`,
    "",
    `**Status:** ${snapshot.allSlosPassing ? "All SLOs Passing" : "SLO Violation Active"} · ${snapshot.bottleneckSummary}`,
    "",
    "| Metric | Value |",
    "| :--- | :--- |",
    `| Throughput | ${m.throughputRps.toLocaleString()} / ${m.clientIncomingRps.toLocaleString()} req/s |`,
    `| Latency (p50 / p95 / p99) | ${m.p50Ms} ms / ${m.p95Ms} ms / ${m.p99Ms} ms |`,
    `| Availability / Error Rate | ${m.availabilityPct.toFixed(2)}% / ${m.errorRatePct.toFixed(2)}% |`,
    `| Queue Depth / Consumer Lag | ${m.queueDepth.toLocaleString()} msgs / ${m.consumerLagSec.toFixed(1)}s |`,
    `| DB Load / Conn Pool | ${m.dbLoadPct.toFixed(1)}% / ${m.dbConnPoolPct.toFixed(1)}% |`,
    `| Resource Utilization | App CPU ${m.appCpuPct.toFixed(0)}% · Cache Mem ${m.cacheMemPct.toFixed(0)}% · Net ${m.networkPressurePct.toFixed(0)}% |`,
    `| Est. Monthly Infra Cost | $${m.monthlyCostUsd.toLocaleString()}/mo |`,
    "",
    "**Topology:** " +
      `${t.lbMode.toUpperCase()} LB, ${t.appServers}× App, ` +
      `${t.cacheEnabled ? `Redis ${t.cacheNodes}× (TTL ${t.cacheTtlSec}s, skew ${Math.round(t.hotKeySkew * 100)}%)` : "Cache OFF"}, ` +
      `Primary DB (${t.primaryDbCapacityRps.toLocaleString()} RPS, pool ${t.dbConnPool}), ` +
      `${t.readReplicas}× Replicas, ` +
      `${t.queueEnabled ? `Queue (${t.queueWorkers} workers)` : "Queue OFF"}, ` +
      `${t.rateLimiterEnabled ? `Rate Limit (${t.rateLimitRps.toLocaleString()} RPS)` : "Rate Limit OFF"}.`,
    `**Workload:** ${w.incomingRps.toLocaleString()} base RPS × ${w.spikeMultiplier}× spike (${w.readRatio}% reads / ${100 - w.readRatio}% writes, ${w.networkLatencyMs}ms RTT).`,
    `**Faults:** ${activeFaults.length ? activeFaults.join(", ") : "None"}.`,
    "",
    "**SLO Targets:**",
    sloLines,
    "",
    `> Reproduce live: ${shareUrl}`,
  ].join("\n");
}
