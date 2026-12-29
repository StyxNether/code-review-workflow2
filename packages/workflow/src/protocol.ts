import type { WorkflowSpec } from './spec.js';

/**
 * Public DTOs shared with server/web/cli. Keep engine, LangChain and LangGraph
 * types out of this module so the boundary stays framework-free.
 */
export type WorkflowSpecDto = WorkflowSpec;

export interface WorkflowSummaryDto {
  id: string;
  name: string;
  description?: string;
  tags: string[];
}

export interface WorkflowValidationIssueDto {
  path: string;
  message: string;
}

export * from './dto.js';
export * from './api-dto.js';
export type {
  EffectiveSettings,
  H2PermissionMode,
  LegacyImportResult,
  SettingsSnapshot,
} from './settings.js';
