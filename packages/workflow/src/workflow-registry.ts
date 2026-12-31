import fs from 'node:fs';
import path from 'node:path';
import { computeSpecHash } from './compiler.js';
import {
  WorkflowSpecSchema,
  parseWorkflowDocument,
  parseWorkflowSpec,
  validateWorkflowSpec,
  type WorkflowSpec,
} from './spec.js';
import { getBuiltinTemplate, listBuiltinTemplateIds } from './templates.js';

/**
 * Shared workflow registry loader used by both the server and the CLI.
 * Priority for template lookups: effective approved revision > raw file > builtin.
 * Invalid files, duplicate ids and dependency-cascade failures are reported as
 * structured per-file issues so both surfaces expose identical diagnostics.
 */

export interface WorkflowRegistryIssue {
  readonly file: string;
  readonly errors: readonly string[];
  readonly id?: string;
}

export interface WorkflowRegistryEntry {
  readonly id: string;
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly source: 'builtin' | 'custom';
  readonly file?: string;
}

export interface LoadWorkflowRegistryOptions {
  readonly workflowsDir: string;
  /** Approved effective specs keyed by workflow id; win over raw files and builtins. */
  readonly effective?: Readonly<Record<string, WorkflowSpec>>;
  /** Optional sanitizer for issue messages (secret/home-path masking). */
  readonly sanitize?: (message: string) => string;
  /**
   * Author-mode override: when true for a raw/builtin candidate, its freshly
   * edited content wins over the older approved effective revision for this
   * load instead of being validated against stale templates.
   */
  readonly rawOverridesEffective?: (entry: {
    readonly id: string;
    readonly specHash: string;
    readonly source: 'builtin' | 'custom';
  }) => boolean;
}

export interface WorkflowRegistryResult {
  readonly entries: readonly WorkflowRegistryEntry[];
  /** Template lookup including effective approved revisions. */
  readonly knownTemplates: Readonly<Record<string, WorkflowSpec>>;
  readonly errors: readonly WorkflowRegistryIssue[];
}

interface MutableIssue {
  file: string;
  id?: string;
  errors: string[];
}

interface RawWorkflowFile {
  readonly entryName: string;
  readonly filePath: string;
  readonly raw: unknown;
  rawShape?: WorkflowSpec;
  firstPassId?: string;
}

/**
 * Loads builtin templates plus `workflowsDir` custom workflow files in two
 * passes (schema shapes first so custom workflows can reference each other),
 * prunes candidates whose dependencies fail validation, and overlays
 * `effective` approved revisions for final lookup priority.
 */
export function loadWorkflowRegistry(
  options: LoadWorkflowRegistryOptions,
): WorkflowRegistryResult {
  const sanitize = options.sanitize ?? ((message: string): string => message);
  const effective = options.effective ?? {};
  const errors: MutableIssue[] = [];
  const addError = (file: string, message: string, id?: string): void => {
    const cleaned = sanitize(message);
    let issue = errors.find((item) => item.file === file);
    if (issue === undefined) {
      issue = { file, errors: [] };
      errors.push(issue);
    }
    if (id !== undefined && issue.id === undefined) issue.id = id;
    if (!issue.errors.includes(cleaned)) issue.errors.push(cleaned);
  };

  const builtinIds: string[] = [];
  const builtinEntries = new Map<string, WorkflowRegistryEntry>();
  for (const id of listBuiltinTemplateIds()) {
    const spec = getBuiltinTemplate(id);
    if (spec === undefined) continue;
    builtinIds.push(id);
    builtinEntries.set(id, {
      id,
      spec,
      specHash: computeSpecHash(spec),
      source: 'builtin',
    });
  }

  const rawFiles: RawWorkflowFile[] = [];
  if (fs.existsSync(options.workflowsDir)) {
    let dirEntries: fs.Dirent[] = [];
    try {
      dirEntries = fs
        .readdirSync(options.workflowsDir, { withFileTypes: true })
        .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    } catch (error) {
      addError('(workflows)', error instanceof Error ? error.message : String(error));
    }
    for (const entry of dirEntries) {
      if (!entry.isFile()) continue;
      if (!/\.(json|ya?ml)$/i.test(entry.name)) continue;
      const filePath = path.join(options.workflowsDir, entry.name);
      try {
        const raw = parseWorkflowDocument(fs.readFileSync(filePath, 'utf8'), filePath);
        rawFiles.push({ entryName: entry.name, filePath, raw });
      } catch (error) {
        addError(entry.name, error instanceof Error ? error.message : String(error));
      }
    }
  }

  const rawIds = new Set<string>();
  for (const item of rawFiles) {
    const parsed = WorkflowSpecSchema.safeParse(item.raw);
    if (!parsed.success) continue;
    item.rawShape = parsed.data;
    rawIds.add(parsed.data.id);
  }

  const rawShapeHashes = new Map<string, string>();
  for (const item of rawFiles) {
    const shape = item.rawShape;
    if (shape === undefined || rawShapeHashes.has(shape.id)) continue;
    rawShapeHashes.set(shape.id, computeSpecHash(shape));
  }
  const rawOverridesEffective = (
    id: string,
    specHash: string,
    source: 'builtin' | 'custom',
  ): boolean => options.rawOverridesEffective?.({ id, specHash, source }) === true;

  // Effective approved revisions participate in validation with top priority.
  const effectiveIds = new Set<string>();
  for (const id of Object.keys(effective)) {
    if (builtinEntries.has(id) || rawIds.has(id)) effectiveIds.add(id);
  }
  const known: Record<string, WorkflowSpec> = {};
  for (const id of builtinIds) known[id] = builtinEntries.get(id)!.spec;
  for (const id of effectiveIds) {
    const spec = effective[id];
    if (spec === undefined) continue;
    const builtin = builtinEntries.get(id);
    const specHash = builtin?.specHash ?? rawShapeHashes.get(id);
    if (
      specHash !== undefined &&
      rawOverridesEffective(id, specHash, builtin !== undefined ? 'builtin' : 'custom')
    ) {
      continue;
    }
    known[id] = spec;
  }

  // First pass: expose schema-valid raw workflow shapes so files can compose.
  for (const item of rawFiles) {
    const shape = item.rawShape;
    if (shape === undefined) continue;
    if (Object.hasOwn(known, shape.id)) continue;
    known[shape.id] = shape;
    item.firstPassId = shape.id;
  }

  const candidates = new Map<string, { entry: WorkflowRegistryEntry; file: string }>();
  for (const item of rawFiles) {
    const shapeId = item.rawShape?.id;
    try {
      const spec = parseWorkflowSpec(item.raw, { knownTemplates: known });
      if (builtinEntries.has(spec.id) || candidates.has(spec.id)) {
        addError(item.entryName, `工作流 id "${spec.id}" 与已注册工作流冲突`, spec.id);
        continue;
      }
      candidates.set(spec.id, {
        entry: {
          id: spec.id,
          spec,
          specHash: computeSpecHash(spec),
          source: 'custom',
          file: item.entryName,
        },
        file: item.entryName,
      });
    } catch (error) {
      const id = shapeId ?? item.firstPassId;
      if (id !== undefined && !builtinEntries.has(id) && !candidates.has(id)) {
        delete known[id];
      }
      addError(item.entryName, error instanceof Error ? error.message : String(error), id);
    }
  }

  // Drop candidates whose dependencies failed validation (cascade until stable).
  let pruned = true;
  while (pruned) {
    pruned = false;
    for (const [id, candidate] of [...candidates.entries()]) {
      const validation = validateWorkflowSpec(candidate.entry.spec, {
        knownTemplates: known,
      });
      if (validation.valid) continue;
      candidates.delete(id);
      delete known[id];
      addError(candidate.file, validation.errors.join('; '), id);
      pruned = true;
    }
  }

  const entries: WorkflowRegistryEntry[] = [
    ...builtinIds.map((id) => builtinEntries.get(id)!),
    ...[...candidates.values()].map((candidate) => candidate.entry),
  ];
  const knownTemplates: Record<string, WorkflowSpec> = {};
  for (const entry of entries) {
    const effectiveSpec = rawOverridesEffective(entry.id, entry.specHash, entry.source)
      ? undefined
      : effective[entry.id];
    knownTemplates[entry.id] = effectiveSpec ?? entry.spec;
  }
  return {
    entries,
    knownTemplates,
    errors: errors.map((issue) => ({
      file: issue.file,
      errors: [...issue.errors],
      ...(issue.id !== undefined ? { id: issue.id } : {}),
    })),
  };
}
