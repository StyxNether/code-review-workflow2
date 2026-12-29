import type { WorkflowSpecDto } from '@crw2/workflow/protocol';

export const SERVER_PACKAGE_NAME = '@crw2/server' as const;

/** Placeholder alias proving server only consumes workflow protocol DTOs. */
export type ServerWorkflowSpec = WorkflowSpecDto;
