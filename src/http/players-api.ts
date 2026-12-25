// The API players' browsers call (spec §7.1). It needs no token: what a player may do is decided
// by their signature and by the contract.
//
// The order in which a request is refused: unknown path or method (edge.ts), the limit of the
// client, the lease, the body, and only then what it says.

import {
  Body,
  Controller,
  createParamDecorator,
  Get,
  Headers,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  SetMetadata,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
  type PipeTransform,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiBody, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { BatcherCore } from '../ports.ts';
import { BATCHER_CORE, CLOCK, CONFIG } from '../tokens.ts';
import { bodySchema } from './docs.ts';
import { ActiveGuard } from './guards.ts';
import { parseJson, readBody, requireJsonType, SLUG, TX_ID } from './input.ts';
import { clientAddress, createRateLimiter, type RateLimiter } from './limits.ts';
import { badRequest, notFound } from './respond.ts';
import { builtJson, depositJson, infoJson, transferJson } from './serialize.ts';
import { text, ZodPipe } from './validate.ts';

const SMALL_BODY = 4 * 1024;
/** A signed transaction as hex in JSON: several times the ledger's usual 16 kB limit. */
const TRANSACTION_BODY = 128 * 1024;

/** The paths of this API and their one method, for what is answered before any controller. */
export const PLAYER_ROUTES: readonly (readonly [method: 'GET' | 'POST', path: RegExp])[] = [
  ['GET', /^\/v1\/info$/],
  ['POST', /^\/v1\/deposits$/],
  ['POST', /^\/v1\/withdrawals$/],
  ['POST', /^\/v1\/refunds$/],
  ['POST', /^\/v1\/transactions\/[^/]*\/submit$/],
  ['GET', /^\/v1\/transfers\/[^/]*$/],
  ['GET', /^\/v1\/transfers$/],
];

// ---- what a request may say: these fields and no others -----------------------------------

const request = <S extends z.ZodRawShape>(shape: S) =>
  z.strictObject(shape, {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `The body has a field that is not expected; expected: ${Object.keys(shape).join(', ')}.`
        : 'The body must be a JSON object.',
  });

// The core checks the address itself; this only keeps rubbish out of it.
const address = text(/^addr_test1[0-9a-z]{20,200}$/, 'Expected a Cardano preprod payment address.');
const AMOUNT = 'Amounts are lovelace, as a string of digits.';
const lovelace = text(/^(0|[1-9]\d{0,18})$/, AMOUNT).transform(BigInt);
const game = text(SLUG, '"game" must be the slug of a game.').optional();

const depositRequest = request({ address, amount: lovelace, game });
const withdrawalRequest = request({
  address,
  amount: z.union([z.literal('all'), lovelace], { error: AMOUNT }),
  game,
});
const refundRequest = request({ ref: text(/^[0-9a-f]{64}#(0|[1-9]\d{0,4})$/, '"ref" must be txHash#index.') });
const submitRequest = request({ txCbor: text(/^(?:[0-9a-fA-F]{2})+$/, '"txCbor" must be hex.') });

const TX_ID_MESSAGE = 'A transaction id is 64 lower case hex characters.';

class TxIdPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (typeof value !== 'string' || !TX_ID.test(value)) throw badRequest(TX_ID_MESSAGE);
    return value;
  }
}

/** `?address=` and nothing else, read from the request line as it was sent. */
const RawQuery = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const url = context.switchToHttp().getRequest<Request>().originalUrl;
  const at = url.indexOf('?');
  return new URLSearchParams(at < 0 ? '' : url.slice(at + 1));
});

class AddressQueryPipe implements PipeTransform<URLSearchParams, string> {
  transform(query: URLSearchParams): string {
    const [first, ...rest] = [...query];
    if (first?.[0] !== 'address' || rest.length > 0) throw badRequest('Expected ?address=.');
    return new ZodPipe(z.object({ address })).transform({ address: first[1] }).address;
  }
}

// ---- rate limits and the body, in guards ---------------------------------------------------

interface Limits {
  byClient: RateLimiter;
  /** Apart, so that asking for deposits in someone's name does not stop their withdrawals. */
  deposits: RateLimiter;
  withdrawals: RateLimiter;
}
const LIMITS = Symbol('Limits');

type PlayerRequest = Request & { clientKey?: string };
const requestOf = (context: ExecutionContext) => context.switchToHttp().getRequest<PlayerRequest>();

@Injectable()
class ClientLimitGuard implements CanActivate {
  private readonly limits: Limits;
  private readonly config: Pick<Config, 'trustedProxyHeader'>;

  constructor(@Inject(LIMITS) limits: Limits, @Inject(CONFIG) config: Pick<Config, 'trustedProxyHeader'>) {
    this.limits = limits;
    this.config = config;
  }

  canActivate(context: ExecutionContext): boolean {
    const incoming = requestOf(context);
    incoming.clientKey = clientAddress(incoming, this.config.trustedProxyHeader);
    this.limits.byClient.take(incoming.clientKey);
    return true;
  }
}

/** A guard, so that a wrong transaction id is said before anything about the body. */
class TxIdGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    new TxIdPipe().transform(requestOf(context).params['txId']);
    return true;
  }
}

class JsonBodyGuard implements CanActivate {
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const incoming = requestOf(context);
    requireJsonType(incoming);
    incoming.body = parseJson(await readBody(incoming, this.limit));
    return true;
  }
}

interface WalletRule {
  bucket: 'deposits' | 'withdrawals';
  schema: z.ZodType<{ address: string }>;
}
const WALLET_RULE = Symbol('WalletRule');
const WalletLimited = (rule: WalletRule) => SetMetadata(WALLET_RULE, rule);

/**
 * A wallet's address is public, so its limit counts per client: somebody else asking in its name
 * uses up their own share and not the player's. A request that will be refused is not counted.
 */
@Injectable()
class WalletLimitGuard implements CanActivate {
  private readonly limits: Limits;
  private readonly reflector: Reflector;

  constructor(@Inject(LIMITS) limits: Limits, @Inject(Reflector) reflector: Reflector) {
    this.limits = limits;
    this.reflector = reflector;
  }

  canActivate(context: ExecutionContext): boolean {
    const { bucket, schema } = this.reflector.get<WalletRule>(WALLET_RULE, context.getHandler());
    const incoming = requestOf(context);
    const body = schema.safeParse(incoming.body);
    if (body.success) this.limits[bucket].take(`${incoming.clientKey} ${body.data.address}`);
    return true;
  }
}

// ---- the routes ----------------------------------------------------------------------------

@ApiTags('players')
@Controller('v1')
@UseGuards(ClientLimitGuard, ActiveGuard)
class PlayersController {
  private readonly core: BatcherCore;

  constructor(@Inject(BATCHER_CORE) core: BatcherCore) {
    this.core = core;
  }

  @Get('info')
  async info() {
    return infoJson(await this.core.info());
  }

  @Post('deposits')
  @HttpCode(200)
  @UseGuards(new JsonBodyGuard(SMALL_BODY), WalletLimitGuard)
  @WalletLimited({ bucket: 'deposits', schema: depositRequest })
  @ApiBody({ schema: bodySchema(depositRequest) })
  async deposit(
    @Body(new ZodPipe(depositRequest)) body: z.output<typeof depositRequest>,
    @Headers('origin') origin: string | undefined,
  ) {
    // The core asks `GameGate` whether this game and origin may deposit.
    return depositJson(await this.core.buildDeposit({ ...body, ...(origin !== undefined && { origin }) }));
  }

  @Post('withdrawals')
  @HttpCode(200)
  @UseGuards(new JsonBodyGuard(SMALL_BODY), WalletLimitGuard)
  @WalletLimited({ bucket: 'withdrawals', schema: withdrawalRequest })
  @ApiBody({ schema: bodySchema(withdrawalRequest) })
  async withdraw(@Body(new ZodPipe(withdrawalRequest)) body: z.output<typeof withdrawalRequest>) {
    return builtJson(await this.core.buildWithdrawal(body));
  }

  @Post('refunds')
  @HttpCode(200)
  @UseGuards(new JsonBodyGuard(SMALL_BODY))
  @ApiBody({ schema: bodySchema(refundRequest) })
  async refund(@Body(new ZodPipe(refundRequest)) body: z.output<typeof refundRequest>) {
    return builtJson(await this.core.buildRefund(body));
  }

  @Post('transactions/:txId/submit')
  @HttpCode(200)
  @UseGuards(TxIdGuard, new JsonBodyGuard(TRANSACTION_BODY))
  @ApiBody({ schema: bodySchema(submitRequest) })
  async submit(
    @Param('txId') txId: string,
    @Body(new ZodPipe(submitRequest)) body: z.output<typeof submitRequest>,
  ) {
    const result = await this.core.submit({ txId, txCbor: body.txCbor });
    return { txId: result.txId };
  }

  @Get('transfers/:txId')
  async transfer(@Param('txId', new TxIdPipe()) txId: string) {
    const transfer = await this.core.transfer(txId);
    if (!transfer) throw notFound();
    return transferJson(transfer);
  }

  @Get('transfers')
  @ApiQuery({ name: 'address', type: String })
  async transfers(@RawQuery(new AddressQueryPipe()) wallet: string) {
    return { transfers: (await this.core.transfers(wallet)).map(transferJson) };
  }
}

@Module({
  controllers: [PlayersController],
  providers: [
    ActiveGuard,
    ClientLimitGuard,
    WalletLimitGuard,
    {
      provide: LIMITS,
      inject: [CONFIG, CLOCK],
      // The limits are read from the configuration each time: they may change while running.
      useFactory: (config: Pick<Config, 'rateLimit'>, now: () => number): Limits => ({
        byClient: createRateLimiter(() => config.rateLimit.ipPerMinute, now),
        deposits: createRateLimiter(() => config.rateLimit.addressPerMinute, now),
        withdrawals: createRateLimiter(() => config.rateLimit.addressPerMinute, now),
      }),
    },
  ],
})
export class PlayersModule {}
