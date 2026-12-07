/** Key-face rendering. Kept separate from the plugin so `tools/preview.js` can
 * render the same faces without connecting to Stream Deck. */

export const THEME = {
	awaiting: { bg: "#7a4a00", bgPulse: "#a86400", text: "#ffe2b0", dot: "#ffb020" },
	processing: { bg: "#0d3b2a", bgPulse: "#0d3b2a", text: "#b8f0d8", dot: "#35d08a" },
	idle: { bg: "#1c1c1e", bgPulse: "#1c1c1e", text: "#8e8e93", dot: "#48484a" },
	empty: { bg: "#141416", bgPulse: "#141416", text: "#3a3a3c", dot: "#2c2c2e" },
	// A blocked agent you've chosen to leave alone: still legibly amber, but
	// dimmed and never pulsing, so it stops competing for attention.
	snoozed: { bg: "#2b2317", bgPulse: "#2b2317", text: "#9c8a66", dot: "#8a6a30" },
	// A finished turn you haven't reviewed yet. Wants you, but nothing is
	// blocked, so it's steady rather than pulsing.
	review: { bg: "#13294b", bgPulse: "#13294b", text: "#c4d8ff", dot: "#5b9bff" },
	reviewSnoozed: { bg: "#18202e", bgPulse: "#18202e", text: "#7d8aa3", dot: "#3d5a8a" },
};

export function escapeXml(s) {
	return String(s).replace(
		/[<>&'"]/g,
		(c) => `&${{ "<": "lt", ">": "gt", "&": "amp", "'": "apos", '"': "quot" }[c]};`,
	);
}

export function wrap(text, maxChars, maxLines) {
	const words = String(text).split(/\s+/).filter(Boolean);
	const lines = [];
	let cur = "";
	for (const word of words) {
		if (!cur) cur = word;
		else if (cur.length + 1 + word.length <= maxChars) cur += ` ${word}`;
		else {
			lines.push(cur);
			cur = word;
			if (lines.length === maxLines) break;
		}
	}
	if (cur && lines.length < maxLines) lines.push(cur);
	if (lines.length === maxLines && lines[maxLines - 1].length > maxChars - 1) {
		lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, maxChars - 1)}…`;
	}
	return lines;
}

/** Compact duration for a key face: 45s, 8m, 2h. */
export function shortDuration(seconds) {
	const s = Math.max(0, Math.floor(seconds));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	return `${Math.floor(s / 3600)}h`;
}

/** @returns {string} raw SVG for an agent slot; `agent` null renders an empty slot. */
export function slotSvg(agent, { title = "", pulse = false, now = Date.now(), snoozed = false } = {}) {
	if (!agent) {
		const t = THEME.empty;
		return (
			`<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72">` +
			`<rect width="72" height="72" fill="${t.bg}"/>` +
			`<text x="36" y="42" font-family="Helvetica" font-size="20" fill="${t.text}" text-anchor="middle">·</text>` +
			`</svg>`
		);
	}

	const wantsYou = agent.state === "awaiting" || agent.state === "review";
	const muted = snoozed && wantsYou;
	const t = muted
		? agent.state === "review"
			? THEME.reviewSnoozed
			: THEME.snoozed
		: (THEME[agent.state] ?? THEME.idle);
	const bg = agent.state === "awaiting" && pulse && !muted ? t.bgPulse : t.bg;
	const repo = String(agent.cwd ?? "").split("/").filter(Boolean).pop() ?? "?";
	const lines = wrap(title || agent.state, 13, 3);

	const body = lines
		.map(
			(line, i) =>
				`<text x="36" y="${34 + i * 12}" font-family="Helvetica" font-size="10" font-weight="600"` +
				` fill="${t.text}" text-anchor="middle">${escapeXml(line)}</text>`,
		)
		.join("");

	// How long it's been waiting on you is the number that actually matters, so
	// a key that wants you trades its status dot for the elapsed wait.
	const waited = Math.floor(now / 1000 - Number(agent.updated_at ?? 0));
	const footer =
		wantsYou && Number.isFinite(waited)
			? `<text x="36" y="68" font-family="Helvetica" font-size="11" font-weight="700"` +
				` fill="${t.dot}" text-anchor="middle">${escapeXml(shortDuration(waited))}</text>`
			: `<circle cx="36" cy="65" r="3.5" fill="${t.dot}"/>`;

	// Dim amber alone reads as "maybe the pulse is mid-cycle", so a snoozed key
	// gets an explicit marker.
	const marker = muted
		? `<text x="66" y="14" font-family="Helvetica" font-size="9" font-weight="700"` +
			` fill="${t.dot}" text-anchor="end">z</text>`
		: "";

	return (
		`<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72">` +
		`<rect width="72" height="72" fill="${bg}"/>` +
		`<text x="36" y="14" font-family="Helvetica" font-size="9" fill="${t.dot}"` +
		` text-anchor="middle">${escapeXml(repo.slice(0, 14))}</text>` +
		marker +
		body +
		footer +
		`</svg>`
	);
}

/** Shared layout for the row-2 status keys: a big value over a small label. */
function statusSvg({ value, label, valueColor, textColor, bg, fontSize = 28 }) {
	return (
		`<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72">` +
		`<rect width="72" height="72" fill="${bg}"/>` +
		`<text x="36" y="40" font-family="Helvetica" font-size="${fontSize}" font-weight="700"` +
		` fill="${valueColor}" text-anchor="middle">${escapeXml(value)}</text>` +
		`<text x="36" y="58" font-family="Helvetica" font-size="9" fill="${textColor}"` +
		` text-anchor="middle">${escapeXml(label)}</text>` +
		`</svg>`
	);
}

const CI_THEME = {
	failing: { bg: "#4a1010", value: "#ff6b6b", text: "#ffc9c9" },
	pending: { bg: "#4a3a00", value: "#ffd60a", text: "#ffeeb0" },
	passing: { bg: "#0d3b2a", value: "#35d08a", text: "#b8f0d8" },
	unknown: { bg: "#1c1c1e", value: "#8e8e93", text: "#8e8e93" },
};

/** @param {{status: "failing"|"pending"|"passing"|"unknown", count: number}} ci */
export function ciSvg(ci) {
	const t = CI_THEME[ci.status] ?? CI_THEME.unknown;
	const value = ci.status === "unknown" ? "–" : ci.status === "failing" ? "✕" : ci.status === "pending" ? "•••" : "✓";
	return statusSvg({
		value,
		label: `${ci.count} PR${ci.count === 1 ? "" : "S"}`,
		valueColor: t.value,
		textColor: t.text,
		bg: t.bg,
		fontSize: ci.status === "pending" ? 20 : 30,
	});
}

/** The Slack review board. The big number is what's *unclaimed* — no 👀 and no
 * ✅ — because a PR someone else is already looking at isn't yours to pick up.
 * The label carries the total still open so the backlog stays visible.
 * @param {{unclaimed: number, open: number} | {error: string}} state */
export function slackReviewsSvg(state) {
	if (state?.error) {
		return statusSvg({
			value: "–",
			label: state.error === "not_in_channel" ? "NO ACCESS" : "SLACK ?",
			valueColor: "#8e8e93",
			textColor: "#6b6b70",
			bg: "#16181d",
			fontSize: 30,
		});
	}
	const { unclaimed = 0, open = 0 } = state ?? {};
	return statusSvg({
		value: String(unclaimed),
		label: `${open} OPEN`,
		valueColor: unclaimed > 0 ? "#c98bdb" : "#8e8e93",
		textColor: "#8e8e93",
		bg: unclaimed > 0 ? "#241a2b" : "#16181d",
		fontSize: 30,
	});
}

export function reviewsSvg(count) {
	const known = Number.isInteger(count);
	return statusSvg({
		value: known ? String(count) : "–",
		label: "TO REVIEW",
		valueColor: known && count > 0 ? "#7aa2f7" : "#8e8e93",
		textColor: "#8e8e93",
		bg: "#16181d",
		fontSize: 30,
	});
}

/** @param {"idle"|"running"|"ok"|"failed"} state */
export function devRestartSvg(target, state) {
	const t = {
		idle: { bg: "#1c1c1e", value: "#8e8e93", text: "#8e8e93" },
		running: { bg: "#4a3a00", value: "#ffd60a", text: "#ffeeb0" },
		ok: { bg: "#0d3b2a", value: "#35d08a", text: "#b8f0d8" },
		failed: { bg: "#4a1010", value: "#ff6b6b", text: "#ffc9c9" },
	}[state];
	const value = { idle: "⟳", running: "•••", ok: "✓", failed: "✕" }[state];
	return statusSvg({
		value,
		label: target.toUpperCase(),
		valueColor: t.value,
		textColor: t.text,
		bg: t.bg,
		fontSize: state === "running" ? 20 : 28,
	});
}

/** @returns {string} raw SVG for the "next waiting agent" key. */
export function nextWaitingSvg(count, { pulse = false, snoozed = 0 } = {}) {
	const t = count > 0 ? THEME.awaiting : snoozed > 0 ? THEME.snoozed : THEME.idle;
	const bg = count > 0 && pulse ? t.bgPulse : t.bg;
	// With everything snoozed the count is honestly 0, so the label carries what
	// you've parked — otherwise the key looks like nothing is blocked at all.
	const label = count === 0 && snoozed > 0 ? `${snoozed} SNOOZED` : "WAITING";
	return (
		`<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72">` +
		`<rect width="72" height="72" fill="${bg}"/>` +
		`<text x="36" y="40" font-family="Helvetica" font-size="30" font-weight="700"` +
		` fill="${t.dot}" text-anchor="middle">${count}</text>` +
		`<text x="36" y="58" font-family="Helvetica" font-size="9" fill="${t.text}"` +
		` text-anchor="middle">${escapeXml(label)}</text>` +
		`</svg>`
	);
}

export function toDataUri(svg) {
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}
