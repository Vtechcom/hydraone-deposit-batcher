// The routes of the console (console-api.md): everything under /admin. Without `ADMIN_PASSWORD`
// there is no console and all of it is 404. All but the login and the page need the session
// cookie, and every write an `Origin` equal to the page's own.

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Put,
  Req,
  Res,
  SetMetadata,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiExcludeController } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { BatchKind, Overview, Text } from '../console/contract.ts';
import { isLoopback, type Config } from '../config.ts';
import { cutHex, text } from '../core/record.ts';
import type { ConsoleCore, OperatorWarning, WalletState } from '../ports.ts';
import type { Settings } from '../settings/service.ts';
import { CONFIG, CONSOLE } from '../tokens.ts';
import { SESSION_MS, type ConsoleAuth } from './console-auth.ts';
import { PAGE_HEADERS, type PageFile } from './console-page.ts';
import { parseJson, readBody, requireJsonType, TX_ID } from './input.ts';
import { clientAddress } from './limits.ts';
import { badRequest, HttpError, notFound } from './respond.ts';

/** What the console is made of; null while there is no `ADMIN_PASSWORD`. */
export interface ConsoleBackend {
  password: string;
  core: ConsoleCore;
  settings: Settings;
  auth: ConsoleAuth;
  page: ReadonlyMap<string, PageFile>;
  version: string;
  startedAt: number;
  /** Takes the secrets out of a text. */
  redact: (text: string) => string;
  /** What the HTTP side has to say: the webhook, and what the settings left out. */
  warnings: () => (OperatorWarning | Text)[];
}

const COOKIE = 'batcher_session';
const SMALL_BODY = 2 * 1024;
const CHANGES_BODY = 64 * 1024;

const cookieOf = (request: Request): string => {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === COOKIE) return value.join('=');
  }
  return '';
};

const cookie = (value: string, seconds: number) =>
  `${COOKIE}=${value}; Path=/admin; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Strict`;

/** Before the router: the headers of everything under /admin, and the page's files. */
export function consoleEdge(backend: ConsoleBackend) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const at = request.url.indexOf('?');
    const path = at < 0 ? request.url : request.url.slice(0, at);
    if (path !== '/admin' && !path.startsWith('/admin/')) return next();
    for (const [name, value] of Object.entries(PAGE_HEADERS)) response.setHeader(name, value);
    if (request.method !== 'GET' && request.method !== 'HEAD') return next();
    // The page names its files relative to the slash.
    if (path === '/admin') {
      response.writeHead(308, { location: '/admin/' });
      response.end();
      return;
    }
    const file = backend.page.get(path);
    if (!file) return next();
    response.writeHead(200, { 'content-type': file.type, 'content-length': file.body.length });
    response.end(request.method === 'HEAD' ? undefined : file.body);
  };
}

// ---- guards ------------------------------------------------------------------------------------

const PUBLIC = Symbol('Public');

/**
 * No console: 404. Then, for a write, the `Origin`; then, but for the login, the session.
 */
@Injectable()
class ConsoleGuard implements CanActivate {
  private readonly backend: ConsoleBackend | null;
  private readonly reflector: Reflector;

  constructor(@Inject(CONSOLE) backend: ConsoleBackend | null, @Inject(Reflector) reflector: Reflector) {
    this.backend = backend;
    this.reflector = reflector;
  }

  canActivate(context: ExecutionContext): boolean {
    if (!this.backend) throw notFound();
    const request = context.switchToHttp().getRequest<Request>();
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      // The host of the page is the host asked for: a proxy in front passes it on. TLS ends at
      // the proxy, so the scheme of the request says nothing: the page's own must be `https`, or
      // the password would have crossed the network in the clear.
      const { origin, host } = request.headers;
      const page = origin && URL.canParse(origin) ? new URL(origin) : null;
      if (!page || page.host !== host || (page.protocol !== 'https:' && !isLoopback(page.hostname))) {
        throw new HttpError(403, 'FORBIDDEN', 'The request does not come from the console’s page over HTTPS.');
      }
    }
    if (this.reflector.get<boolean>(PUBLIC, context.getHandler())) return true;
    if (this.backend.auth.session(cookieOf(request)) === null) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Log in first.');
    }
    return true;
  }
}

/** A guard, so that nothing is read before the guard above has let the request in. */
class JsonBody implements CanActivate {
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    requireJsonType(request);
    request.body = parseJson(await readBody(request, this.limit));
    return true;
  }
}

// ---- what a request may say --------------------------------------------------------------------

const read = <T>(schema: z.ZodType<T>, value: unknown, message: string): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw badRequest(message);
  return result.data;
};

const loginBody = z.strictObject({ password: z.string().max(1000) });
const changesBody = z.strictObject({ changes: z.record(z.string().max(64), z.string().nullable()) });

const positive = z
  .string()
  .regex(/^[1-9]\d{0,14}$/)
  .transform(Number);
const limit = positive.refine((n) => n <= 200).default(50);
const KINDS = [
  'deposit',
  'withdraw-head',
  'withdraw-l1',
  'recover',
  'fee-refund',
  'reference',
  'collateral',
] as const satisfies readonly BatchKind[];

const cyclesQuery = z.strictObject({
  filter: z.enum(['all', 'work', 'error']).default('all'),
  before: positive.optional(),
  limit,
});
const batchesQuery = z.strictObject({
  kind: z.enum(KINDS).optional(),
  state: z.enum(['open', 'closed']).optional(),
  before: positive.optional(),
  limit,
});
const changesQuery = z.strictObject({ before: positive.optional(), limit });

/** The query as it was sent, without the empty parameters of a form. */
const queryOf = (request: Request): Record<string, string> => {
  const at = request.originalUrl.indexOf('?');
  const query = new URLSearchParams(at < 0 ? '' : request.originalUrl.slice(at + 1));
  return Object.fromEntries([...query].filter(([, value]) => value !== ''));
};

const query = <T>(schema: z.ZodType<T>, request: Request): T =>
  read(schema, queryOf(request), 'The query has a parameter that is not expected, or a wrong value.');

// ---- the overview ------------------------------------------------------------------------------

/** As the page translates it, with the secrets and any signed transaction taken out. */
function warningText(warning: OperatorWarning | Text, redact: (value: string) => string): Text {
  const clean = (value: string) => cutHex(redact(value));
  const params = Object.entries(warning.params ?? {}).map(
    ([name, value]) => [name, typeof value === 'string' ? clean(value) : value] as const,
  );
  const code = ('textCode' in warning ? warning.textCode : undefined) ?? warning.code;
  return text(code, clean(warning.message), Object.fromEntries(params));
}

export function overviewOf(backend: ConsoleBackend, config: Config): Overview {
  const { core, redact } = backend;
  const snapshot = core.snapshot();
  const { history } = core;
  const wallet = (w: WalletState) => ({
    address: w.address,
    free: w.free === null ? null : String(w.free),
    warnBelow: String(w.warnBelow),
    pauseBelow: String(w.pauseBelow),
  });
  return {
    now: Date.now(),
    version: backend.version,
    active: core.isActive(),
    startedAt: backend.startedAt,
    head: { ...snapshot.head, url: new URL(config.hydra.url).host },
    depositsPaused: snapshot.depositsPaused,
    wallets: {
      fee: wallet(snapshot.wallets.fee),
      node: wallet(snapshot.wallets.node),
      feePot: snapshot.wallets.feePot === null ? null : String(snapshot.wallets.feePot),
    },
    warnings: [...snapshot.warnings, ...backend.warnings()].map((warning) => warningText(warning, redact)),
    queue: snapshot.queue,
    openBatches: history.batches({ state: 'open', limit: 100 }).items,
    cycle: history.running(),
    lastCycle: history.lastCycle(),
    nextCycleAt: snapshot.nextCycleAt,
  };
}

// ---- the routes --------------------------------------------------------------------------------

@ApiExcludeController()
@Controller('admin/api')
@UseGuards(ConsoleGuard)
class ConsoleController {
  private readonly backend: ConsoleBackend;
  private readonly config: Config;

  constructor(@Inject(CONSOLE) backend: ConsoleBackend, @Inject(CONFIG) config: Config) {
    this.backend = backend;
    this.config = config;
  }

  @Post('login')
  @HttpCode(204)
  @SetMetadata(PUBLIC, true)
  @UseGuards(new JsonBody(SMALL_BODY))
  login(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response): void {
    const { password } = read(loginBody, body, 'Send { "password": "..." }.');
    const client = clientAddress(request, this.config.trustedProxyHeader);
    const { token } = this.backend.auth.login(password, this.backend.password, client);
    response.setHeader('set-cookie', cookie(token, SESSION_MS / 1000));
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Req() request: Request, @Res({ passthrough: true }) response: Response): void {
    this.backend.auth.logout(cookieOf(request));
    response.setHeader('set-cookie', cookie('', 0));
  }

  @Get('session')
  session(@Req() request: Request) {
    return { expiresAt: this.backend.auth.session(cookieOf(request)) };
  }

  @Get('overview')
  overview() {
    return overviewOf(this.backend, this.config);
  }

  @Get('cycles')
  cycles(@Req() request: Request) {
    const { filter, before, limit } = query(cyclesQuery, request);
    return this.backend.core.history.cycles(filter, before, limit);
  }

  @Get('cycles/:id')
  cycle(@Param('id') id: string) {
    const cycle = this.backend.core.history.cycle(read(positive, id, 'A cycle id is a number.'));
    if (!cycle) throw notFound();
    return cycle;
  }

  @Get('batches')
  batches(@Req() request: Request) {
    const { kind, state, before, limit } = query(batchesQuery, request);
    return this.backend.core.history.batches({
      limit,
      ...(kind !== undefined && { kind }),
      ...(state !== undefined && { state }),
      ...(before !== undefined && { before }),
    });
  }

  @Get('batches/:txId')
  batch(@Param('txId') txId: string) {
    const batch = TX_ID.test(txId) ? this.backend.core.history.batchByTx(txId) : null;
    if (!batch) throw notFound();
    return batch;
  }

  @Get('settings')
  settings() {
    return this.backend.settings.view();
  }

  @Get('settings/changes')
  changes(@Req() request: Request) {
    const { before, limit } = query(changesQuery, request);
    return this.backend.settings.changes(before, limit);
  }

  @Post('settings/test')
  @HttpCode(200)
  @UseGuards(new JsonBody(CHANGES_BODY))
  test(@Body() body: unknown) {
    return this.backend.settings.test(read(changesBody, body, 'Send { "changes": { name: value or null } }.').changes);
  }

  @Put('settings')
  @UseGuards(new JsonBody(CHANGES_BODY))
  save(@Body() body: unknown) {
    return this.backend.settings.save(read(changesBody, body, 'Send { "changes": { name: value or null } }.').changes);
  }
}

@Module({
  controllers: [ConsoleController],
  providers: [ConsoleGuard],
})
export class ConsoleModule {}
