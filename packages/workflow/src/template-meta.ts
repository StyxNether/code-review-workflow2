import type { NodeType } from './spec.js';

/**
 * Static metadata for built-in templates. Kept separate from `templates.ts`
 * so Spec validation can check `orchestration.allowedTemplates` /
 * `allowedNodes` without a module cycle.
 */
export const BUILTIN_TEMPLATE_IDS = [
  'review-fix-loop',
  'parallel-review',
  'single-review',
  'chat-session',
  'custom',
] as const;
export type BuiltinTemplateId = (typeof BUILTIN_TEMPLATE_IDS)[number];

export interface BuiltinTemplateNodeMeta {
  readonly id: string;
  readonly type: NodeType;
  readonly role?: string;
}

export const BUILTIN_TEMPLATE_META: Record<
  BuiltinTemplateId,
  { readonly nodes: readonly BuiltinTemplateNodeMeta[] }
> = {
  'review-fix-loop': {
    nodes: [
      { id: 'start', type: 'gate' },
      { id: 'encode', type: 'agent', role: 'encoder' },
      { id: 'ingest', type: 'tool' },
      { id: 'review', type: 'agent', role: 'reviewer' },
      { id: 'gate', type: 'gate' },
      { id: 'fix', type: 'agent', role: 'fixer' },
    ],
  },
  'parallel-review': {
    nodes: [
      { id: 'prepare', type: 'gate' },
      { id: 'review_correctness', type: 'agent', role: 'reviewer' },
      { id: 'review_security', type: 'agent', role: 'reviewer' },
      { id: 'merge_reviews', type: 'merge' },
      { id: 'gate', type: 'gate' },
      { id: 'fix', type: 'agent', role: 'fixer' },
    ],
  },
  'single-review': {
    nodes: [{ id: 'review', type: 'agent', role: 'reviewer' }],
  },
  'chat-session': {
    nodes: [
      { id: 'orchestrator', type: 'orchestrator', role: 'orchestrator' },
      { id: 'review_fix', type: 'subworkflow' },
      { id: 'single_review', type: 'subworkflow' },
    ],
  },
  custom: {
    nodes: [
      { id: 'prepare', type: 'tool' },
      { id: 'review', type: 'agent', role: 'reviewer' },
      { id: 'approve', type: 'human_approval' },
      { id: 'fix', type: 'agent', role: 'fixer' },
      { id: 'run_sub', type: 'subworkflow' },
      { id: 'merge', type: 'merge' },
    ],
  },
};
