/**
 * Argon2id benchmark for NerdHub Milestone M1 Phase 1 (Finding F8).
 *
 * This benchmark uses the REAL native argon2 module (no Jest mocking) to
 * measure actual password hashing performance. It is intentionally separated
 * from the unit test suite (crypto.service.test.ts) which mocks argon2 for
 * deterministic concurrency testing.
 *
 * Parameters follow the approved M1 specification:
 *   - Algorithm: argon2id
 *   - Memory cost: 64 MiB (65,536 KiB)
 *   - Time cost: 3 iterations
 *   - Parallelism: 1 lane
 *
 * Run with: npx tsx apps/api/src/identity/crypto.benchmark.ts
 */
import argon2, { type Options as Argon2Options } from 'argon2';

const ARGON2ID_OPTIONS: Argon2Options = {
  type: argon2.argon2id,
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
};

async function main() {
  const password = 'benchmark-password-12345';

  // Single-operation latency.
  const singleStart = process.hrtime.bigint();
  await argon2.hash(password, ARGON2ID_OPTIONS);
  const singleEnd = process.hrtime.bigint();
  const singleMs = Number(singleEnd - singleStart) / 1_000_000;

  // Concurrent hashing: run 4 hashes concurrently (semaphore limit).
  const concurrentStart = process.hrtime.bigint();
  await Promise.all(Array.from({ length: 4 }, () => argon2.hash(password, ARGON2ID_OPTIONS)));
  const concurrentEnd = process.hrtime.bigint();
  const concurrentMs = Number(concurrentEnd - concurrentStart) / 1_000_000;

  // Report results.
  console.log(
    `\nArgon2id benchmark (m=64MiB, t=3, p=1):\n` +
      `  Single-op latency: ${singleMs.toFixed(2)} ms\n` +
      `  4x concurrent latency: ${concurrentMs.toFixed(2)} ms\n` +
      `  Concurrency efficiency: ${((singleMs * 4) / concurrentMs).toFixed(2)}x\n`
  );
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
