// The injection tokens: what one module asks another for. What the core and the game gate are is
// written in ports.ts.

/** The loaded configuration (`Config`, or the part of it the HTTP side reads). */
export const CONFIG = Symbol('Config');
/** `BatcherCore` of ports.ts. */
export const BATCHER_CORE = Symbol('BatcherCore');
/** `GameGate` of ports.ts. */
export const GAME_GATE = Symbol('GameGate');
/** The games registry, or null without the HydraOne connection. */
export const GAME_REGISTRY = Symbol('GameRegistry');
/** The webhook's failed deliveries, or null without a webhook. */
export const DELIVERY_FAILURES = Symbol('DeliveryFailures');
/** What this side adds to the warnings of the operator status. */
export const OPERATOR_WARNINGS = Symbol('OperatorWarnings');
/** `() => number`, milliseconds. */
export const CLOCK = Symbol('Clock');
/** Where an error nobody planned for goes. */
export const LOG_ERROR = Symbol('LogError');
