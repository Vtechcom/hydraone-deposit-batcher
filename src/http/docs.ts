// Swagger at /docs: off in production unless `SWAGGER_ENABLED` says otherwise.

import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule, type ApiBodyOptions } from '@nestjs/swagger';
import { z } from 'zod';

export const SIGNATURE_SECURITY = 'signature';

/** The request body as the documentation shows it, from the schema that validates it. */
export function bodySchema(schema: z.ZodType) {
  const json = z.toJSONSchema(schema, { io: 'input', target: 'openapi-3.0' });
  return json as Extract<ApiBodyOptions, { schema: unknown }>['schema'];
}

export function setupDocs(app: INestApplication): void {
  const document = new DocumentBuilder()
    .setTitle('HydraOne deposit batcher')
    .setDescription('Lovelace is a string of digits, a time is ISO 8601. Errors are { error: { code, message } }.')
    .addApiKey(
      {
        type: 'apiKey',
        in: 'header',
        name: 'X-HydraOne-Signature',
        description:
          'hex(HMAC_SHA256(secret, timestamp \\n METHOD \\n path \\n body)), with X-HydraOne-Source, X-HydraOne-Key-Id and X-HydraOne-Timestamp.',
      },
      SIGNATURE_SECURITY,
    )
    .build();
  SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app, document));
}
