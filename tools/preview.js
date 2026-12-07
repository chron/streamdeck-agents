#!/usr/bin/env node
/** Renders the key faces to an HTML page, using live agent state when there is
 * any and a worked example otherwise. Lets the design be judged without
 * dragging keys onto the deck. */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
	ciSvg,
	devRestartSvg,
	nextWaitingSvg,
	reviewsSvg,
	slackReviewsSvg,
	slotSvg,
} from "../com.paul.agents.sdPlugin/bin/render.js";
import { withT3Thread } from "../com.paul.agents.sdPlugin/bin/t3.js";

const STATE_DIR = join(homedir(), ".claude", "agent-state");
const T3_CLI = join(homedir(), ".t3", "bin", "t3");
const REX_CLI = join(
	homedir(),
	"Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
);
const args = process.argv.slice(2);
const forceExample = args.includes("--example");
const OUT = args.find((a) => !a.startsWith("--")) ?? "/tmp/streamdeck-preview.html";

function alive(pid) {
	try {
		process.kill(Number(pid), 0);
		return true;
	} catch (err) {
		return err.code === "EPERM";
	}
}

function t3Thread(id) {
	try {
		const out = execFileSync(T3_CLI, ["thread", "show", id, "--json", "--messages", "0"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		return JSON.parse(out).thread ?? null;
	} catch {
		return null;
	}
}

/** Live sessions, plus T3 threads whose process has ended but T3 still has
 * something to show for. */
function liveAgents() {
	if (!existsSync(STATE_DIR)) return [];
	return readdirSync(STATE_DIR)
		.filter((f) => f.endsWith(".json") && !f.startsWith("."))
		.map((f) => {
			try {
				return JSON.parse(readFileSync(join(STATE_DIR, f), "utf8"));
			} catch {
				return null;
			}
		})
		.filter(Boolean)
		.map((agent) => {
			const isAlive = alive(agent.pid);
			if (!agent.thread_id) return isAlive ? agent : null;
			const thread = t3Thread(agent.thread_id);
			if (!thread) return isAlive ? agent : null;
			const shown = withT3Thread(agent, { thread, fetchedAt: Date.now() });
			return isAlive || shown.state !== "idle" ? shown : null;
		})
		.filter(Boolean)
		.sort((a, b) => `${a.cwd}${a.session_id}`.localeCompare(`${b.cwd}${b.session_id}`));
}

function paneTitles(agents) {
	const titles = new Map();
	for (const { pane_id: id } of agents) {
		if (!id?.startsWith("block:")) continue;
		try {
			const out = JSON.parse(
				execFileSync(REX_CLI, ["--autostart=false", "block", "call", "-b", id, "title"], { encoding: "utf8" }),
			);
			titles.set(id, String(out.title ?? "").replace(/^[✳✻✽*∗•]\s*/u, "").trim());
		} catch {
			// A pane that's gone or a Rex that isn't running just leaves the label blank.
		}
	}
	return titles;
}

const EXAMPLE = [
	{ state: "awaiting", cwd: "/Users/paul/workspace/hub", pane_id: "x1", _title: "Commit and ship changes" },
	{ state: "processing", cwd: "/Users/paul/workspace/hub", pane_id: "x2", _title: "Review package.json for unused deps" },
	{ state: "review", cwd: "/Users/paul/workspace/slackbot", pane_id: "x3", _title: "Create tool calling eval script" },
	{ state: "idle", cwd: "/Users/paul/workspace/lgtm", pane_id: "x4", _title: "Wire up review webhook" },
	{
		state: "awaiting",
		cwd: "/Users/paul/workspace/hub",
		pane_id: "x5",
		_title: "Backfill interview transcripts",
		_snoozed: true,
	},
];

const live = forceExample ? [] : liveAgents();
const titles = paneTitles(live);
const agents = live.length > 0 ? live : EXAMPLE;
const source = live.length > 0 ? `${live.length} live agent(s)` : "example data";
const waiting = agents.filter((a) => a.state === "awaiting" && !(a._snoozed || a.t3Snoozed)).length;
const napping = agents.filter((a) => a.state === "awaiting" && (a._snoozed || a.t3Snoozed)).length;

function cells(svgs) {
	return svgs.map((svg) => `<div class="key">${svg}</div>`).join("");
}

function agentRow(pulse) {
	const slots = [];
	for (let i = 0; i < 5; i++) {
		const agent = agents[i];
		slots.push(
			slotSvg(agent, {
				title: agent?._title ?? agent?.title ?? titles.get(agent?.pane_id),
				pulse,
				snoozed: agent?._snoozed ?? agent?.t3Snoozed ?? false,
			}),
		);
	}
	return cells(slots);
}

function statusRow(pulse) {
	return cells([
		nextWaitingSvg(waiting, { pulse, snoozed: napping }),
		nextWaitingSvg(0, { pulse, snoozed: 2 }),
		ciSvg({ status: "passing", count: 3 }),
		slackReviewsSvg({ unclaimed: 4, open: 11 }),
		slackReviewsSvg({ error: "not_in_channel" }),
		reviewsSvg(0),
		devRestartSvg("web", "idle"),
		devRestartSvg("worker", "running"),
	]);
}

writeFileSync(
	OUT,
	`<!doctype html><meta charset="utf-8"><title>Stream Deck key preview</title>
<style>
  body { background:#0b0b0d; color:#e5e5e7; font:14px -apple-system,Helvetica,sans-serif; padding:32px; }
  h1 { font-size:16px; font-weight:600; margin:0 0 4px; }
  p { color:#8e8e93; margin:0 0 28px; }
  h2 { font-size:12px; font-weight:600; color:#8e8e93; text-transform:uppercase;
       letter-spacing:.06em; margin:28px 0 10px; }
  .row { display:flex; gap:10px; }
  .key { width:72px; height:72px; border-radius:9px; overflow:hidden;
         box-shadow:0 2px 6px #0008; }
  .note { margin-top:28px; color:#8e8e93; font-size:12px; max-width:46em; line-height:1.6; }
</style>
<h1>Stream Deck &mdash; Claude agent board</h1>
<p>Rendered from ${source}. Row 1 is agents, row 2 is status and actions.</p>
<h2>Row 1 &mdash; agents</h2><div class="row">${agentRow(false)}</div>
<h2>Row 1, pulse on (amber keys alternate twice a second)</h2>
<div class="row">${agentRow(true)}</div>
<h2>Row 2 &mdash; status and actions</h2><div class="row">${statusRow(false)}</div>
<p class="note">Amber = blocked on a permission prompt or question, showing how
long it has been waiting. Blue = a T3 Code thread finished and not yet reviewed.
Green = working. Grey = turn finished. Press any slot to jump to that
agent&rsquo;s Rex pane or T3 thread; press the counter to jump to the next blocked
one, or the oldest unreviewed thread when nothing is blocked.
Row 2 numbers are illustrative &mdash; the live keys poll <code>gh</code> every 60s.</p>
`,
);

console.log(`wrote ${OUT} (${source})`);
