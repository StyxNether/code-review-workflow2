import type { CoreRuntimePort, WorkflowSpec } from '@crw2/workflow';

export interface WorkflowEntry {
  readonly id: string;
  readonly spec: WorkflowSpec;
  readonly source: 'builtin' | 'custom';
  readonly specHash: string;
}

export interface EffectiveWorkflowSpec {
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly revisionId?: string;
  readonly source: 'builtin' | 'custom';
}

export interface ServerLogger {
  info(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface ServerOptions {
  /** Data root directory (`CRW2_HOME` / `~/.crw2`). */
  appHome: string;
  /** Injected environment used when constructing the real core port. */
  env?: Record<string, string | undefined>;
  /** Injectable core runtime port (tests / Playwright fake model injection). */
  core?: CoreRuntimePort;
  /** Fixed auth token (tests); defaults to a fresh random 32-byte hex secret. */
  token?: string;
  /** Built SPA directory; defaults to `packages/web/dist`. */
  webDistDir?: string;
  /** SSE heartbeat comment interval in ms (default 15000). */
  heartbeatMs?: number;
  logger?: ServerLogger;
  clock?: () => Date;
  /** TCP port for `startServer` (0 = random free port). */
  port?: number;
  defaultModelRef?: string;
  /** Legacy `~/.crw` directory for settings import (tests inject a temp path). */
  legacyHome?: string;
  /** Slow SSE consumer buffer limit before disconnecting (client replays from Last-Event-ID). */
  sseBufferLimit?: number;
  /** Approval interaction mode (Web defaults to interactive; CLI uses non_interactive). */
  interactionMode?: 'interactive' | 'non_interactive';
}

/** Server handle usable without a listening socket (tests via `fetch`). */
export interface ServerApp {
  readonly token: string;
  readonly url: string;
  readonly port?: number;
  readonly fetch: (request: Request) => Response | Promise<Response>;
  close(): Promise<void>;
}

/** Server handle bound to a loopback TCP socket. */
export interface RunningServer extends ServerApp {
  readonly port: number;
  readonly host: string;
  readonly url: string;
}
