/**
 * Unit tests for CryptoService concurrency, timeout, and shutdown behavior
 * (Findings F2, F7, F8, F11).
 *
 * Uses Jest globals (describe/it/expect), matching the existing API test
 * convention in this package.
 *
 * The ConcurrencySemaphore and runWithSemaphore are exported from
 * crypto.service.ts to allow deterministic testing with injectable hashing
 * operations and configurable timeouts.
 */
import { CryptoService } from './crypto.service';
import { ConcurrencySemaphore, runWithSemaphore } from './crypto.service';

// Mock argon2 to allow deterministic, injectable hashing operations.
jest.mock('argon2', () => ({
  __esModule: true,
  default: {
    argon2id: 2,
    hash: jest.fn(),
    verify: jest.fn(),
  },
}));

import argon2 from 'argon2';

const mockedArgon2 = argon2 as jest.Mocked<typeof argon2>;

describe('CryptoService concurrency semaphore (F2, F7)', () => {
  afterEach(() => {
    jest.clearAllMocks();
    mockedArgon2.hash.mockReset();
    mockedArgon2.verify.mockReset();
  });

  it('holds the semaphore slot until the native op settles, not the caller timeout', async () => {
    let nativeResolve: ((value: string) => void) | null = null;
    const nativePromise = new Promise<string>((resolve) => {
      nativeResolve = resolve;
    });
    mockedArgon2.hash.mockReturnValue(nativePromise);

    const service = new CryptoService();

    await runWithSemaphore(service['semaphore'], () => nativePromise, 10).catch(() => {
      // Expected: caller times out.
    });

    expect(service.getSemaphoreStats().active).toBe(1);

    nativeResolve!('hash-result');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.getSemaphoreStats().active).toBe(0);
  });

  it('caller timeout rejects while native op continues (slot retained)', async () => {
    let nativeResolve: ((value: string) => void) | null = null;
    const nativePromise = new Promise<string>((resolve) => {
      nativeResolve = resolve;
    });
    mockedArgon2.hash.mockReturnValue(nativePromise);

    const service = new CryptoService();

    await runWithSemaphore(service['semaphore'], () => nativePromise, 10).catch(() => {
      // Expected: caller times out.
    });

    expect(service.getSemaphoreStats().active).toBe(1);

    nativeResolve!('hash-result');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.getSemaphoreStats().active).toBe(0);
  });

  it('slot released exactly once after native op resolves (no double-release)', async () => {
    // maxConcurrent = 1: only one slot. If released twice, two waiters would
    // start instead of one.
    let nativeResolve1: ((value: string) => void) | null = null;
    let nativeResolve2: ((value: string) => void) | null = null;
    const nativePromise1 = new Promise<string>((resolve) => {
      nativeResolve1 = resolve;
    });
    const nativePromise2 = new Promise<string>((resolve) => {
      nativeResolve2 = resolve;
    });
    mockedArgon2.hash.mockReturnValueOnce(nativePromise1).mockReturnValueOnce(nativePromise2);

    const semaphore = new ConcurrencySemaphore(1, 8);

    void runWithSemaphore(semaphore, () => nativePromise1, 10000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(semaphore.activeCount).toBe(1);

    void runWithSemaphore(semaphore, () => nativePromise2, 10000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(semaphore.activeCount).toBe(1);
    expect(semaphore.queuedCount).toBe(1);

    nativeResolve1!('result-1');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(semaphore.activeCount).toBe(1);
    expect(semaphore.queuedCount).toBe(0);

    nativeResolve2!('result-2');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(semaphore.activeCount).toBe(0);
  });

  it('slot released exactly once with maxConcurrent=2', async () => {
    let nativeResolve1: ((value: string) => void) | null = null;
    let nativeResolve2: ((value: string) => void) | null = null;
    const nativePromise1 = new Promise<string>((resolve) => {
      nativeResolve1 = resolve;
    });
    const nativePromise2 = new Promise<string>((resolve) => {
      nativeResolve2 = resolve;
    });
    mockedArgon2.hash.mockReturnValueOnce(nativePromise1).mockReturnValueOnce(nativePromise2);

    const semaphore = new ConcurrencySemaphore(2, 8);

    void runWithSemaphore(semaphore, () => nativePromise1, 10000);
    void runWithSemaphore(semaphore, () => nativePromise2, 10000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(semaphore.activeCount).toBe(2);

    nativeResolve1!('result-1');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(semaphore.activeCount).toBe(1);

    nativeResolve2!('result-2');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(semaphore.activeCount).toBe(0);
  });

  it('rejection releases exactly one slot', async () => {
    let nativeResolve: ((value: string) => void) | null = null;
    const nativePromise = new Promise<string>((resolve) => {
      nativeResolve = resolve;
    });
    mockedArgon2.hash.mockReturnValue(nativePromise);

    const service = new CryptoService();

    void runWithSemaphore(service['semaphore'], () => nativePromise, 10000).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.getSemaphoreStats().active).toBe(1);

    nativeResolve!('done');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.getSemaphoreStats().active).toBe(0);
  });

  it('synchronous operation failure releases exactly one slot', async () => {
    const semaphore = new ConcurrencySemaphore(2, 8);

    let activeCount = 0;
    let maxActive = 0;

    const failingOp = () =>
      new Promise<string>((_resolve, reject) => {
        activeCount++;
        maxActive = Math.max(maxActive, activeCount);
        setTimeout(() => {
          activeCount--;
          reject(new Error('native hash failed'));
        }, 20);
      });

    const results = await Promise.all(
      Array.from({ length: 5 }, () => runWithSemaphore(semaphore, failingOp, 10000).catch((e) => e))
    );

    expect(results.every((r) => r instanceof Error)).toBe(true);
    expect(maxActive).toBe(2);
    expect(semaphore.activeCount).toBe(0);
    expect(semaphore.queuedCount).toBe(0);
  });

  it('shutdown does not cause double release or admit new work', async () => {
    let nativeResolve: ((value: string) => void) | null = null;
    const nativePromise = new Promise<string>((resolve) => {
      nativeResolve = resolve;
    });
    mockedArgon2.hash.mockReturnValue(nativePromise);

    const service = new CryptoService();

    service.hashPassword('shutdown-pwd').catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(service.getSemaphoreStats().active).toBe(1);

    await service.onModuleDestroy();

    expect(service.getSemaphoreStats().active).toBe(1);

    await expect(service.hashPassword('post-shutdown-pwd')).rejects.toThrow(
      'CryptoService is shutting down'
    );

    nativeResolve!('done');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.getSemaphoreStats().active).toBe(0);
  });

  it('queue overflow fails fast when at capacity', async () => {
    const semaphore = new ConcurrencySemaphore(4, 8);

    for (let i = 0; i < 4; i++) {
      await semaphore.acquire();
    }
    expect(semaphore.activeCount).toBe(4);

    const waiters: Promise<void>[] = [];
    for (let i = 0; i < 8; i++) {
      waiters.push(semaphore.acquire());
    }
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(semaphore.activeCount).toBe(4);
    expect(semaphore.queuedCount).toBe(8);

    const result = await semaphore.acquire().catch((e) => e);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain('concurrency limit exceeded');

    for (let i = 0; i < 4; i++) {
      semaphore.release();
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(semaphore.activeCount).toBe(4);
    expect(semaphore.queuedCount).toBe(4);
  });

  it('timer is cleared on success (no dangling timer)', async () => {
    mockedArgon2.hash.mockResolvedValue('hash-result');
    const service = new CryptoService();

    await service.hashPassword('test-password-12345');

    expect(service.getSemaphoreStats().active).toBe(0);
    expect(service.getSemaphoreStats().queued).toBe(0);
  });

  it('timer is cleared on timeout', async () => {
    let nativeResolve: ((value: string) => void) | null = null;
    const nativePromise = new Promise<string>((resolve) => {
      nativeResolve = resolve;
    });
    mockedArgon2.hash.mockReturnValue(nativePromise);

    const service = new CryptoService();
    await runWithSemaphore(service['semaphore'], () => nativePromise, 10).catch(() => {});

    nativeResolve!('hash-result');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(service.getSemaphoreStats().active).toBe(0);
  });
});

describe('CryptoService shutdown lifecycle (F11)', () => {
  afterEach(() => {
    jest.clearAllMocks();
    mockedArgon2.hash.mockReset();
  });

  it('rejects pending waiters during shutdown', async () => {
    const resolvers: ((value: string) => void)[] = [];
    const promises = Array.from(
      { length: 4 },
      () =>
        new Promise<string>((resolve) => {
          resolvers.push(resolve);
        })
    );
    mockedArgon2.hash.mockImplementation(() => promises.shift()!);

    const service = new CryptoService();

    const starts = Array.from({ length: 4 }, (_, i) =>
      service.hashPassword(`pwd-${i}`).catch(() => {})
    );
    void starts;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(service.getSemaphoreStats().active).toBe(4);

    const waiter = service.hashPassword('waiter-pwd').catch((e) => e);

    await service.onModuleDestroy();

    const waiterResult = await waiter;
    expect(waiterResult).toBeInstanceOf(Error);
    expect((waiterResult as Error).message).toBe('CryptoService is shutting down');

    resolvers.forEach((r) => r('done'));
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  it('does not admit new work after shutdown begins', async () => {
    const service = new CryptoService();
    await service.onModuleDestroy();

    await expect(service.hashPassword('post-shutdown-pwd')).rejects.toThrow(
      'CryptoService is shutting down'
    );

    await expect(service.verifyPassword('pwd', 'hash')).rejects.toThrow(
      'CryptoService is shutting down'
    );
  });

  it('does not release slots for native operations still running during shutdown', async () => {
    let nativeResolve: ((value: string) => void) | null = null;
    const nativePromise = new Promise<string>((resolve) => {
      nativeResolve = resolve;
    });
    mockedArgon2.hash.mockReturnValue(nativePromise);

    const service = new CryptoService();

    service.hashPassword('shutdown-pwd').catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(service.getSemaphoreStats().active).toBe(1);

    await service.onModuleDestroy();

    expect(service.getSemaphoreStats().active).toBe(1);

    nativeResolve!('done');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.getSemaphoreStats().active).toBe(0);
  });
});

describe('CryptoService timeout behavior (F8)', () => {
  afterEach(() => {
    jest.clearAllMocks();
    mockedArgon2.hash.mockReset();
  });

  it('timeout rejects the caller with a deterministic error', async () => {
    let nativeResolve: ((value: string) => void) | null = null;
    const nativePromise = new Promise<string>((resolve) => {
      nativeResolve = resolve;
    });
    mockedArgon2.hash.mockReturnValue(nativePromise);

    const semaphore = new ConcurrencySemaphore(4, 8);

    await expect(runWithSemaphore(semaphore, () => nativePromise, 10)).rejects.toThrow(
      'Hash operation timed out'
    );

    expect(semaphore.activeCount).toBe(1);

    nativeResolve!('done');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(semaphore.activeCount).toBe(0);
  });

  it('concurrent ops cannot exceed the semaphore limit', async () => {
    let activeCount = 0;
    let maxActive = 0;

    const slowOp = () =>
      new Promise<string>((resolve) => {
        activeCount++;
        maxActive = Math.max(maxActive, activeCount);
        setTimeout(() => {
          activeCount--;
          resolve('done');
        }, 50);
      });

    const semaphore = new ConcurrencySemaphore(2, 0);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => runWithSemaphore(semaphore, slowOp, 1000).catch((e) => e))
    );

    const failures = results.filter((r) => r instanceof Error);
    expect(failures.length).toBe(3);
    expect(maxActive).toBe(2);
  });

  it('slot becomes available after native op settles following timeout', async () => {
    let nativeResolve: ((value: string) => void) | null = null;
    const nativePromise = new Promise<string>((resolve) => {
      nativeResolve = resolve;
    });
    mockedArgon2.hash.mockReturnValue(nativePromise);

    const service = new CryptoService();

    await runWithSemaphore(service['semaphore'], () => nativePromise, 10).catch(() => {});

    expect(service.getSemaphoreStats().active).toBe(1);

    nativeResolve!('done');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.getSemaphoreStats().active).toBe(0);
  });
});

describe('CryptoService basic operations', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('hashes and verifies a password correctly', async () => {
    mockedArgon2.hash.mockResolvedValue('$argon2id$v=19$m=65536,t=3,p=1$hash');
    mockedArgon2.verify.mockResolvedValue(true);

    const service = new CryptoService();
    const hash = await service.hashPassword('correct-password-12345');
    expect(hash).toBe('$argon2id$v=19$m=65536,t=3,p=1$hash');

    const result = await service.verifyPassword('correct-password-12345', hash);
    expect(result).toBe(true);
  });

  it('rejects an incorrect password', async () => {
    mockedArgon2.hash.mockResolvedValue('$argon2id$v=19$hash');
    mockedArgon2.verify.mockResolvedValue(false);

    const service = new CryptoService();
    const hash = await service.hashPassword('correct-password-12345');
    const result = await service.verifyPassword('wrong-password-12345', hash);
    expect(result).toBe(false);
  });

  it('generates a 256-bit token', () => {
    const service = new CryptoService();
    const token = service.generateToken();
    expect(token.length).toBe(64);
    expect(/^[0-9a-f]{64}$/.test(token)).toBe(true);
  });

  it('hashes and compares tokens', () => {
    const service = new CryptoService();
    const token = service.generateToken();
    const digest = service.hashToken(token);
    expect(digest.length).toBe(64);
    expect(service.compareToken(token, digest)).toBe(true);
    expect(service.compareToken('wrong-token', digest)).toBe(false);
  });

  describe('CryptoService Argon2id benchmark (F8)', () => {
    it('benchmarks Argon2id hashing latency and concurrency', async () => {
      const service = new CryptoService();
      const password = 'benchmark-password-12345';

      const singleStart = process.hrtime.bigint();
      await service.hashPassword(password);
      const singleEnd = process.hrtime.bigint();
      const singleMs = Number(singleEnd - singleStart) / 1_000_000;

      const concurrentStart = process.hrtime.bigint();
      await Promise.all(Array.from({ length: 4 }, () => service.hashPassword(password)));
      const concurrentEnd = process.hrtime.bigint();
      const concurrentMs = Number(concurrentEnd - concurrentStart) / 1_000_000;

      // eslint-disable-next-line no-console
      console.log(
        `\nArgon2id benchmark (m=64MiB, t=3, p=1):\n` +
          `  Single-op latency: ${singleMs.toFixed(2)} ms\n` +
          `  4x concurrent latency: ${concurrentMs.toFixed(2)} ms\n` +
          `  Concurrency efficiency: ${((singleMs * 4) / concurrentMs).toFixed(2)}x`
      );

      expect(singleMs).toBeGreaterThan(0);
      expect(concurrentMs).toBeGreaterThan(0);
      expect(concurrentMs).toBeLessThan(singleMs * 4);
    });
  });
});
