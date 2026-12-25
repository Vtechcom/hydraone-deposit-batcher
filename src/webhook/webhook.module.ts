import { join } from 'node:path';
import { Global, Inject, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import type { Config } from '../config.ts';
import type { Text } from '../console/contract.ts';
import type { BatcherCore } from '../ports.ts';
import { BATCHER_CORE, CONFIG, DELIVERY_FAILURES, OPERATOR_WARNINGS, REDACT, SETTING_WARNINGS } from '../tokens.ts';
import { openDeliveryFailures, type DeliveryFailures } from './failures.ts';
import { createWebhookSender, type WebhookSender } from './sender.ts';

/** The sender of finished transfers to HydraOne; does nothing when no webhook is configured. */
@Injectable()
export class Webhook implements OnModuleDestroy {
  private readonly sender: WebhookSender | null;

  constructor(
    @Inject(CONFIG) config: Config,
    @Inject(DELIVERY_FAILURES) failures: DeliveryFailures | null,
    @Inject(BATCHER_CORE) core: BatcherCore,
    @Inject(REDACT) redact: (text: string) => string,
  ) {
    this.sender =
      config.webhook && failures
        ? createWebhookSender({
            outbox: core,
            failures,
            target: config.webhook,
            log: (message) => console.warn(redact(message)),
            isActive: () => core.isActive(),
          })
        : null;
  }

  start(): void {
    this.sender?.start();
  }

  /** As soon as the service is told to stop: nothing new is sent while requests drain. */
  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  async stop(): Promise<void> {
    await this.sender?.stop();
  }
}

@Global()
@Module({
  providers: [
    Webhook,
    {
      provide: DELIVERY_FAILURES,
      inject: [CONFIG],
      useFactory: (config: Config) =>
        config.webhook ? openDeliveryFailures(join(config.dataDir, 'webhook.db')) : null,
    },
    {
      provide: OPERATOR_WARNINGS,
      inject: [DELIVERY_FAILURES, SETTING_WARNINGS],
      useFactory: (failures: DeliveryFailures | null, settings: () => Text[]) => () => [
        ...(failures?.warnings() ?? []),
        ...settings(),
      ],
    },
  ],
  exports: [Webhook, DELIVERY_FAILURES, OPERATOR_WARNINGS],
})
export class WebhookModule {}
