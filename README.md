# `@sdesh/sim-engine`

**Deterministic, zero-dependency distributed-systems queuing & chaos simulation engine** powering the live [sde.sh Distributed Systems Flight Simulator](https://sde.sh/playground).

[![CI](https://github.com/sde-sh/sim-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/sde-sh/sim-engine/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

> **Try it live in your browser (no login required):**
> - Interactive Flight Simulator: **https://sde.sh/playground**
> - Raft Leader Election & Quorum Simulator: **https://sde.sh/tools/raft-consensus**
> - LLM KV Cache & H100 VRAM Calculator: **https://sde.sh/tools/kv-cache-calculator**
> - Browser Implementation Code Labs: **https://sde.sh/code-labs**

---

## Why `@sdesh/sim-engine`?

Most system design study material stops at static boxes and arrows. `@sdesh/sim-engine` models how distributed topologies behave under load spikes, hot-key skew, connection-pool saturation (Little's Law $L = \lambda \cdot W$), cache crashes, cascading retry storms, multi-region split-brain stalls, and Raft quorum partitions—with **bit-identical determinism** across Node.js and browsers.

### Key Properties
- **Pure TypeScript, Zero Runtime Dependencies:** Runs identically in browsers, Web Workers, edge runtimes, and Node.js.
- **Bit-Identical Determinism:** Uses a seeded `mulberry32` PRNG (`seed` + discrete 1-second tick loop) so any simulation URL reproduces the exact trajectory.
- **8 Live Engineering Metrics:** Throughput, Latency (`p50`/`p95`/`p99`), Availability, Error Rate (`429` vs timeout vs `5xx`), Queue Depth & Consumer Lag, DB Load & Connection Pool Saturation, Resource Utilization (App CPU, Cache Memory, Network), and Monthly Infra Cost (`$/mo`).
- **Compact `v=1` URL State Codec:** `encodeSimState` / `decodeSimState` serialize any topology + fault configuration into a strictly clamped query string (safe against `NaN`, `Infinity`, and adversarial inputs).
- **Property-Based Invariant Test Suite:** Verified for strict request conservation (`throughputRps + failedRps === clientIncomingRps`), monotonic scaling, non-`NaN` finiteness across 60+ randomized fuzz topologies, and 6/6 incident fixability.

---

## Quick Start

```ts
import {
  advanceSimulation,
  cloneSimConfig,
  createSimulation,
  encodeSimState,
  formatMarkdownBrief,
  getPreset,
} from "@sdesh/sim-engine";

// 1. Load an active incident replay (starts with failing SLOs)
const preset = getPreset("multi-region-split-brain");
const incident = createSimulation(preset.config, 8);
console.log("Initial SLOs passing:", incident.latest.allSlosPassing); // false
console.log("Diagnosis:", incident.latest.bottleneckSummary);

// 2. Apply architectural remediations
const fixed = cloneSimConfig(preset.config);
fixed.faults.retryStormEnabled = false;
fixed.faults.dbSlowdownMultiplier = 1;
fixed.faults.replicaKilled = false;
fixed.topology.appServers = 12;
fixed.topology.cacheNodes = 3;
fixed.topology.cacheTtlSec = 300;
fixed.topology.readReplicas = 3;
fixed.topology.queueEnabled = true;
fixed.topology.queueWorkers = 6;

let sim = createSimulation(fixed, 10);
sim = advanceSimulation(sim);

console.log("Fixed SLOs passing:", sim.latest.allSlosPassing); // true
console.log("p99 Latency (ms):", sim.latest.metrics.p99Ms);
console.log("Share URL:", `https://sde.sh/playground?${encodeSimState(sim.config)}`);
console.log(formatMarkdownBrief(sim.config, sim.latest, `https://sde.sh/playground?${encodeSimState(sim.config)}`));
```

---

## Architecture

Each 1-second simulation tick (`stepSimulation`) executes a pure, side-effect-free pipeline:

```text
Client Workload (RPS × Spike, R/W Mix, WAN RTT)
   │
   ▼
Edge L4/L7 Load Balancer + Optional Rate Limiter (fast 429 shedding)
   │
   ▼  (Retry Storm feedback loop amplifies internalAppRps on downstream errors)
Stateless App Server Pool (CPU M/M/1 queuing delay)
   ├──► Redis / Valkey Cache (TTL curve + Zipfian hot-key shard pinning + crash stampede)
   ├──► Async Message Queue + Consumer Workers (write buffering, backlog & lag)
   └──► Primary DB + Read Replicas (1.5× write weight, Little's Law conn-pool saturation)
```

### Module Layout
| File | Responsibility |
| :--- | :--- |
| `src/types.ts` | Strongly typed `SimConfig`, `SimMetrics`, `TickSnapshot`, `SloTarget`, and `PresetId` contracts |
| `src/prng.ts` | Pure functional `mulberry32` PRNG (`nextMulberry32`, `mulberry32`) |
| `src/presets.ts` | `SIM_LIMITS`, `UNIT_COSTS`, `MODEL_ASSUMPTIONS`, and 6 built-in incident scenarios |
| `src/engine.ts` | `sanitizeSimConfig`, `stepSimulation`, `createSimulation`, `advanceSimulation`, `calculateMonthlyCost`, `formatMarkdownBrief` |
| `src/urlState.ts` | Pure-ECMAScript `v=1` URL encoder & adversarial-clamping decoder |

---

## 6 Built-In Incident Replays

Every preset begins in a realistic SLO-violating incident state and is verified fixable to `3/3` green SLOs:

| Preset ID | Scenario | Primary Bottleneck | Live Link |
| :--- | :--- | :--- | :--- |
| `api-20k` | **20k RPS API Scaling** | Uncached read-heavy API saturating Primary Postgres | [Open](https://sde.sh/playground?preset=api-20k) |
| `cache-stampede` | **Postmortem: Flash Sale Cache Stampede** | Crashed Redis + 80% Zipf hot-key thundering herd | [Open](https://sde.sh/playground?preset=cache-stampede) |
| `retry-storm` | **Postmortem: DB Slowdown & Cascading Retry Storm** | 5× DB slowdown + unbounded retries exhausting conn pool | [Open](https://sde.sh/playground?preset=retry-storm) |
| `queue-backlog` | **Async Queue Backlog & Noisy-Tenant Spike** | 2× write burst outpacing 2 consumer workers | [Open](https://sde.sh/playground?preset=queue-backlog) |
| `multi-region-split-brain` | **Postmortem: Multi-Region Active-Active Split-Brain** | 65ms WAN RTT + 4× lock contention + partitioned replica + retry storm | [Open](https://sde.sh/playground?preset=multi-region-split-brain) |
| `raft-quorum-partition` | **Postmortem: Raft Quorum Loss & Leader Re-Election** | Partitioned follower + 4× consensus stall + stale-leader retries exhausting pool | [Open](https://sde.sh/playground?preset=raft-quorum-partition) |

---

## Model Assumptions & Omissions

`@sdesh/sim-engine` is a **deterministic educational queuing model** designed for architectural intuition—not a cloud benchmark:
- Uses bounded M/M/1-inspired queuing curves, Little's Law connection-pool saturation ($L = \lambda \cdot W$), and repeatable $\pm 1.5\%$ PRNG variance.
- Explicitly omits kernel TCP buffer tuning, Linux `epoll` wakeup latency, JVM/Go stop-the-world GC pauses, PostgreSQL WAL/vacuum/page-cache warmup, multi-AZ BGP jitter, and cloud egress fees.

---

## Running Tests & Invariant Verification

```bash
npm install
npm run typecheck
npm test
npm run build
```

The test suite (`test/simEngine.test.ts`) enforces:
1. Bit-identical determinism across all 6 presets and distinct PRNG trajectories per seed.
2. All 6/6 presets start in a failing incident state and reach `3/3` green SLOs via sound engineering remediations.
3. Exact client arrival conservation (`throughputRps + failedRps === clientIncomingRps`) and `availabilityPct + errorRatePct === 100`.
4. Strict monotonic scaling for App Servers, Redis Cache, Read Replicas, Rate Limiter, and Monthly Cost.
5. Zero `NaN` / `Infinity` / out-of-range metrics across extreme corners and 60 randomized fuzz topologies.
6. Lossless `v=1` URL round-trips and safe clamping under adversarial query parameters.

---

## License

MIT © [sde.sh](https://sde.sh) — see [LICENSE](./LICENSE).
