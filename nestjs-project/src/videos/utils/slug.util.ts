import { randomBytes } from 'crypto';

const SLUG_LENGTH = 11;

/**
 * Generates an 11-character URL-safe Base64url identifier (~66 bits of entropy).
 */
export function generateVideoSlug(): string {
  return randomBytes(9).toString('base64url').slice(0, SLUG_LENGTH);
}
