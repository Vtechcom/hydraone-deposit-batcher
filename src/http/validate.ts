// Validation with zod. Each field has one message, and the first thing wrong is what is answered.

import type { PipeTransform } from '@nestjs/common';
import { z } from 'zod';
import { BatcherError } from '../ports.ts';
import { badRequest } from './respond.ts';

/** A string that matches `pattern`; anything else is answered with `message`. */
export const text = (pattern: RegExp, message: string) =>
  z.string({ error: message }).regex(pattern, { error: message });

export class ZodPipe<T> implements PipeTransform<unknown, T> {
  private readonly schema: z.ZodType<T>;

  constructor(schema: z.ZodType<T>) {
    this.schema = schema;
  }

  transform(value: unknown): T {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    const { issues } = result.error;
    // A field that is not expected is said before what is wrong with the others.
    const issue = issues.find((entry) => entry.code === 'unrecognized_keys') ?? issues[0]!;
    // The code a player's page knows an address by.
    if (issue.path[0] === 'address') throw new BatcherError('INVALID_ADDRESS', issue.message);
    throw badRequest(issue.message);
  }
}
