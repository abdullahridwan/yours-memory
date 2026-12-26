# Help with Yours Memory

Thank you for being here. The most useful things you can do:

- [Tell us what broke](#something-broke)
- [Ask for a tool](https://github.com/abdullahridwan/yours-memory/issues/new?template=new-tool.yml) you use
- [Add a tool yourself](#add-a-tool)

## Something broke

[Open a bug report](https://github.com/abdullahridwan/yours-memory/issues/new?template=bug.yml). It asks for:

1. What you did, what you expected and what happened instead.
2. Which AI tools you were using, and your computer.
3. What `yours-memory status` says.

**Everything you post is public.** Never paste your chats, keys or anything from the `.yours` folder without reading it first. `status` and `log` can show your folder names and what you worked on, so remove what is private.

Found a security problem? Open an issue that only says you found one, without any details, and we will find a private way to talk.

## Set up the code

You need Node.js 22.13 or newer.

```sh
git clone https://github.com/abdullahridwan/yours-memory.git
cd yours-memory
npm ci
npm test
```

If you plan to send a change, fork it on GitHub first and clone your fork.

## Add a tool

A tool can be added when both of these are true:

- **It saves its chats on your computer**, in files or a database we can read.
- **It can run a command of ours**, called a hook, when a chat starts or a message is sent, and it gives the hook's answer to the AI. Look for "hooks" in its docs.

Not sure? [Ask for the tool](https://github.com/abdullahridwan/yours-memory/issues/new?template=new-tool.yml) and say what you found. That already helps.

### 1. Make its folder

Make `src/agents/<tool>/` with these four files. The exact shapes are in [`src/agents/types.ts`](src/agents/types.ts).

| File | What it says |
|---|---|
| `info.ts` | Its name, its colors and what people call it in a message |
| `settings.ts` | Where it keeps its files, and what our hook looks like in its settings |
| `hook.ts` | What it sends our hook, and the answer it expects |
| `chats.ts` | How to read its chats |

Copy the tool that is most like yours:

| If your tool | Start from |
|---|---|
| Uses the same hooks as Claude Code | `src/agents/codex/` |
| Keeps its settings in TOML | `src/agents/vibe/` |
| Keeps its settings in YAML | `src/agents/hermes/` |

`chats.ts` is most of the work. It must:

- keep only what the person typed as theirs, not text the tool or a hook added
- skip chats that no person typed in, such as helper agents and scripts
- give each message a key that stays the same every time it is read
- pick up where it stopped, and never read a half-written line
- pass text through `safeHead` or `safeTail`, which remove passwords and keys

### 2. Add it to the lists

Add one line for it in each of these:

- `src/agents/index.ts`
- `src/agents/settings.ts`
- `src/agents/formats.ts`
- `src/agents/hooks.ts`
- `src/agents/chats.ts`
- `ui/src/AgentIcon.tsx`, with the company's own icon

`formats.ts` says how its settings file is edited. For JSON, use `jsonFormat`, which is already there. Other kinds need a `format.ts` in the tool's folder, as Vibe and Hermes have.

### 3. Test it

- Add `test/agents/<tool>.test.ts`. Make up the chats in it. Never copy real ones.
- Add its settings file to `test/install.test.ts`, and its answer to `test/hook.test.ts`.

```sh
npm run typecheck
npm test
npm run build
```

### 4. Try it for real

This connects the AI tools on your own computer to your copy of the code:

```sh
node dist/cli.js init
```

Start something in one tool, stop, open the other in the same folder and type `continue`. Try it in both directions. `node dist/cli.js log` should show who picked up from whom.

When you are done, `node dist/cli.js uninstall` disconnects it again.

## Send your change

Open a pull request and say what you tried for real, and on which computer. "I could not try this part" is a fine answer. The checks then run on Mac, Windows and Linux.

A few rules for the code:

- Short code, few comments, no new packages.
- It has to work on Mac, Windows and Linux, also when a folder has a space in its name.
- Never write what people typed to our own log file.
- Plain words in anything people read.

[CONTRACT.md](CONTRACT.md) has the details of every part. It was written for AI agents building this side by side, so skip its lines about frozen files, reports and not making commits.

By sending a change, you agree that it is shared under the [MIT license](LICENSE).
