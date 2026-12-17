// Deterministic local UI fixture, not a replacement for live code analysis.
// Match the selected patch, never just its commit subject, for inline hints.
export function reviewDemoAnswer(data) {
	if (data?.kind === "branch") {
		if (data.branch?.commits !== 3) throw new Error("Unexpected demo branch");
		return "Taken together, this branch makes live search correct under overlapping queries and economical about the work it starts. The final state rests on two cooperating mechanisms: a generation counter decides which request may publish results or clear the loading flag, and a per-search AbortController cancels the request a newer query supersedes.\n\nThe first commit establishes the ordering invariant, the second adds cancellation without relaxing it, and the third proves the invariant with a deterministic test. Cancellation is an optimization layered over correctness: an aborted request may still settle, so the generation guards remain the source of truth. The transport change is what makes cancellation real, by forwarding the signal into fetch.\n\nThe combined diff reads cleanly because nothing introduced early is undone later. The regression test covers result publication but not the intermediate loading flag.\n\n_Local deterministic UI fixture. No external model was called._";
	}
	if (data?.kind === "commit") {
		const explanations = {
			"Ignore stale search replies": "This commit establishes a generation-based ordering invariant for live search: only the most recently started request may publish results or clear the loading state. Network responses can arrive in any order, so completion order cannot determine which query the interface represents.\n\nA shared counter records the latest generation. Each search captures its incremented value before fetching, and both the result assignment and finally cleanup compare that value with the current counter. Guarding the result alone would still let an older finally block clear the loading flag while a newer request was running.\n\nThe counter declaration and the checks are separate hunks implementing one mechanism. They make late completions harmless but do not stop obsolete network work; the next commit adds cancellation without removing this ordering protection.",
			"Cancel superseded requests": "This commit adds resource cancellation to the search algorithm without weakening its generation-based correctness rule. When a new query supersedes the current one, the old request should stop consuming network resources, while only the newest generation may update visible state.\n\nThe shared active-controller reference connects consecutive search invocations. Each invocation aborts that controller, installs a new one, and passes its signal through fetchHits to the browser fetch. The transport change is essential: accepting a signal at the search layer would achieve nothing if fetch never received it.\n\nAbortError is normal during replacement, but other errors still propagate. The generation guards remain necessary because an operation may finish despite cancellation, and an older finally block must not clear the loading state of the newer search.",
			"Test out-of-order replies": "This commit replaces a manual timing check with a reproducible regression test for the search-ordering invariant. The test controls request completion rather than relying on real network delays, making the stale-response failure deterministic.\n\nThe mock captures the first and second fetch completions, releases the newer search first, then releases the older one. The final assertion requires the newer results to remain visible. Because the mock ignores AbortSignal, the test exercises the generation guard even when cancellation cannot stop an older operation.\n\nDeleting the manual reminder and adding the test serve that same validation goal. The assertion covers result publication but not the intermediate loading flag, so an additional check while the newer request remains pending would protect the cleanup invariant too.",
		};
		const prose = explanations[data.commit?.subject];
		if (!prose) throw new Error("Unexpected demo commit");
		return prose + "\n\n_Local deterministic UI fixture. No external model was called._";
	}
	if (data?.kind !== "hunk" || !data.commitExplanation?.trim()) throw new Error("Expected contextual demo hunk request");
	const h = data.selectedHunk;
	const added = h?.patch.split("\n").filter(line => line.startsWith("+")).join("\n") ?? "";
	// All changes hunks combine several commits; explain the final state, not one step.
	if (data.scope === "all changes" && h?.path === "search.js") {
		if (added.includes("+let generation = 0;") && added.includes("+let active;")) return "Declares both pieces of shared state the final search relies on: the generation counter that orders replies and the active controller that cancels superseded work.";
		if (added.includes("+  const id = ++generation;") && added.includes("+  active?.abort();")) return "Each search takes the next generation, cancels the request it supersedes and publishes results or clears loading only while current. Cancellation saves work; the generation check alone decides correctness.";
	}
	if (h?.path === "search.js") {
		if (added.includes("+let generation = 0;")) return "Introduces a counter shared by all searches so each request can be ordered against the latest one. The later result and loading guards use this identity.";
		if (added.includes("+  const id = ++generation;")) return "Tags this search with the next generation and allows results and loading cleanup only while it remains current. Older completions can no longer overwrite the newer UI state.";
		if (added.includes("+let active;")) return "Retains the current request's controller so a later search can cancel the work it supersedes.";
		if (added.includes("+  active?.abort();")) return "Cancels the superseded fetch and gives the new search its own signal. Expected AbortErrors are ignored, while generation checks still decide which request may change the UI.";
	}
	if (h?.path === "transport.js" && added.includes("fetch(url, { signal })")) return "Forwards the controller's signal into the browser fetch, making cancellation at the search layer stop the underlying network request.";
	if (h?.path === "manual test.txt" && h.status === "D") return "Removes the manual timing check now that the new regression test exercises out-of-order replies reproducibly.";
	if (h?.path === "search.test.mjs" && added.includes("requests[1]('pine')")) return "Resolves the newer search before the older one and asserts that its results survive the late reply. The mock lacks cancellation support, so this checks the generation guard independently.";
	throw new Error("Unexpected demo hunk; refusing a generic commit-level fallback");
}
