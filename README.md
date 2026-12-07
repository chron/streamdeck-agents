# streamdeck-agents

A Stream Deck board for running Claude Code sessions. Each key is one agent:
amber when it's blocked waiting on you, blue when a T3 Code thread has finished
and you haven't reviewed it, green while it's working, grey when the turn is
done. Press a key to jump to that agent's Rex pane or T3 Code thread.

The point is peripheral vision. Running several agents at once, the expensive
failure is an agent sitting blocked on a permission prompt while you're looking
at something else. An amber key catches your eye without alt-tabbing through
every pane to find out which one stopped.

Built for a Stream Deck MK.2 (15 keys), macOS, and the Rex terminal.

## How it works

Three pieces:

1. **`hooks/agent-state.sh`** — registered on Claude Code's lifecycle hooks. Each
   invocation writes `~/.claude/agent-state/<session-id>.json` with the session's
   state, cwd, pid and terminal pane id.
2. **`com.paul.agents.sdPlugin/`** — the Stream Deck plugin. Watches that
   directory, renders an SVG per key, and shells out to `rex` to jump to panes.
3. **`tools/`** — icon generation and an HTML preview of the key faces.

State is a plain directory of files rather than a terminal integration, so
sessions outside Rex (such as T3 Code) still appear on the board, just without
a pane to jump to.

### States

| State | Colour | Fired by |
| --- | --- | --- |
| `awaiting` | amber, pulsing | `Notification`, `PermissionRequest` |
| `processing` | green | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse` |
| `idle` | grey | `Stop` |
| — (removed) | | `SessionEnd` |

A `Stop` whose payload still lists a running subagent is recorded as
`processing`, not `idle`. A Task subagent runs in the background and the main
agent often yields while it works, firing a Stop even though the turn isn't
over; without this the key would flick grey mid-turn.

Dead sessions are pruned two ways: `SessionEnd` removes the file, and the plugin
skips any file whose pid is no longer alive (covering a hard kill). T3 Code
threads are the exception; see below.

### T3 Code threads

Claude sessions run by T3 Code get `T3CODE_THREAD_ID`, which the hook records.
For those agents the plugin polls `~/.t3/bin/t3 thread show <id> --json` and
lets T3's view decide the key:

| T3 says | Key |
| --- | --- |
| a pending approval or question | amber |
| running, or background work still going | green |
| completed or failed, not settled | blue, with time since it finished |
| settled | grey |

A hook newer than the last poll still wins, so starting a turn turns the key
green straight away. T3's own snooze dims a key the same way holding it does.

T3 stops an idle thread's Claude process within minutes, so a thread stays on
the board after its process exits, and `SessionEnd` keeps its file. The plugin
deletes the file once T3 reports the thread settled, archived or gone. T3 can
also restart a thread's process under a new session; the newest file per thread
wins.

Pressing the key opens `t3code://threads/<environment>/<thread>`, built from
the thread's `link`. Each `t3` call boots the app's bundled Node, so the plugin
polls one thread at a time: every 5s while active, every 20s otherwise, and
straight away after a hook.

## Actions

### Row 1 — agents

**Agent Slot** — shows one agent. Slots are assigned by *sorted position on the
device* (row, then column), so a second row continues the board rather than
mirroring the first, and a gap in a row doesn't leave a hole in the sequence.
Press to focus that agent's tab.

An amber key replaces its status dot with how long it's been blocked — the
number that actually matters when you're deciding what to unblock first.

**Hold a key (500ms) to snooze it.** For an agent you're deliberately leaving
parked, the key goes dim amber with a small `z`, stops pulsing, and drops out of
the waiting count — but stays visibly blocked, because it is.

The snooze is pinned to the exact hook that raised the prompt, so there's nothing
to un-snooze by hand: the moment anything else happens in that session — you
answer it, the agent moves on — the pin no longer matches and the key goes back
to normal. A genuinely *new* prompt later pulses again.

Agents are sorted by `cwd` + session id, which is stable: a board that
reshuffles as agents come and go is unreadable at a glance.

### Row 2 — status and actions

**Next Waiting Agent** — a count of agents blocked on a prompt. Press to jump to
the next one. Whack it repeatedly to clear every blockage without looking at the
screen. Hold it to snooze *everything* currently blocked — the "I'm heads-down,
quiet down" gesture. With nothing left awake the label switches to `N SNOOZED`,
so a parked backlog never reads as an empty one.

**My PRs CI** — rollup across your open PRs: green tick, amber dots while checks
run, red cross if any fail. Press to open the failing PR (or your PR list).

**Slack Review Queue** — for teams that coordinate review in a Slack channel
rather than on GitHub. If yours posts one message per PR and reviewers react 👀
when they pick it up and ✅ when they're done, that channel *is* the review
queue, and GitHub's own "review requested" list can't see it.

The **big number is unclaimed** — no 👀, no ✅, nobody has it — because a PR
someone else is already looking at isn't yours to grab. The label carries the
total still open. Your own PRs are excluded: if the post ends with a GitHub login
in parens (as PR-announcing bots tend to) that's matched against
`githubLogin`, otherwise the Slack author is matched against `slackUserId`. A ❌
or :nope: counts as waved off, so dismissed PRs don't sit in the count forever.
A PR posted more than once has its reactions merged across every copy.

Press to open the channel. Polls every 90s over a `slackWindowDays` window.

Needs a Slack bot token with `channels:history` and `reactions:read`, **and the
bot invited to the channel** — most bots lack `conversations.join` and can't add
themselves, so until you `/invite` it the key shows `NO ACCESS`.

**Review Queue (GitHub)** — the count for `reviewQuery`, `user-review-requested`
by default, which deliberately excludes *team* review requests. Where review is
coordinated out of band the team queue is noise that's never actioned; what's
left is work assigned directly to you. Press to open the search.

**Dev Restart** — runs `dev-restart`, showing running/ok/failed for a couple of
seconds. Pick `web`, `worker` or both in the key's property inspector.

GitHub keys poll `gh` once a minute; everything else is event-driven.

## Install

```sh
python3 tools/gen-icons.py
cd com.paul.agents.sdPlugin && npm install && cd -
ln -s "$PWD/com.paul.agents.sdPlugin" \
  ~/Library/Application\ Support/com.elgato.StreamDeck/Plugins/com.paul.agents.sdPlugin
```

Register the hooks (idempotent — re-run after changing the event map):

```sh
python3 tools/wire-hooks.py
```

Then restart Stream Deck and drag **Claude Agents → Agent Slot** onto the top
row, plus **Next Waiting Agent** wherever you like.

### Configuration

Everything site-specific lives in `~/.config/streamdeck-agents/config.json` —
copy `config.example.json` and fill in what you use. Nothing is required; keys
whose config is missing render as unconfigured rather than guessing. It's re-read
on every poll, so edits apply without a restart.

| Key | What it does |
| --- | --- |
| `repoDir` | Checkout the `gh` keys run in. The PR and review links are resolved from its remote, so they can't drift from the counts. |
| `githubLogin` | Your login, used to drop your own PRs from the Slack review queue. |
| `reviewQuery` | Search behind the GitHub Review Queue key. |
| `slackToken` | Bot token, or point `slackTokenFile`/`slackTokenVar` at a dotenv file you already keep one in — then there's a single secret to rotate rather than a copy here. |
| `slackChannel`, `slackTeam`, `slackUserId` | The review channel, its workspace, and you. |
| `slackWindowDays` | How far back to read the channel. Default 7. |

For the Slack key, invite the bot to the channel once: `/invite @your-bot`.

## Developing

The plugin respawns automatically when killed, so the edit loop is:

```sh
pkill -f "com.paul.agents.sdPlugin/bin/plugin.js"
```

Preview the key faces without touching hardware:

```sh
node tools/preview.js --example /tmp/preview.html && open /tmp/preview.html
```

Logs land in `com.paul.agents.sdPlugin/logs/`; Stream Deck's own log is
`~/Library/Logs/ElgatoStreamDeck/`, where `[com.paul.agents] Plugin connected`
confirms registration.

## Notes and gotchas

- The hook records `$REX_BLOCK`, the full ID of Claude's pane. Key labels come
  from `rex block call -b <id> title`, the terminal title Claude sets, so they
  track the session's live title.
- The plugin calls `rex` by its full path inside the Rex app's server bundle,
  with `--autostart=false` so a key press never starts a server.
- Quitting Stream Deck over AppleScript reports `-128 User cancelled` even when
  the quit succeeds. Check the pid, don't trust the error.
- Editing `bin/*.js` only needs a plugin respawn, but **manifest changes (new
  actions, new property inspectors) need a full Stream Deck restart**.
- Key actions fire on **key up**, not key down, so a hold can be told apart from
  a tap. Snoozes persist to `~/.claude/agent-state/.snoozed.json`, dot-prefixed
  so the state reader skips it.
- `rex focus <block>` selects a pane but doesn't switch the session the app is
  showing, and AppleScript's `show` switches the session without raising the
  app. Focusing therefore runs `show`, then `rex focus`, then `open -a Rex`. The
  first press asks for permission for Stream Deck to control Rex.
- AppleScript session IDs are the CLI's session ID prefixed with the server's
  ID, so the script matches with `ends with`.
- An agent outside Rex and T3 Code still shows its state and repo, but can't be
  jumped to.
- Claude Code hot-reloads `settings.json` hooks into already-running sessions,
  so `tools/wire-hooks.py` takes effect without restarting anything. A session
  appears on the board at its next hook — an idle one sitting at the prompt has
  fired no events yet, so it stays absent until you give it something to do.

## Uninstall

```sh
rm ~/Library/Application\ Support/com.elgato.StreamDeck/Plugins/com.paul.agents.sdPlugin
cp ~/.claude/settings.json.bak-sdagents ~/.claude/settings.json
```
