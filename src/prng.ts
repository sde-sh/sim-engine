/**
 * Deterministic 32-bit Mulberry32 PRNG.
 * Pure step function returning next internal state and a uniform float in [0, 1).
 */
export function nextMulberry32(state: number): { nextState: number; value: number } {
  let t = (state + 0x6d2b79f5) | 0;
  const nextState = t;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return { nextState, value };
}

/**
 * Convenience factory returning a stateful mulberry32 generator for tests and loops.
 */
export function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    const res = nextMulberry32(s);
    s = res.nextState;
    return res.value;
  };
}
