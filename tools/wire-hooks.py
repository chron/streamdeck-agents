import json, pathlib
p = pathlib.Path.home()/".claude/settings.json"
d = json.loads(p.read_text())
S = "/Users/paul/workspace/streamdeck-agents/hooks/agent-state.sh"
MAP = {
    "SessionStart":      "processing",
    "UserPromptSubmit":  "processing",
    "PreToolUse":        "processing",
    "PostToolUse":       "processing",
    "Notification":      "awaiting",
    "PermissionRequest": "awaiting",
    "Stop":              "idle",
    "SessionEnd":        "end",
}
hooks = d.setdefault("hooks", {})
for event, state in MAP.items():
    arr = hooks.setdefault(event, [])
    # Idempotent: drop any previous entry of ours before re-adding.
    arr[:] = [e for e in arr if not e.get("_sdagents")]
    arr.append({
        "_sdagents": True,
        "hooks": [{"type": "command", "timeout": 5,
                   "command": f"sh '{S}' {state} || true"}],
    })
p.write_text(json.dumps(d, indent=2) + "\n")
print("wired:", ", ".join(f"{k}={v}" for k, v in MAP.items()))
