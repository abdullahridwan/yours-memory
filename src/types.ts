// Shared contract. Every module codes against these types. Times are epoch milliseconds.
import type { Agent } from './agents/index.ts'

export { AGENTS, AGENT_LABEL } from './agents/index.ts'
export type { Agent }

export type Role = 'user' | 'agent' | 'tool'

/** One normalized log entry, before it is stored. */
export interface RawTurn {
  agent: Agent
  sessionId: string
  /** Stable and unique within (agent, sessionId): a uuid, step index or row id. Never a random value. */
  key: string
  role: Role
  /** user: ONLY what the person typed. Pasted blocks, injected context and tool output are removed. */
  text: string
  createdAt: number
  /** Working folder if the log states it, else null. */
  cwd: string | null
  /** Absolute paths touched by this entry. Used to infer the project when cwd is null. */
  paths: string[]
  /** tool turns only: a real command or edit failure, not a refused permission. */
  failed?: boolean
}

export interface ReadResult { turns: RawTurn[]; cursor: string }

/** A place that holds sessions. unit = one log file, or one database. */
export interface Source {
  agent: Agent
  /** Units changed since sinceMs. Missing folders return []. Never throws. */
  list(sinceMs: number): Promise<SourceUnit[]>
  /** Read what is new after cursor (null = from the start). Never consumes a half-written line. */
  read(unit: SourceUnit, cursor: string | null): Promise<ReadResult>
}
export interface SourceUnit { id: string; path: string; mtimeMs: number; size: number }

export type ItemKind = 'rule' | 'decision' | 'dead_end'
export type ItemStatus = 'active' | 'superseded' | 'deleted'
export type ItemScope = 'project' | 'everywhere'

/** A rule, decision or known failed attempt: what the Control Room lists and the briefing contains. */
export interface Item {
  id: number
  projectId: number | null
  kind: ItemKind
  /** Text to show: the user's edit when there is one, else the compiled text. */
  text: string
  /** The exact statement it came from. */
  quote: string
  scope: ItemScope
  status: ItemStatus
  pinned: boolean
  /** True once the person edited, pinned, deleted, restored or created it. The compiler may never change it. */
  userLocked: boolean
  /** False until the conflict checker has looked at it. */
  checked: boolean
  supersededBy: number | null
  agent: Agent | null
  sessionId: string | null
  createdAt: number
  updatedAt: number
}
export interface ItemView extends Item {
  projectName: string | null
  /** Text of the item this one directly replaced, newest first. */
  replaces: string[]
}

export interface Project { id: number; root: string; name: string; isGit: boolean; workspaceId: number | null; lastSeenAt: number }
export interface Workspace { id: number; name: string; projectIds: number[] }
/** Two items that may conflict and that no checker could settle. */
export interface Conflict { id: number; olderItem: ItemView; newerItem: ItemView; createdAt: number }

export interface TimelineEntry {
  id: number; agent: Agent; sessionId: string; role: Role; text: string
  createdAt: number; projectId: number | null; projectName: string | null
}

/** Where a stretch of work stands, read from its last message. */
export type WorkState = 'working' | 'waiting' | 'limit' | 'replied' | 'stopped'
export const STATE_LABEL: Record<WorkState, string> = {
  working: 'Working now', waiting: 'Waiting for you', limit: 'Hit its limit', replied: 'Replied', stopped: 'Stopped midway',
}
/** title is the person's own words. */
export type LogLine = { id: string; agent: Agent; at: number; projectId: number | null; projectName: string | null } & (
  | { type: 'work'; title: string; state: WorkState }
  | { type: 'pickup'; from: Agent })

export type CheckerMode = 'claude-cli' | 'api-key' | 'codex' | 'openrouter' | 'local' | 'off'
export type HookState = 'installed' | 'needs-approval' | 'not-installed' | 'agent-not-found'
export interface AgentStatus { agent: Agent; label: string; hook: HookState; lastSeenAt: number | null; note: string | null }
export interface Status {
  app: 'yours'; version: string; home: string; pid: number; port: number; startedAt: number
  checker: CheckerMode; checkerName?: string; checkerError: string | null; embeddings: 'ready' | 'loading' | 'missing'
  agents: AgentStatus[]; pendingChecks: number
  counts: { turns: number; items: number; projects: number }
}

export type BriefMoment = 'session' | 'prompt'
export interface BriefRequest {
  agent: Agent; sessionId: string; cwd: string; moment: BriefMoment
  /** The prompt about to be sent, used to rank. */
  prompt?: string
  /** Forget what this session was already told (after compact or clear). */
  reset?: boolean
}
export interface BriefResult { text: string; itemIds: number[] }

export interface Embedder { ready(): boolean; embed(texts: string[]): Promise<Float32Array[]> }

/** One user turn's statements to judge, with the older items each might replace. */
export interface CheckInput {
  statements: { id: string; text: string }[]
  pairs: { id: string; older: string; newer: string }[]
  /** Tail of the agent message this turn answered, for short approvals such as "yes, do that". */
  context: string | null
}
export interface CheckOutput {
  /** statement id -> what it is, or null when it is neither a rule nor a decision. */
  items: Record<string, { kind: 'rule' | 'decision'; text: string } | null>
  /** pair id -> true when newer replaces older. */
  supersedes: Record<string, boolean>
  /** pair id -> true when both say the same thing, so one entry is enough. */
  same?: Record<string, boolean>
}
export interface Checker { mode: CheckerMode; check(input: CheckInput): Promise<CheckOutput> }
