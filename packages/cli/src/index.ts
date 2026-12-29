import type { ServerWorkflowSpec } from '@crw2/server';
import type { WorkflowSpecDto } from '@crw2/workflow/protocol';

export const CLI_PACKAGE_NAME = '@crw2/cli' as const;

export type CliWorkflowSpec = WorkflowSpecDto;
export type CliServerWorkflowSpec = ServerWorkflowSpec;
