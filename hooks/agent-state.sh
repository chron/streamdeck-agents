#!/bin/sh
# Records a Claude Code session's lifecycle state to a file the Stream Deck
# plugin watches.
#
# Deliberately a plain file rather than a terminal integration, so sessions
# outside Rex (such as T3 Code) still show up, just without a pane to jump to.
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

# A T3 Code thread outlives its Claude process: T3 ends idle sessions within
# minutes, and a finished turn still wants reviewing. The plugin removes the
# file once T3 reports the thread settled.
thread="${T3CODE_THREAD_ID:-}"

if [ "$state" = end ]; then
    if [ -z "$thread" ]; then
        rm -f "$dir/$sid.json"
        exit 0
    fi
    state=idle
fi

cwd="$(json_str cwd)"
[ -n "$cwd" ] || cwd="$PWD"

# Rex sets REX_BLOCK to the full ID of the pane Claude runs in.
pane="${REX_BLOCK:-}"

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
{"session_id":"$sid","state":"$state","cwd":"$cwd","pane_id":"$pane","thread_id":"$thread","pid":"$pid","bypass":$bypass,"updated_at":$(date +%s)}
EOF
mv -f "$tmp" "$dir/$sid.json"
