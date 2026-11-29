/** gwm 对外稳定错误码。 */
export type GwmErrorCode =
  | 'STATE_INVALID'
  | 'CLOCK_INVALID'
  | 'CONFIRMATION_REQUIRED'
  | 'RESOURCE_BUSY'
  | 'PATH_COLLISION'
  | 'DETACHED_HEAD_UNPROTECTED'
  | 'WORKTREE_DIRTY'
  | 'LAYOUT_INVALID'
  | 'WORKTREE_UNREGISTERED'
  | 'WORKTREE_MISSING'
  | 'REPO_MISSING'
  | 'EMPTY_REPOSITORY'
  | 'BRANCH_MISMATCH'
  | 'BRANCH_ALREADY_CHECKED_OUT'
  | 'BRANCH_ALREADY_EXISTS'
  | 'BRANCH_NOT_FOUND'
  | 'UPDATE_NOT_FAST_FORWARD'
  | 'ALIAS_CONFLICT'
  | 'CONFIG_INVALID'
  | 'CONFIG_CHANGED'
  | 'CONFIG_WRITE_FAILED'
  | 'GIT_FAILED'
  | 'EXPORT_EXISTS'
  | 'IMPORT_FAILED'
  | 'CONFIG_EXISTS'
  | 'CONFIG_ROOT_INVALID'
  | 'UNSUPPORTED_CLONE_MODE'
  | 'NO_MATCH'
  | 'AMBIGUOUS_MATCH'
  | 'NO_REPO_REF_MATCH'
  | 'AMBIGUOUS_REPO_REF'
  | 'REPO_PLACEMENT_CONFLICT'
  | 'GET_REQUIRES_GIT_URL'
  | 'SKILL_DIR_NOT_FOUND'
  | 'SKILL_INSTALL_FAILED'
  | 'INVALID_ARGUMENT'
  | 'UNKNOWN_ERROR';

/** 带稳定错误码的业务错误，供 CLI JSON envelope 与测试消费。 */
export class GwmError extends Error {
  constructor(
    public readonly code: GwmErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'GwmError';
  }
}

/** 判断任意异常是否携带 gwm 风格错误码。 */
export function hasErrorCode(error: unknown): error is Error & { code: string; details?: unknown } {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
  );
}
