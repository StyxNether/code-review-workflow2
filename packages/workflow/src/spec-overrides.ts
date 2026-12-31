import { WorkflowSpecSchema, type WorkflowSpec } from './spec.js';

export type SpecOverridePermissionMode = 'ask' | 'auto' | 'full';

export interface SpecOverrideOptions {
  readonly modelRef?: string;
  readonly thinking?: string;
  readonly permissionMode?: SpecOverridePermissionMode;
}

/**
 * Clones a Spec and applies explicit overrides to roles and agent nodes.
 * Settings defaults are applied at the host/runtime layer so approved Spec
 * revisions keep their specHash when no explicit override is requested.
 */
export function applySpecOverrides(spec: WorkflowSpec, options: SpecOverrideOptions): WorkflowSpec {
  if (
    options.modelRef === undefined &&
    options.thinking === undefined &&
    options.permissionMode === undefined
  ) {
    return spec;
  }
  const clone = JSON.parse(JSON.stringify(spec)) as WorkflowSpec;
  for (const role of clone.roles) {
    if (options.modelRef !== undefined) role.model = options.modelRef;
    if (options.thinking !== undefined) role.thinking = options.thinking;
    if (options.permissionMode !== undefined) {
      // Preserve structured allow/deny guards; only the mode is overridden.
      role.permissions =
        typeof role.permissions === 'object'
          ? { ...role.permissions, mode: options.permissionMode }
          : options.permissionMode;
    }
  }
  for (const node of clone.nodes) {
    if (node.type !== 'agent') continue;
    const config = { ...(node.config ?? {}) };
    if (options.modelRef !== undefined) config.model = options.modelRef;
    if (options.thinking !== undefined) config.thinking = options.thinking;
    if (Object.keys(config).length > 0) node.config = config;
  }
  // Shape-normalize only; cross-workflow template references stay runtime-validated.
  return WorkflowSpecSchema.parse(clone);
}
