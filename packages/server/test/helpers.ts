import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFakeCoreRuntime,
  ScriptedChatModel,
  ScriptedModelError,
  type ChatMessage,
  type ChatModelInvokeOptions,
  type ChatModelPort,
  type ChatModelResponse,
  type CoreRuntimePort,
  type ScriptedModelEntry,
} from '@crw2/workflow';
import { createServerApp, type ServerAppHandle, type ServerOptions } from '../src/index.js';

export interface TestRequestInit {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  auth?: boolean;
  cookie?: string;
}

export interface TestServer {
  readonly dir: string;
  readonly handle: ServerAppHandle;
  readonly token: string;
  readonly model?: ScriptedChatModel;
  request(pathname: string, init?: TestRequestInit): Promise<Response>;
  json<T = unknown>(
    pathname: string,
    init?: TestRequestInit,
  ): Promise<{ status: number; body: T; res: Response }>;
  close(): Promise<void>;
}

export const tempDirs: string[] = [];
export const openServers: TestServer[] = [];

export function makeTempDir(prefix = 'crw2-m5-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function fence(value: unknown): string {
  return `完成。\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
}

export async function cleanupTestResources(): Promise<void> {
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    try {
      await server.close();
    } catch {
      // ignore double-close during teardown
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
    } catch {
      // best-effort temp cleanup
    }
  }
}

export interface BlockingChatModelHandle {
  readonly model: ChatModelPort;
  /** Resolves once the blocked invocation starts. */
  readonly entered: Promise<void>;
  /** Resolves once the blocked invocation observes cancellation. */
  readonly aborted: Promise<void>;
  readonly base: ScriptedChatModel;
  release(): void;
}

/**
 * Wraps ScriptedChatModel so one invocation blocks until release() or the
 * runtime aborts its signal. Tests use `entered` as a deterministic fence
 * before cancelling instead of relying on fixed sleeps.
 */
export function createBlockingChatModel(
  script: readonly ScriptedModelEntry[],
  options: { readonly blockCallIndex?: number } = {},
): BlockingChatModelHandle {
  const blockCallIndex = options.blockCallIndex ?? 0;
  const inner = new ScriptedChatModel(script);
  let invocationCount = 0;
  let released = false;
  let pendingFinish: (() => void) | undefined;
  let enteredResolve!: () => void;
  let abortedResolve!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const aborted = new Promise<void>((resolve) => {
    abortedResolve = resolve;
  });
  const model: ChatModelPort = {
    modelRef: inner.modelRef,
    model: inner.model,
    invoke(messages: readonly ChatMessage[], invokeOptions: ChatModelInvokeOptions = {}) {
      const index = invocationCount;
      invocationCount += 1;
      if (index !== blockCallIndex) return inner.invoke(messages, invokeOptions);
      enteredResolve();
      return new Promise<ChatModelResponse>((resolve, reject) => {
        const signal = invokeOptions.signal;
        let settled = false;
        function cleanup(): void {
          signal?.removeEventListener('abort', onAbort);
          if (pendingFinish === finish) pendingFinish = undefined;
        }
        function failCancelled(): void {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new ScriptedModelError('cancelled', '模型调用已取消', false));
        }
        function onAbort(): void {
          abortedResolve();
          failCancelled();
        }
        function finish(): void {
          if (settled) return;
          if (signal?.aborted === true) {
            failCancelled();
            return;
          }
          settled = true;
          cleanup();
          void inner.invoke(messages, invokeOptions).then(resolve, reject);
        }
        if (signal?.aborted === true) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        if (released) finish();
        else pendingFinish = finish;
      });
    },
    async *stream(messages, invokeOptions) {
      // Route stream() through the same blocking invoke path so cancel tests
      // still observe the configured blocked call now that the fake runtime
      // consumes model streams for live deltas.
      const response = await model.invoke(messages, invokeOptions);
      if (response.reasoning !== undefined && response.reasoning.length > 0) {
        yield { type: 'reasoning', delta: response.reasoning };
      }
      if (response.content.length > 0) {
        yield { type: 'text', delta: response.content };
      }
      yield { type: 'done', response };
    },
  };
  return {
    model,
    entered,
    aborted,
    base: inner,
    release() {
      released = true;
      pendingFinish?.();
    },
  };
}

export async function startTestServer(options: {
  dir?: string;
  model?: ScriptedChatModel;
  core?: CoreRuntimePort;
  token?: string;
  heartbeatMs?: number;
  legacyHome?: string;
  webDistDir?: string;
  sseBufferLimit?: number;
} = {}): Promise<TestServer> {
  const dir = options.dir ?? makeTempDir();
  const model = options.model;
  const core =
    options.core ?? createFakeCoreRuntime({ llm: model ?? new ScriptedChatModel([]), appHome: dir });
  const serverOptions: ServerOptions = {
    appHome: dir,
    core,
    token: options.token ?? 'test-token-0123456789abcdef',
    ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
    ...(options.legacyHome !== undefined ? { legacyHome: options.legacyHome } : {}),
    ...(options.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {}),
    ...(options.sseBufferLimit !== undefined ? { sseBufferLimit: options.sseBufferLimit } : {}),
    logger: { info: () => undefined, error: () => undefined },
  };
  const handle = await createServerApp(serverOptions);
  const server: TestServer = {
    dir,
    handle,
    token: handle.token,
    ...(model !== undefined ? { model } : {}),
    async request(pathname, init = {}) {
      const headers = new Headers(init.headers);
      if (init.auth !== false) headers.set('authorization', `Bearer ${handle.token}`);
      if (init.cookie !== undefined) headers.set('cookie', init.cookie);
      let body: string | undefined;
      if (init.body !== undefined) {
        headers.set('content-type', 'application/json');
        body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
      }
      return handle.app.fetch(
        new Request(`http://127.0.0.1${pathname}`, {
          method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
          headers,
          ...(body !== undefined ? { body } : {}),
        }),
      );
    },
    async json<T = unknown>(pathname: string, init: TestRequestInit = {}) {
      const res = await server.request(pathname, init);
      const text = await res.text();
      let body: unknown;
      try {
        body = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        body = text;
      }
      return { status: res.status, body: body as T, res };
    },
    async close() {
      await handle.close();
    },
  };
  openServers.push(server);
  return server;
}

export async function waitUntil<T>(
  probe: () => Promise<T | undefined | false>,
  timeoutMs = 8000,
  intervalMs = 20,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) throw new Error('waitUntil 超时');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Deterministic event-loop barrier (replaces fixed sleeps in async side-effect checks). */
export function flushEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function startSseReader(res: Response): {
  readUntil(predicate: (text: string) => boolean, timeoutMs?: number): Promise<string>;
  close(): Promise<void>;
  text(): string;
} {
  if (res.body === null) throw new Error('SSE 响应没有 body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async readUntil(predicate, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(buffer)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`SSE 等待超时；已收到：${buffer.slice(-600)}`);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<{ timeout: true }>((resolve) => {
          timer = setTimeout(() => resolve({ timeout: true }), remaining);
        });
        const result = await Promise.race([reader.read(), timeout]);
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if ('timeout' in result) {
          throw new Error(`SSE 等待超时；已收到：${buffer.slice(-600)}`);
        }
        if (result.done) break;
        buffer += decoder.decode(result.value, { stream: true });
      }
      return buffer;
    },
    async close() {
      try {
        await reader.cancel();
      } catch {
        // ignore reader cancel errors
      }
    },
    text() {
      return buffer;
    },
  };
}

export function parseSseDataFrames(
  text: string,
  options: { readonly includeEphemeral?: boolean } = {},
): Array<{ id?: string; event?: string; ephemeral?: boolean; data: unknown }> {
  const frames: Array<{ id?: string; event?: string; ephemeral?: boolean; data: unknown }> = [];
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n').filter((line) => line.length > 0 && !line.startsWith(':'));
    if (lines.length === 0) continue;
    const frame: { id?: string; event?: string; ephemeral?: boolean; data?: unknown } = {};
    let dataText = '';
    for (const line of lines) {
      if (line.startsWith('id:')) frame.id = line.slice(3).trim();
      else if (line.startsWith('event:')) frame.event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataText += line.slice(5).trim();
    }
    if (dataText.length > 0) {
      try {
        frame.data = JSON.parse(dataText) as unknown;
      } catch {
        frame.data = dataText;
      }
    }
    const dataRecord =
      frame.data !== null && typeof frame.data === 'object' && !Array.isArray(frame.data)
        ? (frame.data as Record<string, unknown>)
        : undefined;
    if (dataRecord?.ephemeral === true) {
      if (options.includeEphemeral !== true) continue;
      frame.ephemeral = true;
    }
    frames.push(frame as { id?: string; event?: string; ephemeral?: boolean; data: unknown });
  }
  return frames;
}
