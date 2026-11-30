import { Prisma } from '@prisma/client';

/**
 * Emails are compared without caring about capital letters: phones capitalise the first letter,
 * so a student typing "Ahmed@gmail.com" must reach the account saved as "ahmed@gmail.com".
 * New and edited emails are saved lowercase; lookups also match older mixed-case rows.
 */
export function normalizeEmail(value: unknown): unknown {
  return typeof value === 'string' ? value.trim().toLowerCase() : value;
}

/** `where` for finding a user by email regardless of capital letters. */
export function emailWhere(email: string): Prisma.UserWhereInput {
  return { email: { equals: email.trim(), mode: 'insensitive' } };
}
