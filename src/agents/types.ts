// What each tool's folder has to provide. Adding a tool: one folder with these four files, one line in each
// registry (index, settings, formats, hooks, chats) and its company icon in ui/src/AgentIcon.tsx.
import type { BriefMoment } from '../types.ts'

/** info.ts: plain facts. Also used by the page, so nothing from Node may be imported there. */
export interface AgentInfo {
  label: string
  /** Its book in the banner: the color, and the text on it. */
  color: string
  ink: string
  /** How people refer to it in a message such as "continue what codex did". */
  called: RegExp
  /** Folders the tool makes for a single chat, which say nothing about the project. Matched with forward slashes. */
  throwaway?: RegExp
}

/** settings.ts: where the tool keeps its files and what our hook looks like in them. Bundled into the hook, so no parsers. */
export interface AgentSettings {
  /** Its data folder. Nothing in there is ever a project. */
  home(): string
  /** The tool is on this computer when one of these exists. */
  folders(): string[]
  /** The file our hook goes into. */
  file(): string
  events: [event: string, moment: BriefMoment][]
  /** How the two paths are quoted for the shell this tool uses. */
  program(node: string, hook: string, platform: string): string[]
  /** One hook entry. line is the whole command as text. */
  entry(call: { event: string; moment: BriefMoment; node: string; hook: string; line: string }): Record<string, unknown>
  /** For tools that ask the person before running a new hook. */
  approval?: { note: string; given?(): boolean }
}

/** hook.ts: what the tool sends our hook, and the answer it expects. */
export interface AgentHook {
  /** The answer when there is nothing to say. */
  empty: string
  read(input: any, moment: BriefMoment): { sessionId: unknown; cwd: unknown; prompt: unknown; reset?: boolean } | null
  write(text: string, moment: BriefMoment): object
}
// chats.ts exports a Source (src/types.ts): how to read the tool's own chat log.
