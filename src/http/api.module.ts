// The HTTP side: `/healthz`, the players' API and the admin API, with one way out for errors.
// It asks for the tokens of tokens.ts, which whoever starts it provides in a global module.

import {
  All,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import type { Response } from 'express';
import type { Observable } from 'rxjs';
import type { BatcherCore } from '../ports.ts';
import { BATCHER_CORE } from '../tokens.ts';
import { AdminModule } from './admin-api.ts';
import { ConsoleModule } from './console-api.ts';
import { PlayersModule } from './players-api.ts';
import { ErrorFilter, JSON_HEADERS } from './respond.ts';

@Controller('healthz')
class HealthController {
  private readonly core: BatcherCore;

  constructor(@Inject(BATCHER_CORE) core: BatcherCore) {
    this.core = core;
  }

  /** 200 while the process lives; a closed head or an empty fee wallet is not a reason to restart it. */
  @Get()
  health() {
    return { status: 'ok', active: this.core.isActive() };
  }

  /** And whatever the method: not something to tell apart for a health check. */
  @All()
  @HttpCode(200)
  @ApiExcludeEndpoint()
  otherMethods() {
    return this.health();
  }
}

@Injectable()
class AnswerHeaders implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const response = context.switchToHttp().getResponse<Response>();
    for (const [name, value] of Object.entries(JSON_HEADERS)) response.setHeader(name, value);
    return next.handle();
  }
}

@Module({
  imports: [PlayersModule, AdminModule, ConsoleModule],
  controllers: [HealthController],
  providers: [
    { provide: APP_FILTER, useClass: ErrorFilter },
    { provide: APP_INTERCEPTOR, useClass: AnswerHeaders },
  ],
})
export class ApiModule {}
