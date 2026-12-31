import {
  SpecPatchError,
  getBuiltinTemplate,
  getLatestApprovedSpecRevision,
  loadWorkflowRegistry,
  readJsonFileSafe,
  registerSpecRevision,
  writeJsonAtomic,
  type SqliteConnectionOwner,
  type WorkflowFileIssueDto,
  type WorkflowSpec,
} from '@crw2/workflow';
import { isPlainObject } from './guards.js';
import type { EffectiveWorkflowSpec, ServerLogger, WorkflowEntry } from './types.js';

export interface WorkflowsRegistryDeps {
  readonly owner: SqliteConnectionOwner;
  readonly now: () => Date;
  readonly logger: ServerLogger;
  readonly workflowsDir: string;
  readonly authorStatePath: string;
  readonly sanitize: (text: string) => string;
  readonly knownTemplates: Record<string, WorkflowSpec>;
}

export interface WorkflowsRegistry {
  refreshWorkflows(): void;
  getWorkflowFileErrors(): WorkflowFileIssueDto[];
  getWorkflow(workflowId: string): WorkflowEntry | undefined;
  listWorkflows(): WorkflowEntry[];
  getEffectiveWorkflowSpec(workflowId: string): EffectiveWorkflowSpec | undefined;
  getKnownTemplates(): Readonly<Record<string, WorkflowSpec>>;
  resolveWorkflowTemplate(id: string): WorkflowSpec | undefined;
}

/**
 * Owns the author-mode workflow registry: scans builtin and custom workflow
 * files, tracks author-mode hashes, registers base revisions and resolves
 * effective specs. Initial scanning is driven by the caller via
 * `refreshWorkflows()`.
 */
export function createWorkflowsRegistry(deps: WorkflowsRegistryDeps): WorkflowsRegistry {
  const { owner, now, logger, workflowsDir, authorStatePath, sanitize, knownTemplates } = deps;

  // Workflow registry. Workflow files are the author-mode source of truth:
  // direct file edits register/promote an approved base revision (actor
  // "author") and take effect immediately; agents/users still change specs
  // through the propose_spec_patch lifecycle.
  const workflows = new Map<string, WorkflowEntry>();
  const observedWorkflowHashes = new Map<string, string>();
  const workflowFileErrors: Array<{ file: string; errors: string[] }> = [];
  let authorStateDirty = false;
  const persistedAuthorState = readJsonFileSafe<unknown>(authorStatePath);
  const hadAuthorState = persistedAuthorState.ok && isPlainObject(persistedAuthorState.data);
  if (hadAuthorState) {
    for (const [id, hash] of Object.entries(persistedAuthorState.data as Record<string, unknown>)) {
      if (typeof hash === 'string') observedWorkflowHashes.set(id, hash);
    }
  }

  function addWorkflowFileError(file: string, message: string): void {
    const cleaned = sanitize(message);
    let entry = workflowFileErrors.find((item) => item.file === file);
    if (entry === undefined) {
      entry = { file, errors: [] };
      workflowFileErrors.push(entry);
    }
    if (!entry.errors.includes(cleaned)) entry.errors.push(cleaned);
  }

  /** Records the current author-file hash; true when it changed since the last observation. */
  function observeWorkflowHash(entry: WorkflowEntry): boolean {
    const previous = observedWorkflowHashes.get(entry.id);
    if (previous === entry.specHash) return false;
    observedWorkflowHashes.set(entry.id, entry.specHash);
    authorStateDirty = true;
    return previous !== undefined;
  }

  function persistAuthorState(): void {
    if (!authorStateDirty) return;
    try {
      const sorted = [...observedWorkflowHashes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      writeJsonAtomic(authorStatePath, Object.fromEntries(sorted));
      authorStateDirty = false;
    } catch (error) {
      logger.error('写入工作流作者状态失败', error);
    }
  }

  /** Resolves builtin or registered custom workflows for subworkflow / plan child runs. */
  function resolveWorkflowTemplate(id: string): WorkflowSpec | undefined {
    const effective = getEffectiveWorkflowSpec(id);
    return effective?.spec ?? getBuiltinTemplate(id);
  }

  function registerBase(
    entry: WorkflowEntry,
    options: { readonly promote?: boolean; readonly file?: string } = {},
  ): void {
    try {
      registerSpecRevision(owner, {
        workflowId: entry.id,
        spec: entry.spec,
        actor: 'author',
        rationale:
          entry.source === 'builtin'
            ? 'author-mode: builtin template source'
            : 'author-mode: workflow file content',
        knownTemplates,
        ...(options.promote === true ? { promote: true } : {}),
        now,
      });
    } catch (error) {
      if (error instanceof SpecPatchError) {
        logger.error(`注册工作流基础修订失败：${entry.id}`, error);
        if (options.file !== undefined) addWorkflowFileError(options.file, error.message);
      } else {
        throw error;
      }
    }
  }

  function latestApprovedWorkflowSpecs(): Record<string, WorkflowSpec> {
    const rows = owner
      .prepare('SELECT DISTINCT workflow_id FROM spec_revisions')
      .all() as Array<{ workflow_id: string }>;
    const effective: Record<string, WorkflowSpec> = {};
    for (const row of rows) {
      const latest = getLatestApprovedSpecRevision(owner, row.workflow_id);
      if (latest !== undefined) effective[row.workflow_id] = latest.spec;
    }
    return effective;
  }

  /**
   * Author-edited raw content wins over the previously approved effective
   * revision during this refresh, because the scan below promotes it to a new
   * base revision right after loading.
   */
  function rawOverridesEffective(entry: {
    readonly id: string;
    readonly specHash: string;
    readonly source: 'builtin' | 'custom';
  }): boolean {
    const previous = observedWorkflowHashes.get(entry.id);
    if (previous !== undefined) return previous !== entry.specHash;
    if (entry.source === 'custom' && hadAuthorState) return true;
    // First observation without persisted state: a newly inserted base revision
    // becomes the latest approved head, while an existing old base revision can
    // still be superseded by an approved patch.
    const existing = owner
      .prepare(
        "SELECT 1 AS found FROM spec_revisions WHERE workflow_id = ? AND spec_hash = ? AND status = 'approved' LIMIT 1",
      )
      .get(entry.id, entry.specHash) as { found: number } | undefined;
    return existing === undefined;
  }

  function refreshWorkflows(): void {
    workflows.clear();
    workflowFileErrors.length = 0;
    const registry = loadWorkflowRegistry({
      workflowsDir,
      effective: latestApprovedWorkflowSpecs(),
      sanitize,
      rawOverridesEffective,
    });
    for (const key of Object.keys(knownTemplates)) delete knownTemplates[key];
    for (const [id, spec] of Object.entries(registry.knownTemplates)) {
      knownTemplates[id] = spec;
    }
    for (const issue of registry.errors) {
      for (const message of issue.errors) addWorkflowFileError(issue.file, message);
      logger.error(`自定义工作流无效：${issue.file}`, issue.errors.join('; '));
    }
    for (const loaded of registry.entries) {
      const entry: WorkflowEntry = {
        id: loaded.id,
        spec: loaded.spec,
        source: loaded.source,
        specHash: loaded.specHash,
      };
      workflows.set(entry.id, entry);
      if (entry.source === 'builtin') {
        const changed = observeWorkflowHash(entry);
        registerBase(entry, changed ? { promote: true } : {});
      } else {
        const previous = observedWorkflowHashes.get(entry.id);
        const changed = observeWorkflowHash(entry);
        // With a persisted scan state, a file that reappears after removal is
        // also author intent and re-promotes its existing base revision.
        const reAdded = previous === undefined && hadAuthorState;
        registerBase(entry, {
          ...(changed || reAdded ? { promote: true } : {}),
          ...(loaded.file !== undefined ? { file: loaded.file } : {}),
        });
      }
    }
    for (const id of [...observedWorkflowHashes.keys()]) {
      if (!workflows.has(id)) {
        observedWorkflowHashes.delete(id);
        authorStateDirty = true;
      }
    }
    persistAuthorState();
  }

  function getKnownTemplates(): Readonly<Record<string, WorkflowSpec>> {
    return { ...knownTemplates };
  }

  function getWorkflowFileErrors(): WorkflowFileIssueDto[] {
    return workflowFileErrors.map((item) => ({ file: item.file, errors: [...item.errors] }));
  }

  function getWorkflow(workflowId: string): WorkflowEntry | undefined {
    // Rescan so hot-added or deleted custom workflow files are visible.
    refreshWorkflows();
    return workflows.get(workflowId);
  }

  function listWorkflows(): WorkflowEntry[] {
    refreshWorkflows();
    return [...workflows.values()];
  }

  function getEffectiveWorkflowSpec(workflowId: string): EffectiveWorkflowSpec | undefined {
    // Rescan before resolving so direct author edits are visible to detail/run APIs.
    refreshWorkflows();
    const current = workflows.get(workflowId);
    if (current === undefined) return undefined;
    const latest = getLatestApprovedSpecRevision(owner, workflowId);
    if (latest !== undefined) {
      return {
        spec: latest.spec,
        specHash: latest.specHash,
        revisionId: latest.id,
        source: current.source,
      };
    }
    return { spec: current.spec, specHash: current.specHash, source: current.source };
  }

  return {
    refreshWorkflows,
    getWorkflowFileErrors,
    getWorkflow,
    listWorkflows,
    getEffectiveWorkflowSpec,
    getKnownTemplates,
    resolveWorkflowTemplate,
  };
}
