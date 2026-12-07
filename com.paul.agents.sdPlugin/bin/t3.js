/** How a T3 Code thread maps onto a key. Kept apart from the plugin so
 * `tools/preview.js` can apply the same rules to live threads. */

export const T3_ACTIVE = new Set(["preparing", "starting", "running", "waiting"]);

/** States that want you: blocked on a prompt, or a finished turn you haven't reviewed. */
export function wantsYou(agent) {
	return agent?.state === "awaiting" || agent?.state === "review";
}

/** For a T3 Code thread, T3's own view of it decides the key: it knows about
 * pending questions and whether you've reviewed a finished turn, which hooks
 * can't see. A hook newer than the last poll still wins, so a key doesn't lag
 * behind a turn you've just started.
 *
 * @param {object} agent  a state file's contents
 * @param {{thread: object, fetchedAt: number} | undefined} known  the last `t3 thread show` */
export function withT3Thread(agent, known) {
	if (!known) return agent;
	const { thread, fetchedAt } = known;
	const title = thread.title;
	if (agent.state !== "idle" && agent.updated_at * 1000 > fetchedAt) return { ...agent, title, link: thread.link };

	let state = "idle";
	if (thread.pendingRequestCount > 0) state = "awaiting";
	else if (T3_ACTIVE.has(thread.status) || thread.pendingBackgroundTasks?.length > 0) state = "processing";
	else if ((thread.status === "completed" || thread.status === "failed") && !thread.settled) state = "review";
	const since = Date.parse(thread.updatedAt) / 1000;
	return {
		...agent,
		state,
		title,
		updated_at: Number.isFinite(since) ? since : agent.updated_at,
		t3Snoozed: thread.snoozed === true,
		link: thread.link,
	};
}

/** T3's links point at its hosted web app; the desktop app takes the same
 * environment and thread IDs on its own scheme. */
export function t3DeepLink(link) {
	const match = /\/threads\/([^/]+)\/([^/?#]+)/.exec(link ?? "");
	return match ? `t3code://threads/${match[1]}/${match[2]}` : null;
}
