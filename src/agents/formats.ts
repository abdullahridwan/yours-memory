// How each tool's settings file is edited. Only the installer needs this: it brings in the YAML and TOML parsers.
import { APP } from '../config.ts'
import { format as hermes } from './hermes/format.ts'
import type { Agent } from './index.ts'
import type { Format } from './shared/edit.ts'
import { jsonFormat } from './shared/json.ts'
import { format as vibe } from './vibe/format.ts'

const grouped = jsonFormat('hooks', true)
export const FORMATS: Record<Agent, Format> = { claude: grouped, codex: grouped, antigravity: jsonFormat(APP, false), hermes, vibe }
