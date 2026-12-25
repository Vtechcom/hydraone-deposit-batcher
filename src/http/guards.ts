import { Inject, Injectable, type CanActivate } from '@nestjs/common';
import type { BatcherCore } from '../ports.ts';
import { BATCHER_CORE } from '../tokens.ts';
import { unavailable } from './respond.ts';

/** While another process holds the lease, only `/healthz` is served. */
@Injectable()
export class ActiveGuard implements CanActivate {
  private readonly core: BatcherCore;

  constructor(@Inject(BATCHER_CORE) core: BatcherCore) {
    this.core = core;
  }

  canActivate(): boolean {
    if (!this.core.isActive()) throw unavailable();
    return true;
  }
}
