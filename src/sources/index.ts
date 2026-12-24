import type { Source } from '../types.ts'
import { source as antigravity } from './antigravity.ts'
import { source as claude } from './claude.ts'
import { source as codex } from './codex.ts'
import { source as hermes } from './hermes.ts'

export const SOURCES: Source[] = [claude, antigravity, codex, hermes]
