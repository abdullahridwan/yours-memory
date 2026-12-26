# Build contract

Yours reads the session logs of Claude Code, Antigravity, Codex, Hermes and Mistral Vibe, works out the user's current rules and decisions, and injects a short briefing into every new session of any of them. "Yours" is a working title: user-visible names come from `APP` in `src/config.ts` where practical.

`src/types.ts`, `src/config.ts`, `src/db.ts`, `package.json` and the tsconfigs are FROZEN. If one blocks you, do not edit it: work around it and say so in your report.

## House rules
- Node 22.13+, ESM, TypeScript that Node runs by stripping types: no enums, no parameter properties, no namespaces. Relative imports end in `.ts`. `import type` for types.
- No new packages. `yaml`, `onnxruntime-web`, `@huggingface/tokenizers`, React, lucide-react and Inter are installed and get bundled. MCP is hand written.
- Must work on macOS, Linux and Windows: `path.join`, `os.homedir` through `config.ts`, no shell-only commands, paths with spaces and backslashes.
- Never use em dashes anywhere (code, comments, copy). No placeholder text, no TODO. Short code, few comments, no speculative options.
- All SQL uses bound parameters. Never log user text; log counts and error messages only.
- Tests: `node:test`, one file per module at `test/<module>.test.ts`, temp folders through `YOURS_HOME` / `YOURS_USER_HOME` / `CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `HERMES_HOME`, always cleaned up. No network, no real Haiku calls, no browser automation. Fixtures are invented text, never copied from real logs.
- Read-only on the real machine: never write under the real `~/.claude`, `~/.codex`, `~/.gemini`, `~/.hermes`. Never print real log text into your report.
- Touch only the files you own. No git commits. Do not run `npm install`. Do not start long-lived processes, and kill anything you start.
- Verify with `npx tsc --noEmit` (ignore errors in files you do not own) and `node --test test/<yours>.test.ts`.
- Reference implementation in Python: `/Users/abdullahridwan/.gemini/antigravity/scratch/yours-live-harness/{store,daemon,inject,mcp_server}.py`. Port the proven logic, not the leases or guard.

## Modules and exports

### src/agents
One folder per tool (claude, antigravity, codex, hermes, vibe), each with `info.ts` (names), `settings.ts` (where its files are, what our hook looks like in them), `hook.ts` (what it sends our hook and expects back) and `chats.ts` (reads its log); `types.ts` describes them. hermes and vibe also have a `format.ts` for editing YAML and TOML. The files next to the folders are the registries. `src/agents/chats.ts` exports `SOURCES: Source[]` in AGENTS order.
Shared by the readers: `src/agents/shared/text.ts`:
- `cleanUserText(s: string): string` strips anything the person did not type: `<system-reminder>`, `<pasted_content ...>` blocks, `<command-*>`, `<local-command-*>`, `<task-notification>`, `<agent-message>`, `<ci-monitor-event>`, `<ADDITIONAL_METADATA>`, `<environment_context>`, `<user_instructions>`, `<INSTRUCTIONS>`, `[Image ...]` markers, and unwraps `<USER_REQUEST>`. Unclosed blocks are stripped to the end. Also strips the Yours briefing (`<yours-briefing>...</yours-briefing>`).
- `readLines(path, fromByte): Promise<{ lines: { text: string; start: number }[]; next: number }>` complete lines only; `next` is the byte after the last newline; if the file shrank below fromByte, restart at 0. Stream it: files can be hundreds of MB.
- `tail(s, n)`, `head(s, n)` safe string clipping.
File cursors are the byte offset as a string. Tool turns keep at most 600 characters. Agent text at most 4000, user text at most 8000. Skip subagent, sidechain, reviewer and automated sessions: only what a person typed may be role `user`.

### src/projects.ts
- `resolveRoot(folder: string): { root: string; isGit: boolean } | null` git root if there is one (a `.git` file counts, map a worktree to its main repo when readable), else the folder itself. A folder that no longer exists still resolves to itself. null for the home folder, filesystem root, Desktop, Documents, Downloads, temp folders and agent data folders. Normalized, realpath when it exists, case-folded for comparison on Windows.
- `projectFor(db, folder: string | null, paths: string[]): number | null` upserts; cwd first, else the root most of the paths fall under. Paths inside no git root use the nearest folder holding package.json, pyproject.toml, Cargo.toml, go.mod or index.html.
- `listProjects(db): Project[]`, `listWorkspaces(db): Workspace[]`, `createWorkspace(db, name, projectIds): Workspace`, `updateWorkspace(db, id, {name?, projectIds?}): Workspace | null`, `deleteWorkspace(db, id): boolean`

### src/redact.ts
- `redact(s: string): string` replaces secrets with `[secret removed]`: known key prefixes (sk-, sk-ant-, ghp_, github_pat_, xox, AKIA, AIza, hf_, npm_, Stripe, Slack hooks), JWTs, PEM private keys, `password=`/`token:` style pairs, credentials in URLs. Must not mangle ordinary prose, hashes, uuids or file paths.

### src/ingest.ts
- `ingestOnce(db, opts?: { sinceMs?: number; sources?: Source[] }): Promise<{ added: number; projectIds: number[] }>` lists units of all sources (default since: IMPORT_DAYS ago), skips units whose mtime and size are unchanged, reads the rest, merges ALL turns and sorts by createdAt, redacts, resolves projects, inserts with INSERT OR IGNORE, updates sessions and cursors in the same transaction. A session without a cwd keeps the project found so far, and once a project is found its earlier null turns (and their items) are backfilled. Turns older than sinceMs are not stored. One failing source must not stop the others. Concurrent calls share one run.
- `recentTurns(db, { projectIds?: number[]; before?: number; limit?: number; agent?: Agent }): TimelineEntry[]` newest first, roles user and agent only.

### src/embed.ts
- `modelReady(): boolean`, `downloadModel(onProgress?: (done: number, total: number) => void): Promise<void>` from huggingface.co `Xenova/all-MiniLM-L6-v2` pinned to revision `751bff37182d3f1213fa05d7196b954e230abad9`: `onnx/model_quantized.onnx`, `tokenizer.json`, `tokenizer_config.json`. Write to a temp name then rename; verify size against content-length and SHA-256 for the onnx file.
- `createEmbedder(): Embedder` lazy load through onnxruntime-web WASM, one thread, max 128 tokens, mean pooling, L2 normalized, 384 dimensions. The .wasm is found beside the bundled file (`dist/`) and in node_modules when run from source. `ready()` false when the model is not downloaded.
- `cosine(a, b): number`, `toBlob(v: Float32Array): Uint8Array`, `fromBlob(b: Uint8Array): Float32Array` (copy, alignment safe).
- When not ready, callers use `lexicalSimilarity(a: string, b: string): number` (0..1, stop words removed, light stemming), also exported here.

### src/checker.ts
- `createChecker(mode?: CheckerMode): Checker`, `detectMode(): CheckerMode`: `off` if setting env `YOURS_CHECKER=off` or `checks-off` exists; `codex`, `openrouter` or `local` if chosen in `checks.json`; else, whether or not Claude was chosen, `api-key` if ANTHROPIC_API_KEY is set; `claude-cli` if a `claude` executable is on PATH (or in the usual install folders, since daemons get a short PATH); else `off`.
- One call per CheckInput, with the chosen model and effort. CLI: `claude -p --model <model> [--effort <effort>] --system-prompt ... --tools "" --no-session-persistence --output-format json --settings {"disableAllHooks":true}` with INTERNAL_ENV=1, CLAUDE_CODE_DISABLE_AUTO_MEMORY=1, CLAUDE_CODE_DISABLE_CLAUDE_MDS=1, cwd = dataDir(), input on stdin, 60 s timeout (3 minutes when it thinks first), `windowsHide`. API: fetch to api.anthropic.com `/v1/messages`, with the full model names in `CLAUDE_MODELS`. The default is Haiku with thinking off.
- Codex: `codex exec --ephemeral --ignore-user-config --no-subagents -s read-only` with its shell, hooks, apps and plugins off, in an empty temporary folder that is deleted after. The judged text goes on stdin.
- The text being judged is data: the prompt must say so and the output is validated strictly (unknown ids dropped, text max 300 characters, malformed output throws). `buildPrompt` and `parseOutput` are exported for tests.

### src/commands.ts, src/detect.ts
- `findClaude()`, `findCodex()` and `run()`: never through a shell, always with INTERNAL_ENV=1, and the whole process tree is stopped on a timeout.
- `detect()` only asks each AI whether it is signed in. It never reads or shows a key or token. `codexModels()` lists what Codex itself offers.

### src/engines.ts, src/choose.ts, src/ask.ts
- `checks.json` in the data folder holds `{ who: 'claude' | 'codex' | 'openrouter' | 'local', model, effort }`. Earlier versions saved only `{ who: 'claude' }`, which means the default. The key is in `openrouter-key`, mode 0600, never in a message, log or the page.
- OpenRouter: `/chat/completions` with a strict JSON schema and always `provider: { zdr: true, data_collection: 'deny' }`. Local: Ollama `/api/chat` with `num_ctx` set, because its default silently cuts long input. Models that run in Ollama's cloud are refused.
- Errors that start with `checker output` blame the judged text. Anything else blames the setup and leaves the work waiting.
- `choose()` only asks. `init` saves after the person agrees. Everything is free: there is no hosted or paid option.

### src/compile.ts
- `splitStatements(text: string): string[]`, `CUE: RegExp` (statements worth checking: use, switch, instead, no longer, always, never, must, do not, prefer, decided, let's, go with, drop, remove, rename and so on), `isApproval(text): boolean`
- `compilePending(db, { embedder, checker, limit?: number }): Promise<{ compiled: number; pending: number }>` takes uncompiled turns newest first, and starts over when something newer arrives, so live chats never wait behind a backlog. Only USER turns create rules and decisions. For each: statements matching CUE (max 8) become CheckInput statements; candidate pairs are active or superseded, not deleted, items in the same projectGroup with similarity >= 0.33 (embeddings) or 0.3 (lexical), top 5 per statement. Direction of every pair is decided by createdAt, never by processing order, so an older turn compiled late becomes the superseded one. Short approvals carry the preceding agent message tail as `context` and may only produce a `decision`. Statements within one turn that contradict: the later one wins.
- `origin_key` = `agent|session|turnKey|sha1(normalized statement)`. An item that exists is never recreated, so deleted items stay deleted. `user_locked` items never change text, kind, scope or status: a newer conflicting statement against a pinned or locked item creates a `conflicts` row instead of a pointer. Pointers cannot form cycles.
- Checker off: only statements matching a strict rule or decision pattern become items, `checked=0`, and close pairs go to `conflicts`. Checker error: leave the turn uncompiled, stop this run, throw nothing (return pending). Never retry in a tight loop.
- Dead ends: a failed tool turn followed in the same session by a user or agent statement that names the cause and says it does not work, or the same command failing twice, becomes a `dead_end` reading `<what was tried> failed: <cause>`. Never phrased as an instruction. Conservative: when unsure, create nothing.
- Checker calls run at most 2 at a time but results are applied newest first.

### src/items.ts (owner: compile)
User actions, each sets user_locked=1 and updated_at:
`listItems(db, { projectId?: number | null; status?: ItemStatus; includeWorkspace?: boolean }): ItemView[]` (pinned first, then rules, decisions, dead ends, newest first), `getItem(db, id): ItemView | null`, `createItem(db, { projectId: number | null; text: string; kind?: ItemKind; scope?: ItemScope }): ItemView` (pinned), `updateItem(db, id, { text?, pinned?, scope?, kind? }): ItemView | null`, `deleteItem(db, id): boolean`, `restoreItem(db, id): ItemView | null`, `listConflicts(db, projectId?): Conflict[]`, `resolveConflict(db, id, keep: 'older' | 'newer' | 'both'): boolean`

### src/briefing.ts
- `buildBriefing(db, req: BriefRequest, opts?: { embedder?: Embedder; budgetChars?: number }): Promise<BriefResult>`
  Scope: projectGroup of the project for req.cwd plus scope='everywhere' items. Unknown project: only 'everywhere' items.
  `session`: pinned, the 3 newest decisions, rules, then other decisions, then dead ends; budget 2000 characters (about 500 tokens at most, usually 270). Pinned items are always included, up to 2x the budget.
  `prompt`: only active items not yet in `briefed` for this session at this version (updatedAt), that did not come from this same session, and that are relevant to the prompt (similarity >= 0.3, top 4) or are rules changed since the last briefing. Budget 900 characters. Empty text when there is nothing: never inject filler. If a previously briefed item has since been superseded or deleted, say so once in one line.
  Hermes context lasts one turn only, so for `hermes` a prompt always gets the full session briefing.
  `reset` clears this session's `briefed` rows first. Records what it returned.
- Format: wrapped in `<yours-briefing>` tags, one short intro line saying these are the user's own current rules and decisions gathered from their AI tools, and that the user's messages in this session take priority. Sections RULES, DECISIONS, KNOWN FAILED ATTEMPTS. Each decision shows date and tool, for example `(Dec 20, Codex)`, and `replaces: "..."` when it superseded something. Unchecked items are marked `(unconfirmed)`. Item text is collapsed to one line and cannot close the wrapper tag. Last come up to 3 lines `[Just said (pending check): "..." (2 min ago, Codex)]` (`Said earlier` after an hour): cue statements from uncompiled messages of the last 24 hours in the same projectGroup, from other sessions only, each told once per session.

### src/hook.ts (own bundle `dist/hook.js`, must load fast: no onnxruntime, no yaml, no server import)
`yours-memory hook <agent> <session|prompt>` reads JSON on stdin and prints that agent's JSON. Exports `runHook(agent, moment, stdin: string): Promise<string>`.
- Exits silently with the agent's neutral output on ANY error or when INTERNAL_ENV is set, exit code always 0, never blocks a prompt, hard limit 2.5 s.
- Asks the daemon first (`POST /api/brief`, 1.8 s timeout), else builds from the database directly without embeddings, and starts the daemon in the background through `ensureDaemon()` from `src/lifecycle.ts`.
- claude and codex: `{"hookSpecificOutput":{"hookEventName":"SessionStart"|"UserPromptSubmit","additionalContext":"..."}}`, nothing at all when empty. stdin has session_id, cwd, source, prompt. source `compact` or `clear` means reset.
- antigravity: events SessionStart and PreInvocation. stdin camelCase: conversationId, workspacePaths, cwd, lastUserInput, invocationNum. PreInvocation only acts when invocationNum is 0. Output `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` or `{}`; any unknown key invalidates it.
- vibe: session_start and pre_agent. stdin session_id, cwd, prompt. Output `{"system_message":"...","hook_specific_output":{"additional_context":"..."}}` or nothing; anything else is shown as an error.
- hermes: pre_llm_call only. stdin session_id, cwd, extra.user_message. Output `{"context":"..."}` or `{}`.

### src/lifecycle.ts
- `ensureDaemon(): void` starts `node <dist/daemon.js>` (or src/daemon.ts from source) detached, hidden, stdio to logPath(), unless daemon.json names a live pid that answers. Cheap and safe to call often: at most one start attempt per 10 s.
- `daemonInfo(): { pid: number; port: number; version: string } | null`, `pingDaemon(timeoutMs?): Promise<Status | null>`, `stopDaemon(): Promise<boolean>`, `readToken(): string` (creates 32 random bytes hex, file mode 0600, atomically), `api<T>(method, path, body?, timeoutMs?): Promise<T>` with the bearer token.

### src/daemon.ts
Entry point. One daemon per data folder: take a lock, listen, then write daemon.json (port, pid, version) atomically; remove it on exit. Every 2 s while things change, backing off to 10 s: ingestOnce then compilePending. Checker calls run in the background and never delay `/api/brief`. Exits after 60 minutes with no log change, hook or UI request. Clean shutdown on SIGTERM, SIGINT. Log file capped at 1 MB.

### src/server.ts
`createServer(ctx): http.Server`, node:http only, binds 127.0.0.1. Tries DEFAULT_PORT then the next 9. `ctx = { db, embedder, checker, status(): Status, onActivity(): void, ingest(): Promise<void>, stop(): void }`.
Security: Host must be 127.0.0.1 or localhost with our port; every `/api` call needs a bearer credential: the token file's value, or the page key from `POST /api/session`, derived from the token so it survives restarts; mutations also need `Content-Type: application/json` and, if Origin is sent, our own origin. No CORS headers. Body limit 256 KB. Constant-time token comparison. CSP `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'`. `yours-memory ui` opens `/#code=<code>` with a one-time code from `POST /api/link`; there are no cookies. Static files from `dist/ui`, no path traversal.

| Route | Body or query | Returns |
|---|---|---|
| GET /api/status | | Status |
| GET /api/projects | | { projects: Project[]; workspaces: Workspace[] } |
| POST /api/workspaces | { name, projectIds } | Workspace |
| PATCH /api/workspaces/:id | { name?, projectIds? } | Workspace |
| DELETE /api/workspaces/:id | | { ok: true } |
| GET /api/items | ?projectId=&status= | { items: ItemView[] } |
| POST /api/items | { projectId, text, kind?, scope? } | ItemView |
| PATCH /api/items/:id | { text?, pinned?, scope?, kind? } | ItemView |
| DELETE /api/items/:id | | { ok: true } |
| POST /api/items/:id/restore | | ItemView |
| GET /api/conflicts | ?projectId= | { conflicts: Conflict[] } |
| POST /api/conflicts/:id | { keep: 'older' \| 'newer' \| 'both' } | { ok: true } |
| GET /api/timeline | ?projectId=&agent=&before=&limit= | { entries: TimelineEntry[] } |
| GET /api/search | ?q=&projectId= | { items: ItemView[]; entries: TimelineEntry[] } |
| GET /api/preview | ?projectId= | { text: string } the session briefing, without recording it |
| POST /api/brief | BriefRequest | BriefResult, after a quick ingest capped at 700 ms |
| POST /api/link | | { code } single use, 5 minutes |
| POST /api/session | { code }, no credential needed | { key } |
| POST /api/stop | | { ok: true } |
Errors: `{ error: string }` with 400, 401, 403, 404, 413 or 500.

### src/install.ts
- `detectAgents(): Agent[]`, `installHooks(agents: Agent[]): InstallResult[]`, `uninstallHooks(): InstallResult[]`, `agentStatuses(db): AgentStatus[]`; `InstallResult = { agent: Agent; ok: boolean; changed: boolean; file: string; note: string | null }`.
- Command: `"<process.execPath>" "<abs path to dist/hook.js>" <agent> <moment>`, quoted for sh, cmd and PowerShell as each agent needs. Our entries are recognised by the `hook.js` path plus agent argument, so install is idempotent and uninstall removes only ours.
- Every edit: parse, back up the original into backupDir() with a timestamp, write a temp file beside it, rename, preserve other hooks, unknown keys, indentation and file mode. If the file does not parse, change nothing and report it. Follow symlinks instead of replacing them.
- claude `settings.json`: SessionStart, UserPromptSubmit (timeout 5). codex `hooks.json`: same two events, note that Codex skips them until the user approves them with /hooks. antigravity `~/.gemini/config/hooks.json`: named hook `yours` with SessionStart and PreInvocation flat handler lists. hermes `config.yaml`: `hooks.pre_llm_call`, edited with the `yaml` Document API so comments survive; never set hooks_auto_accept or write its allowlist, note that Hermes asks once for approval. vibe `~/.vibe/hooks.toml` (or `VIBE_HOME`): two `[[hooks]]` blocks, edited as text so the rest of the file stays as it was.

### src/mcp.ts
`runMcp(): Promise<void>` stdio JSON-RPC (newline-delimited): tools `get_briefing`, `search_memory`. Reads through the daemon with a direct database fallback. `pin_rule` description says to use it only when the user asks. Exports `handleMessage(msg): Promise<object | null>` for tests.

### src/cli.ts
Layout, color and wrapping live in `src/print.ts`. Piped output and `NO_COLOR` give plain text. `log` draws `buildLog` with `src/timeline.ts`, newest last; titles are cleaned of escape codes first.
`yours-memory init | log [--live] [--all] | ui | status | uninstall [--purge] | stop | mcp | hook | help`. Plain friendly output, no jargon, exit codes. `init`: find agents, say plainly what will be read, what is stored and what is sent to Anthropic, ask to continue (skip with `--yes`), download the model with progress, install hooks, start the daemon, print per-agent results and any approval step. `ui`: ensure the daemon, open `http://127.0.0.1:<port>/#code=<code>` in the browser per OS and also print the address. `uninstall`: remove hooks, stop the daemon, keep data unless `--purge`.

### ui/
Vite, React, Inter. Talks only to the routes above.

## Log

`GET /api/log` returns `{ lines: LogLine[] }`, newest first, from `buildLog` in `src/log.ts`. A stretch of work is one chat, cut where it picks up from another agent. Its state comes from its last message and its title is the person's own words; no model writes any of it. A pickup needs a short message that says to continue, and either names another agent seen in the last day or follows another agent's work in the same project. A stretch belongs to the project whose files its latest commands and edits name (`src/where.ts`); the folder the agent was opened in fills the gaps, Codex's per-chat folders do not count, subfolders count as the project above them, and folders an agent renamed are followed. Saved decisions still belong to the opened folder.

## Handoff

On a prompt that asks to carry on (`isPickup`), `buildBriefing` adds a `<yours-handoff>` block from `src/handoff.ts`: what the person asked for, the last agent's last messages and steps, and the uncommitted files. It is the only place where an agent's own text reaches another agent, so it is sent only when asked for, sits outside the briefing, and is marked as a record, not instructions. Mid-chat it is sent only if a different agent worked in the project since, or is named. A chat opened in a folder that says nothing (Desktop, a Codex chat folder) picks up the latest work of the last day and gets that project's decisions.
