import { z } from 'zod';
import { computeToolSchemaHash } from './fingerprints.js';
import { roleMayUseMemoryTool } from './memory-schema.js';
import type { NodeRuntimeHost } from './runtime-host.js';
import {
  BUILTIN_ROLE_IDS,
  BUILTIN_ROLE_TOOLS,
  type NodeSpec,
  type RoleSpec,
} from './spec.js';
import {
  BUILTIN_TOOL_REGISTRY,
  EXEC_TOOL_NAME,
  MEMORY_TOOL_NAMES,
  type RegisteredToolDefinition,
} from './tools.js';

// ---------------------------------------------------------------------------
// Agent tool selection & memory gating
// ---------------------------------------------------------------------------

export interface SelectedTool {
  readonly definition: RegisteredToolDefinition;
}

export function roleAllowedTools(role: RoleSpec): readonly string[] {
  if (role.tools !== undefined) return role.tools;
  if ((BUILTIN_ROLE_IDS as readonly string[]).includes(role.id)) {
    return BUILTIN_ROLE_TOOLS[role.id as keyof typeof BUILTIN_ROLE_TOOLS];
  }
  return [...BUILTIN_TOOL_REGISTRY.keys()];
}

export function roleMemoryDisabled(role: RoleSpec): boolean {
  return typeof role.memory === 'object' && role.memory.enabled === false;
}

export function memoryReadAllowed(host: NodeRuntimeHost, node: NodeSpec, role: RoleSpec): boolean {
  const nodeAllowsRead =
    node.type === 'agent'
      ? node.memory?.read === 'role'
      : node.type === 'orchestrator';
  return (
    nodeAllowsRead &&
    !roleMemoryDisabled(role) &&
    host.spec.memory?.enabled !== false &&
    host.spec.memory?.read !== 'none' &&
    host.memoryHooks !== undefined
  );
}

export function memoryWriteAllowed(
  host: NodeRuntimeHost,
  node: NodeSpec,
  role?: RoleSpec,
): boolean {
  if (role !== undefined && roleMemoryDisabled(role)) return false;
  const nodeAllowsWrite =
    node.type === 'agent' &&
    node.memory?.write !== 'none' &&
    (node.memory?.write === 'role' || node.config?.memoryWrite === true);
  return (
    nodeAllowsWrite &&
    host.spec.memory?.enabled !== false &&
    host.spec.memory?.write !== 'none' &&
    host.memoryHooks !== undefined
  );
}

/**
 * Resolves the role memory scope fields passed to MemoryNodeHooks. Role spec
 * `memory.scope` wins when configured; without a project binding the runtime
 * falls back to the available scope identifier.
 */
export function resolveHookMemoryScope(
  host: NodeRuntimeHost,
  role: RoleSpec,
): { readonly sessionId?: string; readonly projectId?: string } | undefined {
  if (roleMemoryDisabled(role)) return undefined;
  const configured = typeof role.memory === 'object' ? role.memory.scope : undefined;
  if (configured === 'project') {
    if (host.projectId !== undefined) return { projectId: host.projectId };
    if (host.sessionId !== undefined) return { sessionId: host.sessionId };
    return undefined;
  }
  if (configured === 'session') {
    if (host.sessionId !== undefined) {
      return {
        sessionId: host.sessionId,
        ...(host.projectId !== undefined ? { projectId: host.projectId } : {}),
      };
    }
    if (host.projectId !== undefined) return { projectId: host.projectId };
    return undefined;
  }
  if (host.sessionId !== undefined) {
    return {
      sessionId: host.sessionId,
      ...(host.projectId !== undefined ? { projectId: host.projectId } : {}),
    };
  }
  if (host.projectId !== undefined) return { projectId: host.projectId };
  return undefined;
}

/** Lists memory tools that would be exposed but are suppressed by missing scope. */
export function suppressedMemoryTools(
  host: NodeRuntimeHost,
  node: NodeSpec,
  role: RoleSpec,
): string[] {
  if (node.type !== 'agent' || host.memoryHooks === undefined) return [];
  if (resolveHookMemoryScope(host, role) !== undefined) return [];
  const roleTools = new Set(roleAllowedTools(role));
  const allow = node.tools?.allow;
  const deny = new Set(node.tools?.deny ?? []);
  const suppressed: string[] = [];
  for (const name of MEMORY_TOOL_NAMES) {
    if (!roleTools.has(name)) continue;
    if (allow !== undefined && !allow.includes(name)) continue;
    if (deny.has(name)) continue;
    if (name === 'memory_search' && (!roleMayUseMemoryTool(role.id, 'memory_search') || !memoryReadAllowed(host, node, role))) continue;
    if (name === 'remember' && (!roleMayUseMemoryTool(role.id, 'remember') || !memoryWriteAllowed(host, node, role))) continue;
    suppressed.push(name);
  }
  return suppressed;
}

export function selectAgentTools(
  host: NodeRuntimeHost,
  node: NodeSpec,
  role: RoleSpec,
): SelectedTool[] {
  if (node.type === 'orchestrator') return [];
  if (node.type !== 'agent') return [];
  const roleTools = new Set(roleAllowedTools(role));
  const allow = node.tools?.allow;
  const deny = new Set(node.tools?.deny ?? []);
  const selected: SelectedTool[] = [];
  for (const name of roleTools) {
    if (allow !== undefined && !allow.includes(name)) continue;
    if (deny.has(name)) continue;
    if (name === EXEC_TOOL_NAME && host.disableExec === true) continue;
    const definition = BUILTIN_TOOL_REGISTRY.get(name);
    if (definition === undefined) continue;
    if ((MEMORY_TOOL_NAMES as readonly string[]).includes(name)) {
      if (host.memoryHooks === undefined) continue;
      // Without a session/project scope the tool would always fail; do not expose it.
      if (resolveHookMemoryScope(host, role) === undefined) continue;
      if (name === 'memory_search') {
        if (!roleMayUseMemoryTool(role.id, 'memory_search')) continue;
        if (!memoryReadAllowed(host, node, role)) continue;
      }
      if (name === 'remember') {
        if (!roleMayUseMemoryTool(role.id, 'remember')) continue;
        if (!memoryWriteAllowed(host, node, role)) continue;
      }
    }
    selected.push({ definition });
  }
  return selected.sort((a, b) => (a.definition.name < b.definition.name ? -1 : 1));
}

export function toolSchemaHashOf(tools: readonly SelectedTool[]): string {
  return computeToolSchemaHash(
    tools.map((tool) => ({
      name: tool.definition.name,
      description: tool.definition.description,
      parameters: toJsonSchema(tool.definition.params),
    })),
  );
}

export function toJsonSchema(schema: z.ZodType<Record<string, unknown>>): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
  const { $schema: _schema, ...rest } = json;
  void _schema;
  return rest;
}
