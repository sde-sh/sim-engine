export type PresetId =
  | "api-20k"
  | "cache-stampede"
  | "retry-storm"
  | "queue-backlog"
  | "multi-region-split-brain"
  | "raft-quorum-partition";

export type LoadBalancerMode = "l4" | "l7";

export type NodeHealthStatus = "idle" | "active" | "hot" | "down";

export interface SimTopology {
  lbMode: LoadBalancerMode;
  /** Number of stateless app server instances (1..24) */
  appServers: number;
  cacheEnabled: boolean;
  /** Redis/Valkey cache shard nodes (1..8) */
  cacheNodes: number;
  /** Cache entry TTL in seconds (5..3600) */
  cacheTtlSec: number;
  /** Baseline cache hit ratio before skew/TTL adjustments (0.50..0.98) */
  cacheBaseHitRate: number;
  /** Zipfian hot-key skew factor (0..1) */
  hotKeySkew: number;
  /** Primary database nominal query capacity in read-equivalent RPS (2000..25000) */
  primaryDbCapacityRps: number;
  /** Database connection pool size (50..1000) */
  dbConnPool: number;
  /** Number of read replicas (0..8) */
  readReplicas: number;
  /** Async write decoupling queue */
  queueEnabled: boolean;
  /** Consumer workers draining queue into Primary DB (1..24) */
  queueWorkers: number;
  /** Edge rate limiter / circuit breaker */
  rateLimiterEnabled: boolean;
  /** Edge rate limit ceiling in RPS (1000..60000) */
  rateLimitRps: number;
}

export interface SimWorkload {
  /** Base incoming client RPS before spike multiplier (500..50000) */
  incomingRps: number;
  /** Percentage of requests that are reads (0..100) */
  readRatio: number;
  /** Active traffic spike multiplier (1..4) */
  spikeMultiplier: number;
  /** Baseline client-to-region network RTT in ms (1..150) */
  networkLatencyMs: number;
}

export interface SimFaults {
  cacheKilled: boolean;
  primaryDbKilled: boolean;
  replicaKilled: boolean;
  /** Upstream DB I/O / lock slowdown multiplier (1..8, 1 = healthy) */
  dbSlowdownMultiplier: number;
  /** Unbounded client retry amplification toggle */
  retryStormEnabled: boolean;
}

export interface SimConfig {
  presetId: PresetId;
  seed: number;
  topology: SimTopology;
  workload: SimWorkload;
  faults: SimFaults;
}

export interface NodeSnapshot {
  id:
    | "clients"
    | "edge"
    | "app"
    | "cache"
    | "queue"
    | "primary-db"
    | "replicas";
  label: string;
  sublabel: string;
  status: NodeHealthStatus;
  loadPct: number;
  rps: number;
  enabled: boolean;
  killed: boolean;
}

export interface SimMetrics {
  /** 1. Throughput: admitted & succeeded client requests/sec */
  clientIncomingRps: number;
  admittedClientRps: number;
  internalAppRps: number;
  throughputRps: number;
  failedRps: number;
  rateLimitedRps: number;
  timeoutErrorRps: number;
  serverErrorRps: number;
  /** 2. Latency percentiles (ms) */
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  /** 3. Availability (%) */
  availabilityPct: number;
  /** 4. Error rate (%) = 100 - availabilityPct */
  errorRatePct: number;
  /** 5. Queue depth & consumer lag */
  queueDepth: number;
  consumerLagSec: number;
  /** 6. Database load & connection pool saturation (%) */
  dbLoadPct: number;
  /** Uncapped DB pressure ratio (0..∞) for monotonic analysis & diagnostics */
  dbPressureRatio: number;
  primaryLoadPct: number;
  replicaLoadPct: number;
  dbConnPoolPct: number;
  /** 7. Resource utilization (%) */
  appCpuPct: number;
  cacheMemPct: number;
  cacheHitRatePct: number;
  networkPressurePct: number;
  /** 8. Estimated monthly infrastructure cost ($/mo) */
  monthlyCostUsd: number;
  /** Active retry amplification multiplier (1.0 when off/healthy) */
  retryAmplification: number;
}

export type SloMetricKey =
  | "availabilityPct"
  | "p99Ms"
  | "dbLoadPct"
  | "dbConnPoolPct"
  | "consumerLagSec";

export interface SloTarget {
  id: string;
  label: string;
  metric: SloMetricKey;
  operator: ">=" | "<=" | "<";
  threshold: number;
  unit: string;
}

export interface SloEvaluation {
  target: SloTarget;
  actual: number;
  passed: boolean;
}

export interface TickSnapshot {
  tick: number;
  metrics: SimMetrics;
  nodes: NodeSnapshot[];
  slos: SloEvaluation[];
  allSlosPassing: boolean;
  bottleneckSummary: string;
}

export interface SimCarryState {
  tick: number;
  prngState: number;
  queueDepth: number;
  prevDownstreamFailFrac: number;
}

export interface SimRuntimeState {
  config: SimConfig;
  carry: SimCarryState;
  latest: TickSnapshot;
  history: TickSnapshot[];
}

export interface SimPreset {
  id: PresetId;
  title: string;
  shortTitle: string;
  category: "scaling" | "postmortem";
  badge: string;
  incidentBrief: string;
  fixHint: string;
  config: SimConfig;
  slos: SloTarget[];
}

export interface UnitCostSpec {
  component: string;
  unit: string;
  monthlyUsd: number;
  notes: string;
}
