// The API the HydraOne portal calls (spec §9.3). Every request carries an HMAC over the
// timestamp, the method, the path of the request line and the exact bytes of the body; a guard
// checks it before anything reads what the body says.

import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  All,
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Param,
  Put,
  Req,
  UseGuards,
  UseInterceptors,
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  type NestInterceptor,
  type PipeTransform,
} from '@nestjs/common';
import { ApiBody, ApiExcludeEndpoint, ApiSecurity, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { of, type Observable } from 'rxjs';
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { GameRegistry, ListedGame, SeenSignature } from '../games/registry.ts';
import type { BatcherCore, OperatorWarning } from '../ports.ts';
import { BATCHER_CORE, CLOCK, CONFIG, GAME_REGISTRY, OPERATOR_WARNINGS } from '../tokens.ts';
import { bodySchema, SIGNATURE_SECURITY } from './docs.ts';
import { ActiveGuard } from './guards.ts';
import { parseJson, readBody, requireJsonType, SLUG } from './input.ts';
import { badRequest, HttpError, notFound } from './respond.ts';
import { statsJson, statusJson } from './serialize.ts';
import { text, ZodPipe } from './validate.ts';

const TOLERANCE_SECONDS = 300;
const BODY_LIMIT = 2 * 1024 * 1024;
const MAX_GAMES = 5_000;
const MAX_ORIGINS = 100;

export function signAdminRequest(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  body: Buffer | string,
): Buffer {
  return createHmac('sha256', secret).update(`${timestamp}\n${method}\n${path}\n`).update(body).digest();
}

// ---- the signature -------------------------------------------------------------------------

type AdminRequest = Request & { rawBody?: Buffer; seen?: SeenSignature };
const requestOf = (context: ExecutionContext) => context.switchToHttp().getRequest<AdminRequest>();

const unauthorized = () => new HttpError(401, 'UNAUTHORIZED', 'The request is not signed correctly.');

/** Without the portal's key the whole group answers 404. */
@Injectable()
class AdminSignatureGuard implements CanActivate {
  private readonly controlPlane: Config['controlPlane'];
  private readonly registry: GameRegistry | null;
  private readonly now: () => number;

  constructor(
    @Inject(CONFIG) config: Pick<Config, 'controlPlane'>,
    @Inject(GAME_REGISTRY) registry: GameRegistry | null,
    @Inject(CLOCK) now: () => number,
  ) {
    this.controlPlane = config.controlPlane;
    this.registry = registry;
    this.now = now;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.controlPlane || !this.registry) throw notFound();
    const { keyId, secret } = this.controlPlane;
    const request = requestOf(context);
    const header = (name: string) => {
      const value = request.headers[name];
      return typeof value === 'string' ? value : '';
    };
    const timestamp = header('x-hydraone-timestamp');
    const signature = header('x-hydraone-signature');
    // What can be refused without reading the body is refused first.
    if (
      header('x-hydraone-source') !== 'control-plane' ||
      header('x-hydraone-key-id') !== keyId ||
      !/^\d{1,12}$/.test(timestamp) ||
      Math.abs(this.now() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS ||
      !/^[0-9a-f]{64}$/.test(signature)
    ) {
      throw unauthorized();
    }
    request.rawBody = await readBody(request, BODY_LIMIT);
    const expected = signAdminRequest(secret, timestamp, request.method, request.originalUrl, request.rawBody);
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw unauthorized();
    request.seen = { signature, expiresAt: (Number(timestamp) + TOLERANCE_SECONDS) * 1000 };
    return true;
  }
}

class SlugPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (typeof value !== 'string' || !SLUG.test(value)) throw badRequest('Not the slug of a game.');
    return value;
  }
}

/** Express gives a `GET` route to `HEAD` too; this API has no `HEAD`. */
class NoHeadGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (requestOf(context).method === 'HEAD') throw notFound();
    return true;
  }
}

/**
 * A change is applied once. Sent again, within the window, it is answered and changes nothing, so
 * that a captured one cannot bring back a list or a state that was replaced. A new one has its
 * bytes read as JSON here, after the signature.
 */
@Injectable()
class SignedChange implements NestInterceptor {
  private readonly registry: GameRegistry | null;
  private readonly now: () => number;

  constructor(@Inject(GAME_REGISTRY) registry: GameRegistry | null, @Inject(CLOCK) now: () => number) {
    this.registry = registry;
    this.now = now;
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = requestOf(context);
    if (this.registry!.wasApplied(request.seen!.signature, this.now())) return of({});
    requireJsonType(request);
    request.body = parseJson(request.rawBody!);
    // Before what the body says: pipes of one handler run in no order that can be relied on.
    const { slug } = request.params;
    if (slug !== undefined) new SlugPipe().transform(slug);
    return next.handle();
  }
}

// ---- what the portal sends ------------------------------------------------------------------

// A field nobody here knows is ignored, so that the portal can add one without breaking a
// batcher that is not upgraded yet. A known field of the wrong type, or missing, is refused.

const ORIGINS = '"origins" must be a list of origins, such as https://play.example.com.';
const REVISION = '"revision" must be a whole number.';
const isOrigin = (origin: string) => URL.canParse(origin) && /^https?:/.test(origin) && new URL(origin).origin === origin;

const gameFields = {
  studioId: text(/^[A-Za-z0-9_-]{1,64}$/, '"studioId" must be an id.'),
  enabled: z.boolean({ error: '"enabled" must be true or false.' }),
  revision: z.int({ error: REVISION }).min(0, { error: REVISION }),
  origins: z
    .array(z.string({ error: ORIGINS }).refine(isOrigin, { error: ORIGINS }), { error: ORIGINS })
    .max(MAX_ORIGINS, { error: ORIGINS }),
};
const gameBody = z.object(gameFields, { error: 'The body must be a JSON object.' });
const listedGame = z.object(
  { slug: text(SLUG, '"slug" must be the slug of a game.'), ...gameFields },
  { error: 'A game must be a JSON object.' },
);
const LIST = '"games" must be a list.';
const listBody = z.object(
  {
    games: z
      .array(listedGame, { error: LIST })
      .max(MAX_GAMES, { error: LIST })
      .refine((games) => new Set(games.map((game) => game.slug)).size === games.length, {
        error: 'A game is listed twice.',
      }),
  },
  { error: 'The body must be a JSON object.' },
);

// ---- the routes -----------------------------------------------------------------------------

@ApiTags('admin')
@ApiSecurity(SIGNATURE_SECURITY)
@Controller('v1/admin')
@UseGuards(AdminSignatureGuard, ActiveGuard, NoHeadGuard)
class AdminController {
  private readonly core: BatcherCore;
  private readonly registry: GameRegistry | null;
  private readonly warnings: () => OperatorWarning[];

  constructor(
    @Inject(BATCHER_CORE) core: BatcherCore,
    @Inject(GAME_REGISTRY) registry: GameRegistry | null,
    @Inject(OPERATOR_WARNINGS) warnings: () => OperatorWarning[],
  ) {
    this.core = core;
    this.registry = registry;
    this.warnings = warnings;
  }

  @Get('status')
  async status() {
    const status = await this.core.operatorStatus();
    return statusJson({ ...status, warnings: [...status.warnings, ...this.warnings()] });
  }

  @Get('games/:slug/stats')
  async stats(@Param('slug', new SlugPipe()) slug: string) {
    return statsJson(await this.core.gameStats(slug));
  }

  @Put('games')
  @UseInterceptors(SignedChange)
  @ApiBody({ schema: bodySchema(listBody) })
  replace(@Req() request: AdminRequest, @Body(new ZodPipe(listBody)) body: z.output<typeof listBody>) {
    this.registry!.replace(body.games, request.seen);
    return {};
  }

  @Put('games/:slug')
  @UseInterceptors(SignedChange)
  @ApiBody({ schema: bodySchema(gameBody) })
  put(
    @Req() request: AdminRequest,
    @Param('slug') slug: string,
    @Body(new ZodPipe(gameBody)) body: z.output<typeof gameBody>,
  ) {
    const game: ListedGame = { slug, ...body };
    this.registry!.put(game, request.seen);
    return {};
  }

  /** Any other path or method of the group: still signed first, then 404. Declared last. */
  @All(['', '{*rest}'])
  @ApiExcludeEndpoint()
  unknown(): never {
    throw notFound();
  }
}

@Module({
  controllers: [AdminController],
  providers: [ActiveGuard, AdminSignatureGuard, SignedChange],
})
export class AdminModule {}
