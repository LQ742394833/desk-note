/** 毫秒时间戳，统一使用整数保存。 */
export type Millis = number

/** 本地公历工作日，格式固定为 yyyy-MM-dd。 */
export type Day = string

/** 任务和进度的不可变标识。 */
export type Id = string

/** 一条按天追加的工作进度。 */
export interface ProgressEntry {
  entryId: Id
  recordedAt: Millis
  workDay: Day
  text: string
}

/** 完成时间和完成日期必须成对存在。 */
export type Completion =
  | { completedAt: null; completedDay: null }
  | { completedAt: Millis; completedDay: Day }

/** 未删除任务的业务快照。 */
export type LiveTask = {
  kind: 'live'
  taskId: Id
  title: string
  body: string
  createdAt: Millis
  createdDay: Day
  updatedAt: Millis
  completedAt: Millis | null
  completedDay: Day | null
  progress: ProgressEntry[]
}

/** 删除传播所需的最小快照。 */
export interface DeletedTask {
  kind: 'deleted'
  taskId: Id
  deletedAt: Millis
}

export type TaskSnapshot = LiveTask | DeletedTask

/** 本机同步副本，记录共同版本和待发送内容。 */
export interface Replica {
  taskId: Id
  rev: number
  seq: number
  baseSha: string | null
  base: TaskSnapshot | null
  dirty: boolean
  pending: PendingOperation | null
  conflict: ConflictRecord | null
  errorCode: ErrorCode | null
  syncedAt: Millis | null
}

export interface PendingOperation {
  opId: Id
  rev: number
  snapshot: TaskSnapshot
  expectedSha: string | null
}

export interface ConflictRecord {
  base: TaskSnapshot | null
  local: TaskSnapshot
  remote: TaskSnapshot
  remoteSha: string
}

export interface TaskRecord {
  snapshot: TaskSnapshot
  replica: Replica
}

export interface DailyView {
  day: Day
  carried: LiveTask[]
  new: LiveTask[]
  done: LiveTask[]
}

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'STALE_REV'
  | 'CONFLICT'
  | 'AUTH_REQUIRED'
  | 'FORBIDDEN'
  | 'NETWORK'
  | 'STORE_FAILED'
  | 'REPO_MISMATCH'
  | 'REMOTE_INVALID'
  | 'RATE_LIMITED'
  | 'PAIR_INVALID'
  | 'PAIR_EXPIRED'
  | 'PERMISSION_DENIED'
  | 'WINDOW_FAILED'
  | 'STARTUP_FAILED'
  | 'UPDATE_FAILED'

export interface AppError {
  code: ErrorCode
  message: string
  retryable: boolean
  traceId: string
}

export interface RepoTarget {
  owner: string
  repo: string
  branch: string
}

export interface BindingView {
  target: RepoTarget
  repoId: string
  permission: 'readWrite'
  credentialAvailable: boolean
}

export type SyncReason = 'bind' | 'startup' | 'save' | 'online' | 'resume' | 'timer' | 'manual' | 'retry' | 'resolve'

export interface SyncReport {
  scanned: number
  downloaded: number
  uploaded: number
  conflicts: Id[]
  failures: Array<{ taskId: Id; code: ErrorCode }>
  scanComplete: boolean
}

export type NoteMode = 'desktop' | 'topmost'
export type StartupPolicy = 'all' | 'latest' | 'selected'

export interface StartupSettings {
  autoStart: boolean
  policy: StartupPolicy
  selectedTaskIds: Id[]
}
