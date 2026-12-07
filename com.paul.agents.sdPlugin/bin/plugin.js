import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import * as SD from "@elgato/streamdeck";

import { ciSvg, devRestartSvg, nextWaitingSvg, reviewsSvg, slackReviewsSvg, slotSvg, toDataUri } from "./render.js";
import { T3_ACTIVE, t3DeepLink, wantsYou, withT3Thread } from "./t3.js";

// The package ships both a default and a named export depending on resolution.
const streamDeck = SD.default ?? SD.streamDeck;

const STATE_DIR = join(homedir(), ".claude", "agent-state");
// Dot-prefixed so `readAgents` skips it while it sits alongside the state files.
const SNOOZE_PATH = join(STATE_DIR, ".snoozed.json");
// The Rex app keeps its CLI inside the versioned server bundle; `Current` tracks updates.
const REX_CLI = join(
	homedir(),
	"Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
);
const GH = "/opt/homebrew/bin/gh";
// A launcher T3 Code writes on install; it runs the app's bundled CLI.
const T3_CLI = join(homedir(), ".t3", "bin", "t3");
const DEV_RESTART = join(homedir(), "bin", "dev-restart");

const CONFIG_PATH = join(homedir(), ".config", "streamdeck-agents", "config.json");

const SLOT = "com.paul.agents.slot";
const NEXT_WAITING = "com.paul.agents.next-waiting";
const CI = "com.paul.agents.ci";
const REVIEWS = "com.paul.agents.reviews";
const SLACK_REVIEWS = "com.paul.agents.slack-reviews";
const DEV = "com.paul.agents.dev-restart";

/** Everything site-specific lives in `~/.config/streamdeck-agents/config.json`;
 * see `config.example.json`. Keys that need config they haven't got render as
 * unconfigured rather than guessing. */
const DEFAULTS = {
	repoDir: join(homedir(), "workspace"),
	// `user-review-requested` deliberately excludes *team* review requests. Where
	// a team coordinates review out of band, the team queue is noise that's never
	// actioned; what's left is work assigned directly to you.
	reviewQuery: "is:open is:pr user-review-requested:@me",
	githubLogin: null,
	slackToken: null,
	slackTokenFile: null,
	slackTokenVar: "SLACK_BOT_TOKEN",
	slackChannel: null,
	slackTeam: null,
	slackUserId: null,
	slackWindowDays: 7,
};

// GitHub can't answer "what should I review" when review is coordinated in a
// Slack channel instead: one message per PR, 👀 when someone picks it up and ✅
// when they're done. So the review board is that channel's reactions.
const DONE_REACTIONS = new Set(["white_check_mark", "heavy_check_mark", "check", "ballot_box_with_check"]);
const CLAIMED_REACTIONS = new Set(["eyes"]);
// A PR that was explicitly waved off shouldn't sit in the count forever.
const DISMISSED_REACTIONS = new Set(["x", "nope", "no_entry", "no_entry_sign"]);

// A session is dropped from the board this long after its last hook, which
// covers a Claude process killed hard enough to skip SessionEnd.
const STALE_MS = 6 * 60 * 60 * 1000;
const GH_POLL_MS = 60_000;
const SLACK_POLL_MS = 90_000;

/** Visible keys, by action id. */
const keys = new Map();
/** Last image sent per action id, so unchanged keys aren't rewritten. */
const lastImage = new Map();
/** pane_id (a Rex block ID) -> { title }, refreshed from the terminal. */
let paneInfo = new Map();
/** thread_id -> { thread, fetchedAt, hookAt } from `t3 thread show`. */
const threads = new Map();
/** Cached `gh` results; nulls mean "not fetched yet" so keys can render unknown. */
let github = { ci: { status: "unknown", count: 0, failingUrl: null }, reviews: null, repoUrl: null };
/** Cached #pull-requests reading, or `{error}` when Slack can't be read. */
let slackReviews = { error: "unconfigured" };
/** Transient per-key feedback for dev-restart presses. */
const devState = new Map();
/** session_id -> the `updated_at` it was snoozed at. See `isSnoozed`. */
let snoozed = new Map();

let pulseOn = false;

/** A snooze is pinned to the exact hook that raised the prompt, so it clears
 * itself the moment anything else happens in that session — you answered it, or
 * the agent moved on. Nothing to un-snooze by hand, and a genuinely new prompt
 * later still pulses. */
function isSnoozed(agent) {
	if (!agent) return false;
	if (agent.t3Snoozed && wantsYou(agent)) return true;
	return snoozed.get(agent.session_id) === agent.updated_at;
}

function loadSnoozed() {
	try {
		snoozed = new Map(Object.entries(JSON.parse(readFileSync(SNOOZE_PATH, "utf8"))));
	} catch {
		// No file yet, or a bad one: start with nothing snoozed.
	}
}

function saveSnoozed(agents) {
	// Drop entries for sessions that are gone or have moved on, so the file
	// doesn't grow forever.
	const live = new Set(agents.map((a) => a.session_id));
	for (const id of [...snoozed.keys()]) if (!live.has(id)) snoozed.delete(id);
	try {
		writeFileSync(SNOOZE_PATH, JSON.stringify(Object.fromEntries(snoozed)));
	} catch {
		// Losing snoozes across a restart is survivable; a crash isn't.
	}
}

function alive(pid) {
	const n = Number(pid);
	if (!Number.isInteger(n) || n <= 0) return false;
	try {
		process.kill(n, 0);
		return true;
	} catch (err) {
		// EPERM means the process exists but belongs to another user.
		return err.code === "EPERM";
	}
}

function readAgents() {
	if (!existsSync(STATE_DIR)) return [];
	const now = Date.now();
	const agents = [];
	for (const file of readdirSync(STATE_DIR)) {
		if (!file.endsWith(".json") || file.startsWith(".")) continue;
		try {
			const agent = JSON.parse(readFileSync(join(STATE_DIR, file), "utf8"));
			agent.alive = alive(agent.pid);
			// T3 Code stops an idle thread's Claude process within minutes, so a
			// thread outlives its process until T3 says it's settled.
			if (!agent.thread_id && !agent.alive) continue;
			if (!agent.thread_id && now - Number(agent.updated_at) * 1000 > STALE_MS) continue;
			agents.push(agent);
		} catch {
			// A file mid-write or hand-edited: skip it rather than kill the board.
		}
	}
	// T3 can restart a thread's Claude process under a new session, leaving the
	// old one's file behind. Only the newest speaks for the thread.
	const newest = new Map();
	for (const agent of agents) {
		if (!agent.thread_id) continue;
		const seen = newest.get(agent.thread_id);
		if (!seen || agent.updated_at > seen.updated_at) newest.set(agent.thread_id, agent);
	}
	const current = agents.filter((a) => !a.thread_id || newest.get(a.thread_id) === a);
	// Sorted by a stable key so a key keeps showing the same agent as others
	// come and go — a board that reshuffles is unreadable at a glance.
	const key = (a) => `${a.cwd}${a.thread_id || a.session_id}`;
	current.sort((a, b) => key(a).localeCompare(key(b)));
	return current;
}

/** Never start a Rex server just to ask it about panes. */
function rex(args, callback) {
	execFile(REX_CLI, ["--autostart=false", ...args], { timeout: 3000 }, callback);
}

function rexJson(args) {
	return new Promise((resolve) => {
		rex(args, (err, stdout) => {
			if (err) return resolve(null);
			try {
				resolve(JSON.parse(stdout));
			} catch {
				resolve(null);
			}
		});
	});
}

/** Labels come from the terminal title Claude sets on its own pane, so they
 * track renames live rather than whatever the state file last recorded. */
async function refreshPaneInfo() {
	const panes = [...new Set(readAgents().map((a) => a.pane_id).filter((id) => id?.startsWith("block:")))];
	const results = await Promise.all(panes.map((id) => rexJson(["block", "call", "-b", id, "title"])));
	const next = new Map();
	panes.forEach((id, i) => {
		if (!results[i]) return;
		// Claude prefixes its own titles with a status glyph.
		next.set(id, { title: String(results[i].title ?? "").replace(/^[✳✻✽*∗•]\s*/u, "").trim() });
	});
	paneInfo = next;
}

// Each `t3` call boots the app's bundled Node, so threads are polled one at a
// time and no more often than their state can plausibly change.
const T3_ACTIVE_POLL_MS = 5_000;
const T3_IDLE_POLL_MS = 20_000;
let t3Busy = false;

/** Resolves the thread, `"gone"` when T3 no longer has it, or null when T3
 * couldn't be asked. */
function t3Thread(id) {
	return new Promise((resolve) => {
		execFile(T3_CLI, ["thread", "show", id, "--json", "--messages", "0"], { timeout: 10_000 }, (err, stdout) => {
			if (err) return resolve(/no longer available/.test(`${stdout}${err.message}`) ? "gone" : null);
			try {
				resolve(JSON.parse(stdout).thread ?? null);
			} catch {
				resolve(null);
			}
		});
	});
}

function forgetSession(agent) {
	rmSync(join(STATE_DIR, `${agent.session_id}.json`), { force: true });
	threads.delete(agent.thread_id);
}

/** Settled, archived or deleted, with no process left to fire another hook. */
function threadFinished(agent, thread) {
	if (agent.alive) return false;
	if (thread === "gone") return true;
	return thread.archived === true || (thread.settled === true && !T3_ACTIVE.has(thread.status) && !(thread.pendingRequestCount > 0));
}

/** A hook firing means the thread just changed, so it jumps the poll queue. */
function threadDue(agent, now) {
	const known = threads.get(agent.thread_id);
	if (!known || known.hookAt !== agent.updated_at) return true;
	const busy = T3_ACTIVE.has(known.thread.status) || known.thread.pendingRequestCount > 0;
	return now - known.fetchedAt > (busy ? T3_ACTIVE_POLL_MS : T3_IDLE_POLL_MS);
}

async function refreshThreads() {
	if (t3Busy) return;
	t3Busy = true;
	try {
		const agents = readAgents().filter((a) => a.thread_id);
		const live = new Set(agents.map((a) => a.thread_id));
		for (const id of threads.keys()) if (!live.has(id)) threads.delete(id);
		for (const agent of agents) {
			if (!threadDue(agent, Date.now())) continue;
			const thread = await t3Thread(agent.thread_id);
			if (!thread) continue;
			if (threadFinished(agent, thread)) forgetSession(agent);
			else threads.set(agent.thread_id, { thread, fetchedAt: Date.now(), hookAt: agent.updated_at });
		}
	} finally {
		t3Busy = false;
	}
	render();
}

function withThread(agent) {
	return withT3Thread(agent, agent.thread_id && threads.get(agent.thread_id));
}

/** A T3 thread whose process has gone only stays on the board once T3 has
 * confirmed it still has something to show. */
function boardAgents() {
	return readAgents()
		.filter((a) => a.alive || threads.has(a.thread_id))
		.map(withThread);
}

function rollupStatus(rollup) {
	let pending = false;
	for (const check of rollup ?? []) {
		const conclusion = check.conclusion ?? check.state;
		if (["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].includes(conclusion)) return "failing";
		if (check.status === "IN_PROGRESS" || check.status === "QUEUED" || conclusion === "PENDING") pending = true;
	}
	return pending ? "pending" : "passing";
}

function refreshGitHub() {
	const { repoDir, reviewQuery } = loadConfig();

	// Resolved from the checkout rather than configured, so the PR and review
	// links can't drift from the repo the counts came from.
	execFile(GH, ["repo", "view", "--json", "url", "-q", ".url"], { cwd: repoDir, timeout: 20_000 }, (err, stdout) => {
		if (!err && stdout.trim()) github.repoUrl = stdout.trim();
	});

	execFile(
		GH,
		["pr", "list", "--author", "@me", "--state", "open", "--json", "number,url,statusCheckRollup", "--limit", "30"],
		{ cwd: repoDir, timeout: 20_000 },
		(err, stdout) => {
			if (err) return;
			try {
				const prs = JSON.parse(stdout);
				const statuses = prs.map((pr) => ({ pr, status: rollupStatus(pr.statusCheckRollup) }));
				const failing = statuses.find((s) => s.status === "failing");
				github.ci = {
					count: prs.length,
					status: failing ? "failing" : statuses.some((s) => s.status === "pending") ? "pending" : "passing",
					failingUrl: failing?.pr.url ?? null,
				};
				render();
			} catch {
				// Keep the previous reading.
			}
		},
	);

	execFile(
		GH,
		["pr", "list", "--search", reviewQuery, "--json", "number", "--limit", "100"],
		{ cwd: repoDir, timeout: 20_000 },
		(err, stdout) => {
			if (err) return;
			try {
				github.reviews = JSON.parse(stdout).length;
				render();
			} catch {
				// Keep the previous reading.
			}
		},
	);
}

/** Re-read per call rather than cached, so editing the config file takes effect
 * on the next poll instead of needing a plugin restart. */
function loadConfig() {
	let config = {};
	try {
		config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
	} catch {
		// No config file yet: the defaults leave the site-specific keys unset.
	}
	const merged = { ...DEFAULTS, ...config };
	// `slackTokenFile` points at a dotenv-style file you already keep the token
	// in, so there's one secret to rotate rather than a copy living here too.
	if (!merged.slackToken && merged.slackTokenFile) {
		try {
			const pattern = new RegExp(`^\\s*${merged.slackTokenVar}\\s*=\\s*"?([^"\\s]+)"?`, "m");
			merged.slackToken = readFileSync(merged.slackTokenFile.replace(/^~/, homedir()), "utf8").match(pattern)?.[1];
		} catch {
			// Leave it unset; the key renders as unconfigured.
		}
	}
	merged.repoDir = String(merged.repoDir).replace(/^~/, homedir());
	return merged;
}

/** Collapses #pull-requests into a review queue. A PR can be posted more than
 * once (a bump, a reopen), so reactions are merged across every message for it
 * and the newest post decides recency. */
function summariseReviewQueue(messages, { githubLogin, selfUserId }) {
	const prs = new Map();
	for (const message of messages) {
		const number = message.text?.match(/\/pull\/(\d+)/)?.[1];
		if (!number) continue;

		// The bot suffixes the author's GitHub login; a hand-posted link has none,
		// in which case the Slack author stands in for it.
		const author = message.text.match(/\(([^()\s]+)\)\s*$/)?.[1];
		const mine = author ? author === githubLogin : message.user === selfUserId;
		if (mine) continue;

		const entry = prs.get(number) ?? { done: false, claimed: false, dismissed: false, ts: 0 };
		for (const reaction of message.reactions ?? []) {
			if (DONE_REACTIONS.has(reaction.name)) entry.done = true;
			if (CLAIMED_REACTIONS.has(reaction.name)) entry.claimed = true;
			if (DISMISSED_REACTIONS.has(reaction.name)) entry.dismissed = true;
		}
		entry.ts = Math.max(entry.ts, Number(message.ts) || 0);
		prs.set(number, entry);
	}

	const outstanding = [...prs.values()].filter((p) => !p.done && !p.dismissed);
	return {
		open: outstanding.length,
		unclaimed: outstanding.filter((p) => !p.claimed).length,
	};
}

async function refreshSlackReviews() {
	const config = loadConfig();
	const { slackToken, slackChannel, slackWindowDays, githubLogin, slackUserId } = config;
	if (!slackToken || !slackChannel) {
		slackReviews = { error: "unconfigured" };
		return render();
	}
	const oldest = Math.floor(Date.now() / 1000 - slackWindowDays * 86400);
	const url = `https://slack.com/api/conversations.history?channel=${slackChannel}&oldest=${oldest}&limit=200`;
	try {
		const res = await fetch(url, {
			headers: { Authorization: `Bearer ${slackToken}` },
			signal: AbortSignal.timeout(15_000),
		});
		const body = await res.json();
		// `not_in_channel` is the one failure worth calling out on the key: it
		// means the bot just needs inviting, not that anything is broken.
		if (!body.ok) slackReviews = { error: body.error ?? "error" };
		else slackReviews = summariseReviewQueue(body.messages ?? [], { githubLogin, selfUserId: slackUserId });
	} catch {
		slackReviews = { error: "error" };
	}
	render();
}

async function focusAgent(agent) {
	const threadLink = t3DeepLink(agent?.link);
	if (threadLink) return execFile("/usr/bin/open", [threadLink], () => {});
	const blockId = agent?.pane_id;
	if (!blockId?.startsWith("block:")) return;
	// Looked up at press time because a pane keeps its ID when its tab moves
	// to another session.
	const sessionId = (await rexJson(["block", "inspect", blockId, "--json"]))?.session_id;
	if (!sessionId) return;
	// `rex focus` selects the pane but doesn't switch the session the app is
	// showing, and `show` switches it without raising the app. AppleScript
	// session IDs are prefixed with the server's ID, hence `ends with`.
	const script = `tell application "Rex" to show (first session whose id ends with "${sessionId}")`;
	execFile("/usr/bin/osascript", ["-e", script], { timeout: 5000 }, () => {
		rex(["focus", blockId], () => {
			execFile("/usr/bin/open", ["-a", "Rex"], () => {});
		});
	});
}

/** Agent-slot keys take their index from their sorted position on the device,
 * so a second row continues the board instead of mirroring the first, and a
 * gap in the row doesn't leave a hole in the sequence. */
function assignSlots() {
	const slots = [...keys.entries()].filter(([, e]) => e.kind === SLOT);
	const byDevice = new Map();
	for (const entry of slots) {
		const deviceId = entry[1].deviceId ?? "";
		if (!byDevice.has(deviceId)) byDevice.set(deviceId, []);
		byDevice.get(deviceId).push(entry);
	}
	for (const group of byDevice.values()) {
		group.sort(([, a], [, b]) => a.row - b.row || a.column - b.column);
		group.forEach(([, entry], index) => {
			entry.slot = entry.fixedSlot ?? index;
		});
	}
}

function render() {
	loadSnoozed();
	const agents = boardAgents();
	const blocked = agents.filter((a) => a.state === "awaiting");
	const waiting = blocked.filter((a) => !isSnoozed(a));
	const napping = blocked.length - waiting.length;
	const now = Date.now();

	for (const [id, entry] of keys) {
		let svg;
		switch (entry.kind) {
			case NEXT_WAITING:
				svg = nextWaitingSvg(waiting.length, { pulse: pulseOn, snoozed: napping });
				break;
			case CI:
				svg = ciSvg(github.ci);
				break;
			case REVIEWS:
				svg = reviewsSvg(github.reviews);
				break;
			case SLACK_REVIEWS:
				svg = slackReviewsSvg(slackReviews);
				break;
			case DEV:
				svg = devRestartSvg(entry.target, devState.get(id) ?? "idle");
				break;
			default: {
				const agent = agents[entry.slot];
				svg = slotSvg(agent, {
					title: agent?.title ?? paneInfo.get(agent?.pane_id)?.title,
					pulse: pulseOn,
					now,
					snoozed: isSnoozed(agent),
				});
			}
		}
		const image = toDataUri(svg);
		if (lastImage.get(id) === image) continue;
		lastImage.set(id, image);
		entry.action.setImage(image).catch(() => {});
	}
}

function runDevRestart(id, target) {
	devState.set(id, "running");
	render();
	execFile(DEV_RESTART, target.split(/\s+/), { timeout: 60_000 }, (err) => {
		devState.set(id, err ? "failed" : "ok");
		render();
		setTimeout(() => {
			devState.delete(id);
			render();
		}, 2500);
	});
}

streamDeck.actions.onWillAppear((ev) => {
	if (!ev.action.isKey()) return;
	const settings = ev.payload?.settings ?? {};
	const fixed = Number(settings.index);
	keys.set(ev.action.id, {
		action: ev.action,
		kind: ev.action.manifestId,
		deviceId: ev.action.device?.id,
		row: ev.payload?.coordinates?.row ?? 0,
		column: ev.payload?.coordinates?.column ?? 0,
		fixedSlot: Number.isInteger(fixed) ? fixed : undefined,
		target: typeof settings.target === "string" && settings.target.trim() ? settings.target.trim() : "web",
		slot: 0,
	});
	assignSlots();
	render();
});

streamDeck.actions.onWillDisappear((ev) => {
	keys.delete(ev.action.id);
	lastImage.delete(ev.action.id);
	assignSlots();
});

// Lives on the settings namespace, not actions — without this a target picked
// in the property inspector wouldn't apply until the key next appeared.
streamDeck.settings.onDidReceiveSettings((ev) => {
	const entry = keys.get(ev.action.id);
	if (!entry) return;
	const settings = ev.payload?.settings ?? {};
	const fixed = Number(settings.index);
	entry.fixedSlot = Number.isInteger(fixed) ? fixed : undefined;
	if (typeof settings.target === "string" && settings.target.trim()) entry.target = settings.target.trim();
	assignSlots();
	render();
});

// Held rather than tapped. Actions fire on key *up* so the two can be told
// apart; at 500ms a deliberate hold is unmistakable and a normal press is
// nowhere near it.
const LONG_PRESS_MS = 500;
const pressedAt = new Map();

/** Parks a blocked agent: stops the pulse and takes it out of the waiting
 * count, without hiding that it's still blocked. */
function snooze(agents) {
	const targets = agents.filter((a) => wantsYou(a) && !isSnoozed(a));
	if (targets.length === 0) return false;
	for (const agent of targets) snoozed.set(agent.session_id, agent.updated_at);
	saveSnoozed(readAgents());
	render();
	return true;
}

streamDeck.actions.onKeyDown((ev) => {
	pressedAt.set(ev.action.id, Date.now());
});

streamDeck.actions.onKeyUp((ev) => {
	const entry = keys.get(ev.action.id);
	const agents = boardAgents();
	const held = Date.now() - (pressedAt.get(ev.action.id) ?? Date.now());
	pressedAt.delete(ev.action.id);

	if (held >= LONG_PRESS_MS) {
		switch (ev.action.manifestId) {
			// Hold the counter to park everything at once — the "I'm heads-down,
			// quiet down" gesture.
			case NEXT_WAITING:
				if (snooze(agents)) return;
				break;
			case SLOT:
				if (entry && snooze([agents[entry.slot]])) return;
				break;
			default:
				break;
		}
		// Nothing to snooze on this key, so fall through to the normal action
		// rather than swallowing the press.
	}

	switch (ev.action.manifestId) {
		case NEXT_WAITING: {
			// Blocked agents first; with none, the oldest finished turn to review.
			const waiting = agents.filter((a) => a.state === "awaiting" && !isSnoozed(a));
			const review = agents
				.filter((a) => a.state === "review" && !isSnoozed(a))
				.sort((a, b) => a.updated_at - b.updated_at);
			const next = waiting[0] ?? review[0];
			if (next) focusAgent(next);
			return;
		}
		case CI: {
			const url = github.ci.failingUrl ?? (github.repoUrl && `${github.repoUrl}/pulls/@me`);
			if (url) execFile("/usr/bin/open", [url], () => {});
			return;
		}
		case REVIEWS: {
			const { reviewQuery } = loadConfig();
			if (github.repoUrl) {
				const url = `${github.repoUrl}/pulls?q=${encodeURIComponent(reviewQuery)}`;
				execFile("/usr/bin/open", [url], () => {});
			}
			return;
		}
		case SLACK_REVIEWS: {
			const { slackChannel, slackTeam } = loadConfig();
			if (slackChannel && slackTeam) {
				execFile("/usr/bin/open", [`slack://channel?team=${slackTeam}&id=${slackChannel}`], () => {});
			}
			refreshSlackReviews();
			return;
		}
		case DEV:
			if (entry) runDevRestart(ev.action.id, entry.target);
			return;
		default:
			if (entry) focusAgent(agents[entry.slot]);
	}
});

streamDeck.connect();

loadSnoozed();
refreshPaneInfo();
refreshThreads();
refreshGitHub();
refreshSlackReviews();
render();

if (existsSync(STATE_DIR)) {
	// Debounced: one turn can fire several hooks in quick succession.
	let pending;
	watch(STATE_DIR, () => {
		clearTimeout(pending);
		pending = setTimeout(render, 60);
	});
}

// Drives the amber pulse, and re-reads state in case a watch event was missed.
let tick = 0;
setInterval(() => {
	pulseOn = !pulseOn;
	if (++tick % 4 === 0) {
		refreshPaneInfo();
		refreshThreads();
	}
	render();
}, 600);

setInterval(refreshGitHub, GH_POLL_MS);
setInterval(refreshSlackReviews, SLACK_POLL_MS);
