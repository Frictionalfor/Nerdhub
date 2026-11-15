/**
 * Shared validation contracts for session lifecycle operations.
 *
 * These schemas are consumed by the NestJS API (and mirrored by the API client)
 * to keep validation rules consistent across the monorepo.
 */
import { z } from 'zod';

/** Session creation request body. */
export const sessionCreateSchema = z.object({
  email: z.string().email({ message: 'Invalid email address' }),
  password: z.string().min(12, { message: 'Password must be at least 12 characters' }),
});

export type SessionCreateInput = z.infer<typeof sessionCreateSchema>;

/** Session creation response envelope data. */
export interface SessionCreateResponse {
  accessToken: string;
  refreshToken: string;
}

/** Session refresh request body. */
export const sessionRefreshSchema = z.object({
  refreshToken: z.string().min(1, { message: 'Refresh token is required' }),
  idempotencyKey: z.string().min(1, { message: 'Idempotency key is required' }),
});

export type SessionRefreshInput = z.infer<typeof sessionRefreshSchema>;

/** Session refresh response envelope data. */
export interface SessionRefreshResponse {
  accessToken: string;
  refreshToken: string;
}

/** Session revocation (logout) request body. */
export const sessionRevokeSchema = z.object({
  refreshToken: z.string().min(1, { message: 'Refresh token is required' }),
});

export type SessionRevokeInput = z.infer<typeof sessionRevokeSchema>;

/** Session revocation response envelope data. */
export interface SessionRevokeResponse {
  revoked: boolean;
}
