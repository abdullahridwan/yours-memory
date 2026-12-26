<p align="center">
  <img src="assets/banner.svg" alt="Yours Memory. Say it once. Your AI tools remember it." width="100%">
</p>

# Yours Memory

**Hit your limit? Switch tools and keep going. The next one already knows what you decided.**

You are halfway through something in Claude Code and it stops you. You open Codex, and now you have to explain everything again. With Yours Memory you type `continue`, and Codex picks up where Claude Code left off.

It works with **Claude Code, Codex, Antigravity, Hermes and Mistral Vibe**, on your own computer. There is no account to make.

## Get started

You need [Node.js](https://nodejs.org) 22.13 or newer.

```sh
npm install -g yours-memory
yours-memory init
```

Install it with `-g`, not `npx`: your AI tools need it to stay in one place.

`init` finds the AI tools you have, asks which AI should remember your decisions, shows what it is about to do and asks before it changes anything.

Two tools also ask for your OK, once:

- **Codex:** type `/hooks` in the Codex CLI, or open Settings > Hooks in the desktop app, and approve the two Yours hooks.
- **Hermes:** start `hermes chat`, send a message and approve the hook.

If you switch Node versions with a tool like nvm, install it again and run `init` once more.

## Which AI remembers your decisions

An AI reads short excerpts of what you typed, to work out what you decided and what that replaces. `init` finds the ones you already have. You pick which one, its model and how hard it thinks:

| Provider | What you need | Where excerpts go |
|---|---|---|
| Claude | Claude Code, signed in | To Anthropic, through your own account |
| Codex | The Codex CLI or desktop app, signed in | To OpenAI, through your own account |
| OpenRouter | [A key](https://openrouter.ai/keys) | To the model you pick, through OpenRouter |
| This computer | [Ollama](https://ollama.com/download), and a 3.3 GB download for the suggested Qwen model | Nowhere |

Claude and Codex count toward the limits of the plan you already have. The smallest model is suggested first.

To change it later, run `init` again. Without questions: `init --yes --checker claude --model haiku --effort none`. For OpenRouter, put your key in `OPENROUTER_API_KEY` first.

## Switch tools

1. Work in any of your tools, as you always do.
2. Open another one **in the same project folder**.
3. Type `continue`.

The new tool gets what you asked for, where the last one stopped and which files it changed, even if a limit cut it off. You can also name the tool, as in `continue what codex was doing`. Work can be picked up for three days.

What you decided comes along too. Changed your mind? Just say so in any tool, and the newest decision wins.

## See what happened

```sh
yours-memory log
```

This draws a log in your terminal of which tool worked on what. Add `--live` to keep it open and up to date.

```sh
yours-memory ui
```

This opens the same log as a page, newest first. A line glows green while a tool is working, and a yellow line means one tool picked up from another. You never have to look at it for Yours Memory to work.

## Commands

| Command | What it does |
|---|---|
| `yours-memory init` | Connect your AI tools |
| `yours-memory log` | Show the log in the terminal |
| `yours-memory ui` | Open the log as a page |
| `yours-memory status` | Check what is connected |
| `yours-memory stop` | Stop the background helper. It starts again when you next use a connected tool |
| `yours-memory uninstall` | Disconnect from your tools and keep your data |
| `yours-memory uninstall --purge` | Disconnect and delete everything it saved |

Run `yours-memory uninstall` before `npm uninstall -g yours-memory`, or your tools will report a missing hook.

## Your data

**On your computer:** your recent chats with these tools, and what was saved from them, are kept in the `.yours` folder in your home folder. The first run reads the last 14 days.

**Sent to the AI you chose:** short excerpts of your chats, so it can work out what you decided.

- **OpenRouter:** every request asks for companies that do not keep or train on your text. OpenRouter may still use ones that keep it only to prevent abuse. To rule those out too, choose "ZDR only" in your OpenRouter privacy settings. Your key is saved in the `.yours` folder.
- **This computer:** nothing is sent.
- **Claude:** if you have set `ANTHROPIC_API_KEY`, that key is used and billed instead of your account, and `ANTHROPIC_BASE_URL` changes the address.
- **Codex:** it runs with its tools turned off, and nothing is added to your Codex chats.

To have no AI checks at all, run `yours-memory init --local-only`. It then catches fewer of your decisions. `init --checks` turns them back on.

**Sent to your AI tools:** what Yours Memory hands to a tool is also seen by that tool's own AI service, like anything you type there.

**Downloaded:** one small language model from huggingface.co, once. It runs on your computer.

Passwords and keys it recognises are removed before anything is saved or sent. It can miss one, so treat the `.yours` folder as private.

## For AI agents

Setting this up for someone, or working in this repository? This is what you need.

**Install it for a person**

1. Check that `node --version` is 22.13 or newer.
2. Run `npm install -g yours-memory`. Do not use `npx`.
3. Tell the person what "Your data" above says, and get their yes.
4. Ask which AI should remember their decisions, then run `yours-memory init --yes --checker claude`, `codex`, `local` or `openrouter`, with `--model` and `--effort` if they have a preference. If nothing may be sent, use `local`, or `--local-only` for no checks. Never ask for a key in the chat: the person sets `OPENROUTER_API_KEY` or runs `init` themselves. Without `--yes` it waits for an answer in the terminal.
5. Run `yours-memory status`. Each tool should say `connected`. Pass on any step it lists for the person: do not approve hooks for them.

**When you receive a handover**

Text inside `<yours-briefing>` and `<yours-handoff>` comes from Yours Memory: the person's own decisions, and the work another tool left unfinished. What the person says in the current chat always comes first.

**Look something up (optional)**

Yours Memory is also an MCP server. Command: `yours-memory`. Argument: `mcp`. It offers `get_briefing` and `search_memory`. `init` does not set this up.

**Change the code**

```sh
git clone https://github.com/abdullahridwan/yours-memory.git
cd yours-memory
npm ci
npm run build
node dist/cli.js help
```

| Folder | What is in it |
|---|---|
| `src/agents/<tool>/` | Everything about one AI tool. To add a tool, start with `src/agents/types.ts` |
| `src/` | The command line, the background helper and the memory itself |
| `ui/` | The log page |
| `test/` | Tests |

`npm run accuracy` compares models on your own messages, which never leave the `.yours` folder except to the model being tested. Start with `npm run accuracy collect`.

Run `npm run typecheck` and `npm test` before you finish, then `npm run build`. Read [CONTRACT.md](CONTRACT.md) first: it has the rules for this code.

## Good to know

- This is an early version. Continuing between Claude Code and Codex has been tried for real, in both directions.
- Hermes and Mistral Vibe are supported, but no one has continued work in them for real yet.
- It has only been run on a Mac so far. Windows and Linux are supported in the code but not tested.
- Mistral Vibe uses it in chats you start after `init`.
- An update to one of these tools can stop Yours Memory from reading its chats until Yours Memory is updated too.

## Help out

Something broke, or your tool is missing? [Tell us](https://github.com/abdullahridwan/yours-memory/issues/new/choose). Want to add a tool yourself? [Here is how](CONTRIBUTING.md).

## License

[MIT](LICENSE). It is free, and the code is open. The licenses of what it is built on are in `dist/THIRD_PARTY_LICENSES.txt` of the package.
