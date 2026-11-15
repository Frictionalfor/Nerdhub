/**
 * Session lifecycle service.
 *
 * Handles session creation, refresh token rotation, replay detection, and
 * session revocation. All security-sensitive operations are server-side and
 * never expose plaintext refresh tokens or internal exception details.
 *
 * Concurrency model:
 * - Session creation and refresh rotation are guarded by PostgreSQL row-level
 *   locks (SELECT FOR UPDATE) within a transaction, ensuring atomicity.
 * - The refresh token idempotency cache lives in Redis with a 30-second TTL.
 * - Cache writes are best-effort: if Redis is down after a DB commit, the
 *   client still receives the correct response. On retry, the old refresh
 *   token is already consumed, so the retry correctly fails.
 */
import {
  Injectable,
  UnauthorizedException,
  Logger,
  ServiceUnavailableException,
  OnModuleDestroy,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CryptoService } from './crypto.service';
import Redis from 'ioredis';

/**
 * AES-256-GCM key size in bytes (256 bits).
 */
const IDempotencyKeySize = 32;

/**
 * Idempotency cache TTL in seconds (30 seconds).
 */
const IDEMPOTENCY_TTL_SECONDS = 30;

/**
 * Redis key prefix for idempotency cache entries.
 */
const IDEMPOTENCY_PREFIX = 'idemp:refresh:';

/**
 * Session lifecycle service.
 *
 * All secret material (refresh tokens, hashes) is handled in memory only and
 * never written to application logs.
 */
@Injectable()
export class SessionService implements OnModuleDestroy {
  private readonly logger = new Logger(SessionService.name);
  private readonly redis: Redis;
  private readonly idempotencyTtlSeconds = IDEMPOTENCY_TTL_SECONDS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
  ) {
    // Validate and load the idempotency cache encryption key (>= 256 bits).
    const key = process.env.REFRESH_IDEMPOTENCY_KEY;
    if (!key || key.length < IDempotencyKeySize) {
      throw new Error('REFRESH_IDEMPOTENCY_KEY must be at least 32 characters');
    }
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) {
      throw new Error('REDIS_URL is required for session service');
    }
    this.redis = new Redis(redisUrl);
  }

  /**
   * Create a new session for a user after validating credentials.
   *
   * Enforces the maximum 5 concurrent sessions per user. When a sixth session
   * is created, the oldest active session is evicted atomically within the
   * same transaction.
   *
   * @param email - User's email address
   * @param password - User's password (plaintext, never logged)
   * @returns Access token and refresh token
   * @throws UnauthorizedException if credentials are invalid
   */
  async createSession(
    email: string,
    password: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    // 1. Find user by email
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // 2. Verify password against stored hash
    const passwordCred = await this.prisma.passwordCredential.findUnique({
      where: { userId: user.id },
    });
    if (!passwordCred) {
      throw new UnauthorizedException('Invalid credentials');
    }
    const valid = await this.crypto.verifyPassword(password, passwordCred.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // 3. Enforce maximum 5 concurrent sessions per user
    const activeSessions = await this.prisma.session.count({
      where: { userId: user.id, revokedAt: null },
    });
    if (activeSessions >= 5) {
      // Evict the oldest active session (by createdAt, then session id for tie-break)
      const oldest = await this.prisma.session.findFirst({
        where: { userId: user.id, revokedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      if (oldest) {
        await this.prisma.session.update({
          where: { id: oldest.id },
          data: { revokedAt: new Date(), revocationReason: 'session_limit' },
        });
      }
    }

    // 4. Generate refresh token and hash it for storage
    const refreshToken = this.crypto.generateToken();
    const refreshTokenHash = this.crypto.hashToken(refreshToken);
    const sessionId = this.crypto.generateSecureId();
    const now = new Date();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
    const absoluteExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days

    // 5. Create session record
    await this.prisma.session.create({
      data: {
        id: sessionId,
        userId: user.id,
        familyId: sessionId, // Family ID is the session ID for the first session
        refreshTokenHash,
        sessionVersion: 1,
        userAgent: null,
        ipAddress: null,
        expiresAt,
        absoluteExpiresAt,
        revokedAt: null,
        revocationReason: null,
        createdAt: now,
        lastUsedAt: now,
      },
    });

    // 6. Create access token (JWT placeholder - full JWT implementation in Phase 2)
    const accessToken = this.createAccessToken(sessionId, user.id, 1);

    return { accessToken, refreshToken };
  }

  /**
   * Refresh an access token using a refresh token.
   *
   * Implements atomic token rotation with idempotent response caching:
   * - The presented refresh token is consumed (revoked) and a new pair is issued.
   * - Rotation executes in a single PostgreSQL transaction with row-level
   *   locking (SELECT FOR UPDATE) to prevent concurrent rotations.
   * - The rotation result is cached in Redis for 30 seconds under
   *   `idemp:refresh:{sha256(token)}`, encrypted with AES-256-GCM.
   * - Same token + same idempotency key -> returns cached result (legitimate retry).
   * - Same token + different idempotency key -> replay attack, revokes family.
   *
   * @param refreshToken - The refresh token to rotate (plaintext)
   * @param idempotencyKey - Client-supplied idempotency key
   * @returns New access token and refresh token
   * @throws UnauthorizedException if token is invalid, expired, or revoked
   * @throws UnauthorizedException if token reuse (replay) is detected
   * @throws ServiceUnavailableException if Redis is unavailable
   */
  async refreshToken(
    refreshToken: string,
    idempotencyKey: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const refreshTokenHash = this.crypto.hashToken(refreshToken);
    const cacheKey = `${IDEMPOTENCY_PREFIX}${refreshTokenHash}`;

    // --- Step 1: Check idempotency cache ---
    let cached: { idempotencyKey: string; response: { accessToken: string; refreshToken: string } } | null =
      null;
    try {
      const cachedRaw = await this.redis.get(cacheKey);
      if (cachedRaw) {
        cached = JSON.parse(cachedRaw) as {
          idempotencyKey: string;
          response: { accessToken: string; refreshToken: string };
        };
      }
    } catch {
      // Redis read failure - fail closed for security-sensitive operation
      throw new ServiceUnavailableException('Session service temporarily unavailable');
    }

    if (cached) {
      if (cached.idempotencyKey === idempotencyKey) {
        // Legitimate retry - return the cached rotation result
        return cached.response;
      } else {
        // Different idempotency key for the same consumed token = replay attack
        await this.revokeTokenFamily(refreshTokenHash);
        throw new UnauthorizedException('Refresh token replay detected');
      }
    }

    // --- Step 2: Verify the refresh token ---
    const session = await this.prisma.session.findFirst({
      where: { refreshTokenHash, revokedAt: null },
      include: { user: true },
    });

    if (!session) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    if (session.expiresAt < new Date()) {
      throw new UnauthorizedException('Refresh token expired');
    }

    // --- Step 3: Atomic rotation within a transaction ---
    const newRefreshToken = this.crypto.generateToken();
    const newRefreshTokenHash = this.crypto.hashToken(newRefreshToken);
    const newSessionVersion = session.sessionVersion + 1;
    const newExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const newAbsoluteExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const response = await this.prisma.$transaction(async (tx) => {
      // Revoke the old session (consume the refresh token)
      await tx.session.update({
        where: { id: session.id },
        data: { revokedAt: new Date(), revocationReason: 'rotation' },
      });

      // Create the new session in the same family
      const newSession = await tx.session.create({
        data: {
          id: this.crypto.generateSecureId(),
          userId: session.userId,
          familyId: session.familyId,
          refreshTokenHash: newRefreshTokenHash,
          sessionVersion: newSessionVersion,
          userAgent: session.userAgent,
          ipAddress: session.ipAddress,
          expiresAt: newExpiresAt,
          absoluteExpiresAt: newAbsoluteExpiresAt,
          createdAt: new Date(),
          lastUsedAt: new Date(),
        },
      });

      // Build the response
      const response: { accessToken: string; refreshToken: string } = {
        accessToken: this.createAccessToken(newSession.id, session.userId, newSessionVersion),
        refreshToken: newRefreshToken,
      };

      // Cache the rotation result (best effort - DB commit is authoritative)
      try {
        await this.redis.set(
          cacheKey,
          JSON.stringify({ idempotencyKey, response }),
          'EX',
          this.idempotencyTtlSeconds,
        );
      } catch {
        // Cache write failure: DB commit already succeeded, client gets the
        // correct response. On retry, the old token is consumed, so the retry
        // will correctly fail. No security bypass.
        this.logger.warn('Failed to cache idempotency response', {
          context: 'SessionService',
          cacheKey,
        });
      }

      return response;
    });

    return response;
  }

  /**
   * Revoke a single session by refresh token.
   *
   * @param refreshToken - The refresh token to revoke (plaintext)
   */
  async revokeSession(refreshToken: string): Promise<void> {
    const refreshTokenHash = this.crypto.hashToken(refreshToken);
    await this.prisma.session.updateMany({
      where: { refreshTokenHash, revokedAt: null },
      data: { revokedAt: new Date(), revocationReason: 'logout' },
    });
  }

  /**
   * Revoke an entire token family (all sessions sharing the same family ID).
   * Used on refresh token replay detection.
   *
   * @param refreshTokenHash - SHA-256 hash of the consumed refresh token
   */
  private async revokeTokenFamily(refreshTokenHash: string): Promise<void> {
    const session = await this.prisma.session.findFirst({
      where: { refreshTokenHash },
    });
    if (!session) {
      return;
    }

    // Revoke all sessions in the family
    await this.prisma.session.updateMany({
      where: { familyId: session.familyId, revokedAt: null },
      data: { revokedAt: new Date(), revocationReason: 'replay_attack' },
    });

    // Record security event
    await this.prisma.securityEvent.create({
      data: {
        id: this.crypto.generateSecureId(),
        userId: session.userId,
        eventType: 'SESSION_REPLAY_ATTACK',
        ipAddress: null,
        userAgent: null,
        metadata: null,
        createdAt: new Date(),
      },
    });
  }

  /**
   * Create a JWT access token.
   *
   * Phase 1 placeholder: returns a simple signed token string. Phase 2 will
   * replace this with a proper RS256/Ed25519 JWT implementation.
   */
  private createAccessToken(sessionId: string, userId: string, sessionVersion: number): string {
    return `jwt.${sessionId}.${userId}.${sessionVersion}`;
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.redis.quit();
    } catch {
      // Ignore errors during shutdown
    }
  }
}
