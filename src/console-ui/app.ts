// What the views share: the last overview, the current route and how to draw again.

import type { Overview } from './types.ts';

export interface View {
  /** The heading of the screen, also the tab's title. */
  title(): string;
  /** Reads what the screen shows. Runs every two seconds while the page is visible. */
  load(): Promise<void>;
  render(): Node[];
}

export const app = {
  overview: null as Overview | null,
  /** The service's clock minus this machine's. */
  skew: 0,
  render: () => {},
  /** Reads again now, rather than at the next turn. */
  refresh: () => {},
  /** Shows the waiting screen until the service that started at `startedAt` has been replaced. */
  awaitRestart: (_startedAt: number) => {},
};

export const serverNow = (): number => Date.now() + app.skew;
