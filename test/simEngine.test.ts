import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  advanceSimulation,
  calculateMonthlyCost,
  cloneSimConfig,
  createSimulation,
  decodeSimState,
  encodeSimState,
  formatMarkdownBrief,
  getPreset,
  mulberry32,
  PRESET_LIST,
  runTicks,
  SIM_LIMITS,
  type SimConfig,
} from "../src/index.js";

function assertAllMetricsFiniteAndValid(config: SimConfig, label: string) {
  const ticks = runTicks(config, 12);
  for (const snap of ticks) {
    const m = snap.metrics;
    for (const [k, v] of Object.entries(m)) {
      assert.ok(
        typeof v === "number" && Number.isFinite(v) && !Number.isNaN(v),
        `${label} tick ${snap.tick}: metric ${k} must be finite, got ${String(v)}`
      );
      assert.ok(
        v >= 0,
        `${label} tick ${snap.tick}: metric ${k} must be >= 0, got ${String(v)}`
      );
    }

    // Strict client arrival conservation (even under retryStormEnabled)
    assert.equal(
      m.throughputRps + m.failedRps,
      m.clientIncomingRps,
      `${label} tick ${snap.tick}: throughput (${m.throughputRps}) + failed (${m.failedRps}) must equal clientIncoming (${m.clientIncomingRps})`
    );
    assert.equal(
      m.rateLimitedRps + m.timeoutErrorRps + m.serverErrorRps,
      m.failedRps,
      `${label} tick ${snap.tick}: error breakdown must sum to failedRps`
    );

    // Strict availability + error rate conservation
    assert.ok(
      Math.abs(m.availabilityPct + m.errorRatePct - 100) < 1e-6,
      `${label} tick ${snap.tick}: availability (${m.availabilityPct}) + errorRate (${m.errorRatePct}) must equal 100`
    );
    assert.ok(m.availabilityPct >= 0 && m.availabilityPct <= 100);
    assert.ok(m.errorRatePct >= 0 && m.errorRatePct <= 100);

    // Percentile ordering
    assert.ok(
      m.p50Ms <= m.p95Ms && m.p95Ms <= m.p99Ms,
      `${label} tick ${snap.tick}: p50 (${m.p50Ms}) <= p95 (${m.p95Ms}) <= p99 (${m.p99Ms})`
    );

    // Percentage bounds
    for (const pct of [
      m.dbLoadPct,
      m.primaryLoadPct,
      m.replicaLoadPct,
      m.dbConnPoolPct,
      m.appCpuPct,
      m.cacheMemPct,
      m.cacheHitRatePct,
      m.networkPressurePct,
    ]) {
      assert.ok(pct >= 0 && pct <= 100, `${label}: percentage out of [0,100]: ${pct}`);
    }
  }
}

describe("@sdesh/sim-engine — Determinism & PRNG", () => {
  it("produces bit-identical trajectories for identical config and seed", () => {
    for (const preset of PRESET_LIST) {
      const runA = runTicks(preset.config, 25);
      const runB = runTicks(preset.config, 25);
      assert.deepEqual(runA, runB, `Preset ${preset.id} must be deterministic`);
    }
  });

  it("changes micro-jitter sequence when seed changes", () => {
    const a = cloneSimConfig(getPreset("api-20k").config);
    a.topology.appServers = 12;
    a.topology.cacheEnabled = true;
    a.topology.readReplicas = 2;
    const b = cloneSimConfig(a);
    a.seed = 42;
    b.seed = 999;
    const runA = runTicks(a, 10);
    const runB = runTicks(b, 10);
    const anyDiff = runA.some((snap, i) => snap.metrics.p99Ms !== runB[i].metrics.p99Ms);
    assert.ok(anyDiff, "Different seeds should produce distinct sampling sequences");
  });

  it("mulberry32 emits uniform floats in [0, 1)", () => {
    const rng = mulberry32(123456);
    for (let i = 0; i < 500; i++) {
      const v = rng();
      assert.ok(v >= 0 && v < 1);
    }
  });
});

describe("@sdesh/sim-engine — Presets Start Broken & Are Fixable", () => {
  it("exposes all 6 built-in presets and every preset starts in an active incident state", () => {
    assert.equal(PRESET_LIST.length, 6, "Expected 6 built-in presets");
    for (const preset of PRESET_LIST) {
      const sim = createSimulation(preset.config, 8);
      assert.equal(
        sim.latest.allSlosPassing,
        false,
        `Preset ${preset.id} should begin with a failing SLO to diagnose`
      );
      assertAllMetricsFiniteAndValid(preset.config, `preset:${preset.id}`);
    }
  });

  it("every built-in preset can be fixed to pass all SLOs with sound engineering moves", () => {
    // 1. api-20k: scale app servers + enable Redis cache + add 2 read replicas
    const fixApi = cloneSimConfig(getPreset("api-20k").config);
    fixApi.topology.appServers = 12;
    fixApi.topology.cacheEnabled = true;
    fixApi.topology.cacheNodes = 3;
    fixApi.topology.readReplicas = 2;
    assert.equal(createSimulation(fixApi, 10).latest.allSlosPassing, true, "api-20k fix should pass all SLOs");

    // 2. cache-stampede: restart cache + scale cache nodes + raise TTL + 2 replicas
    const fixStampede = cloneSimConfig(getPreset("cache-stampede").config);
    fixStampede.faults.cacheKilled = false;
    fixStampede.topology.cacheNodes = 4;
    fixStampede.topology.cacheTtlSec = 300;
    fixStampede.topology.readReplicas = 2;
    assert.equal(
      createSimulation(fixStampede, 10).latest.allSlosPassing,
      true,
      "cache-stampede fix should pass all SLOs"
    );

    // 3. retry-storm: stop retry storm + buffer writes + replicas + mitigate slowdown to 2x
    const fixRetry = cloneSimConfig(getPreset("retry-storm").config);
    fixRetry.faults.retryStormEnabled = false;
    fixRetry.faults.dbSlowdownMultiplier = 1;
    fixRetry.topology.readReplicas = 2;
    fixRetry.topology.queueEnabled = true;
    fixRetry.topology.queueWorkers = 6;
    assert.equal(
      createSimulation(fixRetry, 10).latest.allSlosPassing,
      true,
      "retry-storm fix should pass all SLOs"
    );

    // 4. queue-backlog: scale workers to drain the 12k writes/sec spike cleanly
    const fixQueue = cloneSimConfig(getPreset("queue-backlog").config);
    fixQueue.topology.queueWorkers = 12;
    assert.equal(
      createSimulation(fixQueue, 12).latest.allSlosPassing,
      true,
      "queue-backlog fix should pass all SLOs"
    );

    // 5. multi-region-split-brain: fence split-brain + restore replica + scale replicas/cache + async queue
    const fixSplitBrain = cloneSimConfig(getPreset("multi-region-split-brain").config);
    fixSplitBrain.faults.retryStormEnabled = false;
    fixSplitBrain.faults.dbSlowdownMultiplier = 1;
    fixSplitBrain.faults.replicaKilled = false;
    fixSplitBrain.topology.appServers = 12;
    fixSplitBrain.topology.cacheNodes = 3;
    fixSplitBrain.topology.cacheTtlSec = 300;
    fixSplitBrain.topology.readReplicas = 3;
    fixSplitBrain.topology.queueEnabled = true;
    fixSplitBrain.topology.queueWorkers = 6;
    assert.equal(
      createSimulation(fixSplitBrain, 10).latest.allSlosPassing,
      true,
      "multi-region-split-brain fix should pass all SLOs"
    );

    // 6. raft-quorum-partition: stabilize quorum + stop retry storm + scale app & buffer writes
    const fixRaftQuorum = cloneSimConfig(getPreset("raft-quorum-partition").config);
    fixRaftQuorum.faults.retryStormEnabled = false;
    fixRaftQuorum.faults.dbSlowdownMultiplier = 1;
    fixRaftQuorum.faults.replicaKilled = false;
    fixRaftQuorum.topology.appServers = 10;
    fixRaftQuorum.topology.readReplicas = 2;
    fixRaftQuorum.topology.queueEnabled = true;
    fixRaftQuorum.topology.queueWorkers = 6;
    assert.equal(
      createSimulation(fixRaftQuorum, 10).latest.allSlosPassing,
      true,
      "raft-quorum-partition fix should pass all SLOs"
    );
  });
});

describe("@sdesh/sim-engine — Property-Based Monotonicity & Conservation Invariants", () => {
  it("adding app servers lowers App CPU and p99 under app saturation", () => {
    const base = cloneSimConfig(getPreset("api-20k").config);
    base.topology.cacheEnabled = true;
    base.topology.cacheNodes = 3;
    base.topology.primaryDbCapacityRps = 20_000;
    base.topology.readReplicas = 3;
    base.topology.appServers = 6; // saturated at 20k RPS (6 * 2200 = 13.2k cap)

    const scaled = cloneSimConfig(base);
    scaled.topology.appServers = 14;

    const mBase = createSimulation(base, 8).latest.metrics;
    const mScaled = createSimulation(scaled, 8).latest.metrics;

    assert.ok(mScaled.appCpuPct < mBase.appCpuPct, "More app servers must lower App CPU");
    assert.ok(mScaled.p99Ms < mBase.p99Ms, "More app servers must lower p99 under saturation");
  });

  it("enabling cache lowers DB load and pressure on read-heavy traffic", () => {
    const noCache = cloneSimConfig(getPreset("api-20k").config);
    noCache.topology.appServers = 14;
    noCache.topology.primaryDbCapacityRps = 25_000;
    noCache.topology.cacheEnabled = false;

    const withCache = cloneSimConfig(noCache);
    withCache.topology.cacheEnabled = true;
    withCache.topology.cacheNodes = 3;

    const mNo = createSimulation(noCache, 8).latest.metrics;
    const mYes = createSimulation(withCache, 8).latest.metrics;

    assert.ok(mYes.dbLoadPct < mNo.dbLoadPct, "Enabling cache must lower DB load %");
    assert.ok(mYes.dbPressureRatio < mNo.dbPressureRatio, "Enabling cache must lower DB pressure ratio");
  });

  it("adding read replicas monotonically lowers primary DB load on read-heavy traffic", () => {
    const base = cloneSimConfig(getPreset("api-20k").config);
    base.topology.appServers = 12;
    base.topology.cacheEnabled = false;
    base.topology.primaryDbCapacityRps = 18_000;
    base.workload.incomingRps = 12_000;
    base.workload.readRatio = 90;

    const r0 = cloneSimConfig(base);
    r0.topology.readReplicas = 0;
    const r2 = cloneSimConfig(base);
    r2.topology.readReplicas = 2;
    const r4 = cloneSimConfig(base);
    r4.topology.readReplicas = 4;

    const m0 = createSimulation(r0, 8).latest.metrics;
    const m2 = createSimulation(r2, 8).latest.metrics;
    const m4 = createSimulation(r4, 8).latest.metrics;

    assert.ok(m2.primaryLoadPct < m0.primaryLoadPct, "2 replicas must lower primary load vs 0");
    assert.ok(m4.primaryLoadPct < m2.primaryLoadPct, "4 replicas must lower primary load vs 2");
    assert.ok(m2.dbPressureRatio < m0.dbPressureRatio, "2 replicas must lower DB pressure vs 0");
    assert.ok(m4.dbPressureRatio < m2.dbPressureRatio, "4 replicas must lower DB pressure vs 2");
  });

  it("killing an active cache raises DB load and pressure", () => {
    const healthy = cloneSimConfig(getPreset("cache-stampede").config);
    healthy.faults.cacheKilled = false;

    const killed = cloneSimConfig(healthy);
    killed.faults.cacheKilled = true;

    const mHealthy = createSimulation(healthy, 8).latest.metrics;
    const mKilled = createSimulation(killed, 8).latest.metrics;

    assert.ok(mKilled.dbLoadPct > mHealthy.dbLoadPct, "Killing cache must increase DB load %");
    assert.ok(
      mKilled.dbPressureRatio > mHealthy.dbPressureRatio,
      "Killing cache must increase DB pressure ratio"
    );
    assert.equal(mKilled.cacheHitRatePct, 0);
  });

  it("enabling rate limiter caps DB overload and protects p99 latency of admitted traffic", () => {
    const open = cloneSimConfig(getPreset("api-20k").config);
    open.topology.rateLimiterEnabled = false;
    open.workload.incomingRps = 24_000;

    const limited = cloneSimConfig(open);
    limited.topology.rateLimiterEnabled = true;
    limited.topology.rateLimitRps = 4500;

    const mOpen = createSimulation(open, 8).latest.metrics;
    const mLimited = createSimulation(limited, 8).latest.metrics;

    assert.ok(mLimited.rateLimitedRps > 0, "Rate limiter should shed excess arrivals");
    assert.ok(mLimited.dbPressureRatio < mOpen.dbPressureRatio, "Rate limiter must reduce DB pressure");
    assert.ok(mLimited.appCpuPct < mOpen.appCpuPct, "Rate limiter must reduce App CPU");
    assert.ok(
      mLimited.p99Ms < mOpen.p99Ms,
      `Rate limiter must protect p99 of admitted traffic (${mLimited.p99Ms}ms vs ${mOpen.p99Ms}ms)`
    );
  });

  it("monthly cost increases strictly monotonically with node counts and enabled tiers", () => {
    const base = cloneSimConfig(getPreset("api-20k").config);
    const c0 = calculateMonthlyCost(base);

    const moreApp = cloneSimConfig(base);
    moreApp.topology.appServers += 1;
    assert.ok(calculateMonthlyCost(moreApp) > c0);

    const withCache = cloneSimConfig(base);
    withCache.topology.cacheEnabled = true;
    assert.ok(calculateMonthlyCost(withCache) > c0);

    const moreCache = cloneSimConfig(withCache);
    moreCache.topology.cacheNodes += 1;
    assert.ok(calculateMonthlyCost(moreCache) > calculateMonthlyCost(withCache));

    const moreReplicas = cloneSimConfig(base);
    moreReplicas.topology.readReplicas += 1;
    assert.ok(calculateMonthlyCost(moreReplicas) > c0);

    const withQueue = cloneSimConfig(base);
    withQueue.topology.queueEnabled = true;
    assert.ok(calculateMonthlyCost(withQueue) > c0);

    const moreWorkers = cloneSimConfig(withQueue);
    moreWorkers.topology.queueWorkers += 1;
    assert.ok(calculateMonthlyCost(moreWorkers) > calculateMonthlyCost(withQueue));

    const withRl = cloneSimConfig(base);
    withRl.topology.rateLimiterEnabled = true;
    assert.ok(calculateMonthlyCost(withRl) > c0);
  });

  it("holds conservation and finite non-NaN invariants across 60 randomized & extreme corner configs", () => {
    const corners: Array<{ name: string; mutate: (c: SimConfig) => void }> = [
      {
        name: "100% writes + 50k RPS * 4x + primary killed + retry storm",
        mutate: (c) => {
          c.workload.incomingRps = 50_000;
          c.workload.spikeMultiplier = 4;
          c.workload.readRatio = 0;
          c.faults.primaryDbKilled = true;
          c.faults.cacheKilled = true;
          c.faults.replicaKilled = true;
          c.faults.dbSlowdownMultiplier = 8;
          c.faults.retryStormEnabled = true;
          c.topology.readReplicas = 0;
        },
      },
      {
        name: "100% reads + queue on + primary killed + 0 replicas",
        mutate: (c) => {
          c.workload.incomingRps = 50_000;
          c.workload.spikeMultiplier = 4;
          c.workload.readRatio = 100;
          c.topology.queueEnabled = true;
          c.topology.cacheEnabled = false;
          c.topology.readReplicas = 0;
          c.faults.primaryDbKilled = true;
        },
      },
      {
        name: "min RPS 500 + max everything + rate limiter 1000",
        mutate: (c) => {
          c.workload.incomingRps = 500;
          c.workload.spikeMultiplier = 1;
          c.topology.appServers = 24;
          c.topology.cacheEnabled = true;
          c.topology.cacheNodes = 8;
          c.topology.readReplicas = 8;
          c.topology.queueEnabled = true;
          c.topology.queueWorkers = 24;
          c.topology.rateLimiterEnabled = true;
          c.topology.rateLimitRps = 1000;
        },
      },
    ];

    for (const corner of corners) {
      const cfg = cloneSimConfig(getPreset("api-20k").config);
      corner.mutate(cfg);
      assertAllMetricsFiniteAndValid(cfg, corner.name);
    }

    // Seeded randomized property fuzzing (60 random configurations)
    const rng = mulberry32(20261215);
    for (let i = 0; i < 60; i++) {
      const cfg = cloneSimConfig(PRESET_LIST[i % PRESET_LIST.length].config);
      cfg.seed = Math.floor(rng() * 900_000) + 1;
      cfg.topology.lbMode = rng() > 0.5 ? "l7" : "l4";
      cfg.topology.appServers = Math.floor(rng() * 24) + 1;
      cfg.topology.cacheEnabled = rng() > 0.35;
      cfg.topology.cacheNodes = Math.floor(rng() * 8) + 1;
      cfg.topology.cacheTtlSec = Math.floor(rng() * 3595) + 5;
      cfg.topology.hotKeySkew = Math.round(rng() * 100) / 100;
      cfg.topology.primaryDbCapacityRps = Math.floor(rng() * 23_000) + 2000;
      cfg.topology.dbConnPool = Math.floor(rng() * 950) + 50;
      cfg.topology.readReplicas = Math.floor(rng() * 9);
      cfg.topology.queueEnabled = rng() > 0.5;
      cfg.topology.queueWorkers = Math.floor(rng() * 24) + 1;
      cfg.topology.rateLimiterEnabled = rng() > 0.5;
      cfg.topology.rateLimitRps = Math.floor(rng() * 59_000) + 1000;
      cfg.workload.incomingRps = Math.floor(rng() * 49_500) + 500;
      cfg.workload.readRatio = Math.floor(rng() * 101);
      cfg.workload.spikeMultiplier = 1 + Math.round(rng() * 30) / 10;
      cfg.workload.networkLatencyMs = Math.floor(rng() * 150) + 1;
      cfg.faults.cacheKilled = rng() > 0.7;
      cfg.faults.primaryDbKilled = rng() > 0.8;
      cfg.faults.replicaKilled = rng() > 0.7;
      cfg.faults.dbSlowdownMultiplier = 1 + Math.floor(rng() * 8);
      cfg.faults.retryStormEnabled = rng() > 0.5;

      assertAllMetricsFiniteAndValid(cfg, `fuzz#${i}`);
    }
  });
});

describe("@sdesh/sim-engine — URL Codec & Adversarial Clamping", () => {
  it("round-trips every preset and customized topology cleanly with v=1", () => {
    for (const preset of PRESET_LIST) {
      const encoded = encodeSimState(preset.config);
      assert.ok(encoded.includes("v=1"), "Encoded query must include version v=1");
      assert.ok(!encoded.includes("embed=1"), "Non-embed encoding must not set embed=1");
      const decoded = decodeSimState(encoded);
      assert.deepEqual(decoded, preset.config);
    }

    const embedEncoded = encodeSimState(getPreset("retry-storm").config, { embed: true });
    assert.ok(embedEncoded.includes("embed=1"));
    assert.deepEqual(decodeSimState(embedEncoded), getPreset("retry-storm").config);
  });

  it("clamps NaN, Infinity, negative, huge, and garbage query params safely", () => {
    const adversarial =
      "?v=999&preset=sql-injection&seed=-500&lb=l99&app=-10&ce=maybe&cn=9999&ttl=NaN&chr=50&skew=-2&dbc=Infinity&pool=0&rep=-9&qe=yes&qw=999&rle=1&rl=-500&rps=99999999&rw=500&spk=-3&rtt=0&fc=1&fp=notabool&fr=0&dbs=999&rs=1";
    const decoded = decodeSimState(adversarial);

    assert.equal(decoded.presetId, "api-20k");
    assert.equal(decoded.seed, SIM_LIMITS.seed.min);
    assert.equal(decoded.topology.lbMode, "l7");
    assert.equal(decoded.topology.appServers, SIM_LIMITS.appServers.min);
    assert.equal(decoded.topology.cacheNodes, SIM_LIMITS.cacheNodes.max);
    assert.equal(decoded.topology.cacheBaseHitRate, SIM_LIMITS.cacheBaseHitRate.max);
    assert.equal(decoded.topology.hotKeySkew, SIM_LIMITS.hotKeySkew.min);
    assert.equal(decoded.topology.dbConnPool, SIM_LIMITS.dbConnPool.min);
    assert.equal(decoded.topology.readReplicas, SIM_LIMITS.readReplicas.min);
    assert.equal(decoded.topology.queueWorkers, SIM_LIMITS.queueWorkers.max);
    assert.equal(decoded.topology.rateLimitRps, SIM_LIMITS.rateLimitRps.min);
    assert.equal(decoded.workload.incomingRps, SIM_LIMITS.incomingRps.max);
    assert.equal(decoded.workload.readRatio, SIM_LIMITS.readRatio.max);
    assert.equal(decoded.workload.spikeMultiplier, SIM_LIMITS.spikeMultiplier.min);
    assert.equal(decoded.workload.networkLatencyMs, SIM_LIMITS.networkLatencyMs.min);
    assert.equal(decoded.faults.dbSlowdownMultiplier, SIM_LIMITS.dbSlowdownMultiplier.max);

    assertAllMetricsFiniteAndValid(decoded, "adversarial-decoded");
  });

  it("supports bare preset deep links (?preset=cache-stampede, multi-region-split-brain, raft-quorum-partition)", () => {
    for (const id of [
      "cache-stampede",
      "multi-region-split-brain",
      "raft-quorum-partition",
    ] as const) {
      const decoded = decodeSimState(`?preset=${id}`);
      assert.deepEqual(decoded, getPreset(id).config);
    }
  });

  it("advances state cleanly and formats a Markdown Architecture Brief", () => {
    let sim = createSimulation(getPreset("retry-storm").config, 4);
    const prevTick = sim.latest.tick;
    sim = advanceSimulation(sim);
    assert.equal(sim.latest.tick, prevTick + 1);

    const md = formatMarkdownBrief(
      sim.config,
      sim.latest,
      "https://sde.sh/playground?v=1&preset=retry-storm"
    );
    assert.ok(md.includes("sde.sh Distributed Systems Architecture Brief"));
    assert.ok(md.includes("https://sde.sh/playground?v=1&preset=retry-storm"));
    assert.ok(md.includes("Est. Monthly Infra Cost"));
  });
});
