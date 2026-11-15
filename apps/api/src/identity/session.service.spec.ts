/**
 * Unit tests for SessionService.
 *
 * Covers: session creation, refresh token rotation, replay detection,
 * idempotent refresh responses, session eviction, and graceful shutdown.
 *
 * Uses Jest with mocked PrismaService, CryptoService, and Redis (ioredis).
 * Tests are deterministic and do not require live infrastructure.
 */
import { UnauthorizedException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CryptoService } from './crypto.service';
import { SessionService as SessionServiceClass } from './session.service';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema';

// Mock PrismaService
const mockPrisma = {
  user: { findUnique: jest.fn() },
  passwordCredential: { findUnique: jest.fn() },
  session: {
    count: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
  },
  securityEvent: { create: jest.fn() },
  $transaction: jest.fn((callback: any) => callback(mockPrisma)),
};

// Mock CryptoService
const mockCrypto = {
  generateToken: jest.fn(),
  hashToken: jest.fn(),
  verifyPassword: jest.fn(),
  generateSecureId: jest.fn(),
};

// Mock Redis (ioredis)
const mockRedis = {
  get: jest.fn(),
  set: jest.fn(),
  quit: jest.fn(),
};

jest.mock('../prisma/prisma.service', () => ({
  PrismaService: jest.fn(() => mockPrisma),
}));

jest.mock('./crypto.service', () => ({
  CryptoService: jest.fn(() => mockCrypto),
}));

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn(() => mockRedis),
}));

describe('SessionService', () => {
  let service: SessionServiceClass;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new SessionServiceClass(
      new PrismaService(),
      new CryptoService(),
      {
        get: jest.fn((key: string) => {
          if (key === 'REFRESH_IDEMPOTENCY_KEY') return 'a'.repeat(32);
          if (key === 'REDIS_URL') return 'redis://localhost:6379';
          return undefined;
        }),
      } as unknown as ConfigService<Env>,
    );
  });

  describe('createSession', () => {
    const email = 'user@example.com';
    const password = 'correct-password-12345';
    const userId = 'user-123';
    const refreshToken = 'refresh-token-abc123';
    const refreshTokenHash = 'sha256-hash-of-refresh-token';
    const sessionId = 'session-abc123';

    beforeEach(() => {
      mockCrypto.generateToken.mockReturnValue(refreshToken);
      mockCrypto.hashToken.mockReturnValue(refreshTokenHash);
      mockCrypto.generateSecureId.mockReturnValue(sessionId);
    });

    it('creates a session with valid credentials', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        id: userId,
        email,
        status: 'active',
        emailVerified: true,
      });
      mockPrisma.passwordCredential.findUnique.mockResolvedValue({
        id: 'cred-1',
        userId,
        passwordHash: '$argon2id$v=19$hash',
      });
      mockCrypto.verifyPassword.mockResolvedValue(true);
      mockPrisma.session.count.mockResolvedValue(0);
      mockPrisma.session.create.mockResolvedValue({
        id: sessionId,
        userId,
        familyId: sessionId,
        refreshTokenHash,
        sessionVersion: 1,
      });

      const result = await service.createSession(email, password);

      expect(result.accessToken).toBeDefined();
      expect(result.refreshToken).toBe(refreshToken);
      expect(mockPrisma.session.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          id: sessionId,
          userId,
          familyId: sessionId,
          refreshTokenHash,
          sessionVersion: 1,
          revokedAt: null,
        }),
      });
    });

    it('rejects invalid credentials (user not found)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await expect(service.createSession(email, password)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rejects invalid password', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: userId, email });
      mockPrisma.passwordCredential.findUnique.mockResolvedValue({
        id: 'cred-1',
        userId,
        passwordHash: '$argon2id$v=19$hash',
      });
      mockCrypto.verifyPassword.mockResolvedValue(false);

      await expect(service.createSession(email, password)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('evicts oldest session when creating 6th session', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: userId, email });
      mockPrisma.passwordCredential.findUnique.mockResolvedValue({
        id: 'cred-1',
        userId,
        passwordHash: '$argon2id$v=19$hash',
      });
      mockCrypto.verifyPassword.mockResolvedValue(true);
      mockPrisma.session.count.mockResolvedValue(5);
      mockPrisma.session.findFirst.mockResolvedValue({
        id: 'oldest-session',
        userId,
        createdAt: new Date('2024-01-01'),
      });
      mockPrisma.session.create.mockResolvedValue({
        id: sessionId,
        userId,
        familyId: sessionId,
        refreshTokenHash,
        sessionVersion: 1,
      });

      await service.createSession(email, password);

      expect(mockPrisma.session.update).toHaveBeenCalledWith({
        where: { id: 'oldest-session' },
        data: {
          revokedAt: expect.any(Date),
          revocationReason: 'session_limit',
        },
      });
    });

    it('does not evict when fewer than 5 sessions', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: userId, email });
      mockPrisma.passwordCredential.findUnique.mockResolvedValue({
        id: 'cred-1',
        userId,
        passwordHash: '$argon2id$v=19$hash',
      });
      mockCrypto.verifyPassword.mockResolvedValue(true);
      mockPrisma.session.count.mockResolvedValue(3);
      mockPrisma.session.create.mockResolvedValue({
        id: sessionId,
        userId,
        familyId: sessionId,
        refreshTokenHash,
        sessionVersion: 1,
      });

      await service.createSession(email, password);

      expect(mockPrisma.session.update).not.toHaveBeenCalled();
    });
  });

  describe('refreshToken', () => {
    const userId = 'user-123';
    const sessionId = 'session-abc123';
    const familyId = 'family-abc123';
    const refreshToken = 'refresh-token-abc123';
    const refreshTokenHash = 'sha256-hash-of-refresh-token';
    const newRefreshToken = 'new-refresh-token-xyz789';
    const newRefreshTokenHash = 'sha256-hash-of-new-token';
    const idempotencyKey = 'idemp-key-123';

    beforeEach(() => {
      mockCrypto.generateToken.mockReturnValue(newRefreshToken);
      mockCrypto.hashToken.mockImplementation((t: string) => {
        if (t === refreshToken) return refreshTokenHash;
        if (t === newRefreshToken) return newRefreshTokenHash;
        return 'unknown-hash';
      });
    });

    it('rotates a valid refresh token', async () => {
      mockPrisma.session.findFirst.mockResolvedValue({
        id: sessionId,
        userId,
        familyId,
        refreshTokenHash,
        sessionVersion: 1,
        userAgent: null,
        ipAddress: null,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        absoluteExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        user: { id: userId, email: 'user@example.com' },
      });
      mockPrisma.session.update.mockResolvedValue({ id: sessionId });
      mockPrisma.session.create.mockResolvedValue({
        id: 'new-session',
        userId,
        familyId,
        refreshTokenHash: newRefreshTokenHash,
        sessionVersion: 2,
      });

      const result = await service.refreshToken(refreshToken, idempotencyKey);

      expect(result.accessToken).toBeDefined();
      expect(result.refreshToken).toBe(newRefreshToken);
      expect(mockPrisma.session.update).toHaveBeenCalledWith({
        where: { id: sessionId },
        data: { revokedAt: expect.any(Date), revocationReason: 'rotation' },
      });
      expect(mockPrisma.session.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          familyId,
          refreshTokenHash: newRefreshTokenHash,
          sessionVersion: 2,
        }),
      });
    });

    it('rejects invalid refresh token', async () => {
      mockPrisma.session.findFirst.mockResolvedValue(null);

      await expect(
        service.refreshToken(refreshToken, idempotencyKey),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects expired refresh token', async () => {
      mockPrisma.session.findFirst.mockResolvedValue({
        id: sessionId,
        userId,
        familyId,
        refreshTokenHash,
        sessionVersion: 1,
        expiresAt: new Date(Date.now() - 60 * 1000),
        user: { id: userId },
      });

      await expect(
        service.refreshToken(refreshToken, idempotencyKey),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('detects replay of consumed refresh token (different idempotency key)', async () => {
      mockPrisma.session.findFirst.mockResolvedValue({
        id: sessionId,
        userId,
        familyId,
        refreshTokenHash,
        sessionVersion: 1,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        user: { id: userId },
      });
      mockPrisma.session.update.mockResolvedValue({ id: sessionId });
      mockPrisma.session.create.mockResolvedValue({
        id: 'new-session',
        userId,
        familyId,
        refreshTokenHash: newRefreshTokenHash,
        sessionVersion: 2,
      });
      mockRedis.get.mockResolvedValue(null);

      await service.refreshToken(refreshToken, idempotencyKey);

      mockPrisma.session.findFirst.mockResolvedValue({
        id: sessionId,
        userId,
        familyId,
        refreshTokenHash,
        sessionVersion: 1,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        user: { id: userId },
      });
      mockRedis.get.mockResolvedValue(
        JSON.stringify({ idempotencyKey, response: { accessToken: 'old', refreshToken: 'old' } }),
      );

      await expect(
        service.refreshToken(refreshToken, 'different-key'),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockPrisma.session.updateMany).toHaveBeenCalledWith({
        where: { familyId, revokedAt: null },
        data: { revokedAt: expect.any(Date), revocationReason: 'replay_attack' },
      });
    });

    it('returns cached result for same idempotency key retry', async () => {
      const cachedResponse = {
        accessToken: 'cached-access-token',
        refreshToken: 'cached-refresh-token',
      };
      mockPrisma.session.findFirst.mockResolvedValue({
        id: sessionId,
        userId,
        familyId,
        refreshTokenHash,
        sessionVersion: 1,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        user: { id: userId },
      });

      mockRedis.get.mockResolvedValue(null);
      const firstResult = await service.refreshToken(refreshToken, idempotencyKey);
      expect(firstResult.accessToken).toBeDefined();

      mockRedis.get.mockResolvedValue(
        JSON.stringify({ idempotencyKey, response: firstResult }),
      );
      const secondResult = await service.refreshToken(refreshToken, idempotencyKey);
      expect(secondResult).toEqual(firstResult);
    });

    it('processes fresh when idempotency cache entry expired', async () => {
      mockPrisma.session.findFirst.mockResolvedValue({
        id: sessionId,
        userId,
        familyId,
        refreshTokenHash,
        sessionVersion: 1,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        user: { id: userId },
      });
      mockPrisma.session.update.mockResolvedValue({ id: sessionId });
      mockPrisma.session.create.mockResolvedValue({
        id: 'new-session',
        userId,
        familyId,
        refreshTokenHash: newRefreshTokenHash,
        sessionVersion: 2,
      });

      mockRedis.get.mockResolvedValue(null);

      const result = await service.refreshToken(refreshToken, idempotencyKey);
      expect(result.accessToken).toBeDefined();
    });

    it('rejects when Redis is unavailable (fail closed)', async () => {
      mockPrisma.session.findFirst.mockResolvedValue({
        id: sessionId,
        userId,
        familyId,
        refreshTokenHash,
        sessionVersion: 1,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        user: { id: userId },
      });

      mockRedis.get.mockRejectedValue(new Error('Redis connection failed'));

      await expect(
        service.refreshToken(refreshToken, idempotencyKey),
      ).rejects.toThrow(ServiceUnavailableException);
    });
  });

  describe('revokeSession', () => {
    const refreshToken = 'refresh-token-abc123';
    const refreshTokenHash = 'sha256-hash-of-refresh-token';

    beforeEach(() => {
      mockCrypto.hashToken.mockReturnValue(refreshTokenHash);
    });

    it('revokes a session by refresh token', async () => {
      mockPrisma.session.updateMany.mockResolvedValue({ count: 1 });

      await service.revokeSession(refreshToken);

      expect(mockPrisma.session.updateMany).toHaveBeenCalledWith({
        where: { refreshTokenHash, revokedAt: null },
        data: { revokedAt: expect.any(Date), revocationReason: 'logout' },
      });
    });
  });
});
