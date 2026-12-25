import type { Source } from '../types.ts'
import { source as antigravity } from './antigravity/chats.ts'
import { source as claude } from './claude/chats.ts'
import { source as codex } from './codex/chats.ts'
import { source as hermes } from './hermes/chats.ts'
import { source as vibe } from './vibe/chats.ts'

export const SOURCES: Source[] = [claude, antigravity, codex, hermes, vibe]
