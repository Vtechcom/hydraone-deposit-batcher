// The console over the parts of the application: null without `ADMIN_PASSWORD`, and then
// everything under /admin is 404.

import { Global, Module } from '@nestjs/common';
import type { Config } from './config.ts';
import type { Text } from './console/contract.ts';
import type { ConsoleAuth } from './http/console-auth.ts';
import type { ConsoleBackend } from './http/console-api.ts';
import { loadPage } from './http/console-page.ts';
import type { ConsoleCore, OperatorWarning } from './ports.ts';
import type { Checks } from './settings/check.ts';
import type { SettingsDatabase } from './settings/database.ts';
import type { Env, Values } from './settings/resolve.ts';
import type { Cipher } from './settings/secrets.ts';
import { Settings, type Restart } from './settings/service.ts';
import { BATCHER_CORE, CONFIG, CONSOLE, HOST, OPERATOR_WARNINGS, REDACT } from './tokens.ts';

/** What of the process outlives the application, and what it was made from. */
export interface HostParts {
  env: Env;
  database: SettingsDatabase;
  cipher: Cipher;
  /** The stored values the configuration was made of. */
  stored: Values;
  /** What the start left out of them. */
  warnings: Text[];
  checks: Checks;
  learn: (config: Config) => void;
  restart: (restart: Restart) => void;
  auth: ConsoleAuth;
  pageDir: string;
  version: string;
  startedAt: number;
}

@Global()
@Module({
  providers: [
    {
      provide: CONSOLE,
      inject: [CONFIG, BATCHER_CORE, HOST, REDACT, OPERATOR_WARNINGS],
      useFactory: (
        config: Config,
        core: ConsoleCore,
        host: HostParts,
        redact: (text: string) => string,
        warnings: () => OperatorWarning[],
      ): ConsoleBackend | null =>
        config.admin && {
          password: config.admin.password,
          core,
          settings: new Settings({ ...host, config, core, redact }),
          auth: host.auth,
          page: loadPage(host.pageDir),
          version: host.version,
          startedAt: host.startedAt,
          redact,
          warnings,
        },
    },
  ],
  exports: [CONSOLE],
})
export class ConsoleBackendModule {}
