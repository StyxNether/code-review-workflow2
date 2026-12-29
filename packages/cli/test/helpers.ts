import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  ScriptedChatModel,
  type CoreRuntimePort,
  type ScriptedModelEntry,
} from '@crw2/workflow';
import {
  createMemoryIo,
  runCli,
  type CliIo,
  type CliRunOptions,
  type MemoryIoOptions,
  type MemoryIoState,
} from '../src/index.js';

export const tempDirs: string[] = [];

export function makeTempDir(prefix = 'crw2-cli-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function cleanupTemp(): void {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
    } catch {
      // best-effort temp cleanup
    }
  }
}

export function fence(value: unknown): string {
  return `完成。\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
}

export interface TestWorkspace {
  readonly base: string;
  readonly appHome: string;
  readonly homeDir: string;
  readonly cwd: string;
}

export function makeWorkspace(): TestWorkspace {
  const base = makeTempDir();
  const appHome = path.join(base, 'data');
  const homeDir = path.join(base, 'home');
  const cwd = path.join(base, 'work');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { base, appHome, homeDir, cwd };
}

export interface InvokeCliOptions {
  readonly appHome: string;
  readonly homeDir?: string;
  readonly cwd?: string;
  readonly core?: CoreRuntimePort;
  readonly envExtra?: Record<string, string | undefined>;
  readonly io?: Partial<MemoryIoOptions>;
  readonly legacyHome?: string;
  readonly signal?: AbortSignal;
  readonly onServerStarted?: CliRunOptions['onServerStarted'];
  readonly evalCasesDir?: string;
  readonly now?: () => Date;
}

export interface InvokeCliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly state: MemoryIoState;
  readonly io: CliIo;
}

export async function invokeCli(
  argv: readonly string[],
  options: InvokeCliOptions,
): Promise<InvokeCliResult> {
  const env: Record<string, string | undefined> = {
    HOME: options.homeDir ?? options.homeDir,
    USERPROFILE: options.homeDir,
    CRW2_HOME: options.appHome,
    ...options.envExtra,
  };
  if (options.homeDir === undefined) {
    delete env.HOME;
    delete env.USERPROFILE;
  }
  const { io, state } = createMemoryIo({
    env,
    cwd: options.cwd,
    homeDir: options.homeDir,
    now: options.now,
    ...options.io,
  });
  const code = await runCli(argv, {
    io,
    ...(options.core !== undefined ? { core: options.core } : {}),
    ...(options.legacyHome !== undefined ? { legacyHome: options.legacyHome } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.onServerStarted !== undefined
      ? { onServerStarted: options.onServerStarted }
      : {}),
    ...(options.evalCasesDir !== undefined ? { evalCasesDir: options.evalCasesDir } : {}),
  });
  return { code, stdout: state.stdout, stderr: state.stderr, state, io };
}

export function fakeCore(
  appHome: string,
  script: readonly ScriptedModelEntry[],
): { core: CoreRuntimePort; model: ScriptedChatModel } {
  const model = new ScriptedChatModel(script, { modelRef: 'fake:scripted' });
  const core = createFakeCoreRuntime({ llm: model, appHome });
  return { core, model };
}

export const CLEAN_ENCODE_SCRIPT: readonly ScriptedModelEntry[] = [
  {
    toolCalls: [
      {
        id: 'w1',
        name: 'write_file',
        arguments: {
          path: 'src/app.ts',
          content: 'export function add(a: number, b: number) {\n  return a + b;\n}\n',
        },
      },
    ],
  },
  { content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现 add' }) },
  { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
  { content: fence({ findings: [], summary: '已检查加法实现，未发现问题' }) },
];

export const FIX_LOOP_SCRIPT: readonly ScriptedModelEntry[] = [
  {
    toolCalls: [
      {
        id: 'w1',
        name: 'write_file',
        arguments: {
          path: 'src/app.ts',
          content: 'export function add(a: number, b: number) {\n  return a - b;\n}\n',
        },
      },
    ],
  },
  { content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现 add' }) },
  { toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
  {
    content: fence({
      findings: [
        {
          severity: '严重',
          location: 'src/app.ts:2',
          issue: '减法替代了加法',
          suggestion: 'return a + b',
        },
      ],
      summary: '发现实现错误',
    }),
  },
  {
    toolCalls: [
      {
        id: 'e1',
        name: 'edit_file',
        arguments: {
          path: 'src/app.ts',
          oldText: 'return a - b;',
          newText: 'return a + b;',
        },
      },
    ],
  },
  { content: fence({ fixes: [{ finding_id: 'f-1', status: 'fixed', note: '改为加法' }] }) },
  { toolCalls: [{ id: 'r2', name: 'read_file', arguments: { path: 'src/app.ts' } }] },
  { content: fence({ findings: [], summary: '复检通过' }) },
];
