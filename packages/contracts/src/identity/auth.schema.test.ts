import { describe, expect, it } from 'vitest';
import {
  emailSchema,
  passwordSchema,
  handleSchema,
  registerSchema,
  loginSchema,
  type RegisterInput,
  type LoginInput,
} from './auth.schema';

/**
 * Unit tests for shared identity validation contracts (Zod schemas).
 *
 * Covers: email, password (NIST SP 800-63B length policy), handle (M1-P-04
 * regex + reserved names + normalization), and composite registration/login
 * schemas.
 */
describe('identity contracts', () => {
  describe('emailSchema', () => {
    it('accepts valid emails', () => {
      expect(emailSchema.parse('nerd@example.com')).toBe('nerd@example.com');
      expect(emailSchema.parse('a.b+tag@sub.example.org')).toBe('a.b+tag@sub.example.org');
    });

    it('trims and lowercases email addresses', () => {
      expect(emailSchema.parse('  Nerd@Example.COM  ')).toBe('nerd@example.com');
      expect(emailSchema.parse('\tUSER@Domain.ORG\n')).toBe('user@domain.org');
    });

    it('rejects invalid emails', () => {
      expect(() => emailSchema.parse('not-an-email')).toThrow();
      expect(() => emailSchema.parse('missing@domain')).toThrow();
      expect(() => emailSchema.parse('@example.com')).toThrow();
      expect(() => emailSchema.parse('')).toThrow();
    });
  });

  describe('passwordSchema', () => {
    it('accepts passwords >= 12 and <= 128 chars', () => {
      expect(passwordSchema.parse('correct-password-12345')).toBe('correct-password-12345');
      expect(passwordSchema.parse('a'.repeat(12))).toBe('a'.repeat(12));
      expect(passwordSchema.parse('a'.repeat(128))).toBe('a'.repeat(128));
    });

    it('rejects passwords shorter than 12 chars', () => {
      expect(() => passwordSchema.parse('short123')).toThrow();
      expect(() => passwordSchema.parse('12345678901')).toThrow(); // 11 chars
    });

    it('rejects passwords longer than 128 chars', () => {
      expect(() => passwordSchema.parse('a'.repeat(129))).toThrow();
    });

    it('does not require arbitrary complexity (NIST SP 800-63B)', () => {
      // Lowercase-only, no digits/symbols is acceptable if long enough.
      expect(passwordSchema.parse('aaaaaaaaaaaa')).toBe('aaaaaaaaaaaa');
    });
  });

  describe('handleSchema', () => {
    it('accepts valid handles', () => {
      expect(handleSchema.parse('nerd')).toBe('nerd');
      expect(handleSchema.parse('a_b_c')).toBe('a_b_c');
      expect(handleSchema.parse('x12345678901234567890123456789')).toBe(
        'x12345678901234567890123456789'
      ); // 30 chars
    });

    it('normalizes handles to lowercase and trims whitespace', () => {
      expect(handleSchema.parse('  Nerd_Hub  ')).toBe('nerd_hub');
      expect(handleSchema.parse('\tALICE_01\n')).toBe('alice_01');
      expect(handleSchema.parse('New_User')).toBe('new_user');
    });

    it('rejects handles shorter than 3 or longer than 30', () => {
      expect(() => handleSchema.parse('ab')).toThrow();
      expect(() => handleSchema.parse('a'.repeat(31))).toThrow();
    });

    it('normalizes uppercase handles to lowercase', () => {
      expect(handleSchema.parse('Nerd')).toBe('nerd');
      expect(handleSchema.parse('New_User')).toBe('new_user');
    });

    it('rejects spaces, hyphens, dots, and other invalid characters', () => {
      expect(() => handleSchema.parse('nerd hub')).toThrow();
      expect(() => handleSchema.parse('nerd-hub')).toThrow();
      expect(() => handleSchema.parse('nerd.hub')).toThrow();
    });

    it('rejects reserved administrative handles', () => {
      for (const reserved of [
        'admin',
        'root',
        'support',
        'nerdhub',
        'api',
        'mod',
        'system',
        'security',
        'staff',
        'help',
      ]) {
        expect(() => handleSchema.parse(reserved)).toThrow();
        expect(() => handleSchema.parse(reserved.toUpperCase())).toThrow();
        expect(() => handleSchema.parse(`  ${reserved}  `)).toThrow();
      }
    });
  });

  describe('registerSchema', () => {
    it('accepts a valid registration payload', () => {
      const input: RegisterInput = {
        email: 'nerd@example.com',
        password: 'correct-password-12345',
        handle: 'nerd_hub',
      };
      const parsed = registerSchema.parse(input);
      expect(parsed).toEqual(input);
    });

    it('normalizes email and handle on registration', () => {
      const parsed = registerSchema.parse({
        email: '  Nerd@Example.COM  ',
        password: 'correct-password-12345',
        handle: '  Nerd_Hub  ',
      });
      expect(parsed.email).toBe('nerd@example.com');
      expect(parsed.handle).toBe('nerd_hub');
    });

    it('rejects missing fields', () => {
      expect(() => registerSchema.parse({ email: 'nerd@example.com' })).toThrow();
      expect(() => registerSchema.parse({ password: 'correct-password-12345' })).toThrow();
    });
  });

  describe('loginSchema', () => {
    it('accepts a valid login payload', () => {
      const input: LoginInput = {
        email: 'nerd@example.com',
        password: 'correct-password-12345',
      };
      const parsed = loginSchema.parse(input);
      expect(parsed).toEqual(input);
    });

    it('normalizes email on login', () => {
      const parsed = loginSchema.parse({
        email: '  Nerd@Example.COM  ',
        password: 'correct-password-12345',
      });
      expect(parsed.email).toBe('nerd@example.com');
    });

    it('rejects a login with an invalid password length', () => {
      expect(() => loginSchema.parse({ email: 'nerd@example.com', password: 'short' })).toThrow();
    });
  });
});
