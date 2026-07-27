#!/bin/sh
# Records a Claude Code session's lifecycle state to a file the Stream Deck
# plugin watches.
#
# Deliberately terminal-agnostic: the cmux and otty hooks in ~/.claude/settings.json
# are each guarded on their own terminal's env var, so neither can be the source
# of truth. This writes a plain file that any consumer can read.
#
# Args:
#   $1  state — processing | idle | awaiting | end
#
# Writes ~/.claude/agent-state/<session-id>.json (removed when state=end).

state="$1"
dir="${HOME}/.claude/agent-state"

# Claude passes the hook payload as JSON on stdin.
input=$(cat)

# A Task subagent runs in the background, and while it works the main agent
# often yields — firing a Stop even though the turn isn't over. Such a Stop
# lists the still-running subagent in background_tasks. Treat it as processing
# so a key doesn't flick to idle mid-turn. Whitespace is stripped so the match
# survives pretty-printed JSON; both key orderings are covered.
if [ "$state" = idle ]; then
    bt=$(printf '%s' "$input" | tr -d ' \t\n')
    case "$bt" in
        *'"type":"subagent","status":"running"'*|*'"status":"running","type":"subagent"'*)
            state=processing ;;
    esac
fi

json_str() {
    printf '%s' "$input" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" | head -n 1
}

sid="${CLAUDE_CODE_SESSION_ID:-$(json_str session_id)}"
[ -n "$sid" ] || exit 0

if [ "$state" = end ]; then
    rm -f "$dir/$sid.json"
    exit 0
fi

cwd="$(json_str cwd)"
[ -n "$cwd" ] || cwd="$PWD"

# `otty pane list` reports ids with a p_ prefix that the env var omits.
pane=""
[ -n "$OTTY_PANE_ID" ] && pane="p_${OTTY_PANE_ID#p_}"

pid="${CLAUDE_PID:-$PPID}"

# Bypass-permissions mode is read from the Claude process's own argv, so an
# agent that can never block on a prompt can be shown differently.
bypass=0
ps -o args= -p "$pid" 2>/dev/null | grep -qF -- '--dangerously-skip-permissions' && bypass=1

mkdir -p "$dir"

# Written to a temp file and moved into place so a watcher never reads a
# half-written file.
tmp="$dir/.$sid.$$.tmp"
cat > "$tmp" <<EOF
{"session_id":"$sid","state":"$state","cwd":"$cwd","pane_id":"$pane","pid":"$pid","bypass":$bypass,"updated_at":$(date +%s)}
EOF
mv -f "$tmp" "$dir/$sid.json"
