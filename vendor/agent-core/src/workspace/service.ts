import type {
  CreateWorkspaceInput,
  WorkspaceRecord,
  WorkspaceStore,
} from '../storage/workspace-store.js';

/** Workspace registry facade used by server routes and embedding layers. */
export interface WorkspaceService {
  list(): WorkspaceRecord[];
  get(id: string): WorkspaceRecord | undefined;
  findByPathReal(pathReal: string): WorkspaceRecord | undefined;
  register(input: CreateWorkspaceInput): WorkspaceRecord;
}

/** Wraps the storage workspace port so callers never touch storage stores directly. */
export function createWorkspaceService(workspaces: WorkspaceStore): WorkspaceService {
  return {
    list: () => workspaces.list(),
    get: (id) => workspaces.get(id),
    findByPathReal: (pathReal) => workspaces.findByPathReal(pathReal),
    register: (input) => workspaces.create(input),
  };
}
