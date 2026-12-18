import assert from "node:assert/strict";
import { setImmediate as drain } from "node:timers/promises";
import { test } from "node:test";
import { ReviewGeneration } from "../review-generation.ts";

const patch = value => ({ path: "search.js", status: "M", start: 1, line: 1, patch: `@@ -1 +1 @@\n-old\n+${value}\n` });
const range = () => ({ root: "/fixture", base: "a".repeat(40), head: "c".repeat(40), commits: [
	{ oid: "b".repeat(40), parent: "a".repeat(40), subject: "Guard requests", message: "Guard requests", hunks: [patch("let generation = 0;"), patch("if (id === generation) publish();")] },
	{ oid: "c".repeat(40), parent: "b".repeat(40), subject: "Cancel requests", message: "Cancel requests", hunks: [patch("active.abort();")] },
] });
function fixture(generate) {
	const r = range(), requests = [], reads = [];
	const engine = new ReviewGeneration(r, async (kind, text, signal) => {
		const data = JSON.parse(text);
		requests.push({ kind, data, signal });
		return generate ? generate(kind, data, signal) : kind === "commit" ? `Full commit ${data.commit.index} algorithm and goal.` : `Hunk ${data.selectedHunk.index} has its own algorithmic role.`;
	}, async (ci, path, signal) => {
		reads.push({ ci, path, signal });
		return { path, oid: r.commits[ci - 1].oid, side: "commit", ranges: [{ start: 1, end: 2, text: "Surrounding file algorithm and helpers." }], truncated: false };
	});
	return { engine, requests, reads };
}

test("commit prose is generated once and same-file hunks have independent contextual hints and caches", async () => {
	const { engine, requests, reads } = fixture();
	const signal = new AbortController().signal;
	assert.equal(await engine.hint(1, signal), "Hunk 1 has its own algorithmic role.");
	assert.equal(await engine.hint(2, signal), "Hunk 2 has its own algorithmic role.");
	assert.deepEqual(requests.map(r => r.kind), ["commit", "hunk", "hunk"]);
	assert.notEqual(requests[1].data.selectedHunk.patch, requests[2].data.selectedHunk.patch);
	assert.equal(requests[1].data.commitExplanation, "Full commit 1 algorithm and goal.");
	assert.equal(requests[2].data.files[0].ranges[0].text, "Surrounding file algorithm and helpers.");
	assert.equal(reads.length, 1);
	assert.equal(await engine.commit(1), "Full commit 1 algorithm and goal.");
	assert.equal(await engine.hint(1, signal), engine.hintCached(1));
	assert.equal(requests.length, 3, "Revisits reuse both caches");
});

test("cancelled hunk work does not restart a shared in-flight commit explanation", async () => {
	const gate = Promise.withResolvers();
	const { engine, requests } = fixture((kind, data) => kind === "commit" ? gate.promise : `Specific hunk ${data.selectedHunk.index}`);
	const first = new AbortController(), second = new AbortController();
	const old = engine.hint(1, first.signal).catch(error => error);
	const current = engine.hint(2, second.signal);
	await drain();
	assert.equal(requests.length, 1);
	first.abort();
	assert.equal(requests[0].signal.aborted, false, "Commit generation belongs to the commit, not the selected hunk");
	gate.resolve("Whole-commit explanation.");
	assert.equal((await old).name, "AbortError");
	assert.equal(await current, "Specific hunk 2");
	assert.equal(engine.hintCached(1), undefined);
	assert.deepEqual(requests.map(r => r.kind), ["commit", "hunk"]);
	assert.equal(requests[1].data.selectedHunk.index, 2);
});

test("changing commits cancels obsolete prose and late results cannot populate its cache", async () => {
	const gate = Promise.withResolvers();
	const { engine, requests } = fixture((kind, data) => data.commit.index === 1 ? gate.promise : "Second commit algorithm.");
	const old = engine.commit(1).catch(error => error);
	await drain();
	engine.select(2);
	assert.equal(requests[0].signal.aborted, true);
	assert.equal(await engine.commit(2), "Second commit algorithm.");
	gate.resolve("Stale first commit result.");
	assert.equal((await old).name, "AbortError");
	assert.equal(engine.commitCached(1), undefined);
	assert.equal(engine.commitCached(2), "Second commit algorithm.");
});

test("model/session abort rejects late hints while preserving completed commit prose for explicit retry", async () => {
	const gate = Promise.withResolvers();
	let hints = 0;
	const { engine, requests } = fixture(kind => kind === "commit" ? "A completed algorithm explanation." : ++hints === 1 ? gate.promise : "Fresh contextual hint.");
	await engine.commit(1);
	const old = engine.hint(1, new AbortController().signal).catch(error => error);
	await drain();
	engine.abort();
	assert.equal(requests.at(-1).signal.aborted, true);
	gate.resolve("A stale hint.");
	assert.equal((await old).name, "AbortError");
	assert.equal(engine.hintCached(1), undefined);
	assert.equal(engine.commitCached(1), "A completed algorithm explanation.");
	assert.equal(await engine.hint(1, new AbortController().signal), "Fresh contextual hint.");
	assert.equal(requests.filter(r => r.kind === "commit").length, 1);
});

test("explicit commit regeneration invalidates only that commit's dependent hints", async () => {
	const { engine, requests } = fixture();
	const signal = new AbortController().signal;
	await engine.hint(1, signal);
	await engine.hint(3, signal);
	engine.forgetCommit(1);
	assert.equal(engine.commitCached(1), undefined);
	assert.equal(engine.hintCached(1), undefined);
	assert.equal(engine.hintCached(3), "Hunk 3 has its own algorithmic role.");
	await engine.hint(1, signal);
	assert.equal(requests.filter(r => r.kind === "commit" && r.data.commit.index === 1).length, 2);
});

test("All changes has its own branch prose and combined hunk hints, separate from commit caches", async () => {
	const r = range();
	r.all = { oid: r.head, parent: r.base, subject: "All changes", message: "1. Guard requests\n2. Cancel requests",
		hunks: [{ ...patch("let generation = 0;"), commits: [1] }, { ...patch("active.abort();"), commits: [1, 2] }] };
	const requests = [], reads = [];
	const engine = new ReviewGeneration(r, async (kind, text) => {
		const data = JSON.parse(text);
		requests.push({ kind, data });
		return kind === "branch" ? "Whole branch goal." : kind === "commit" ? "One commit." : `Combined hint ${data.selectedHunk.index}.`;
	}, async (ci, path) => {
		reads.push(ci);
		return { path, oid: ci === 0 ? r.head : r.commits[ci - 1].oid, side: "commit", ranges: [], truncated: false };
	});
	const signal = new AbortController().signal;
	// Global stops: 3 per-commit hunks, then the 2 combined hunks.
	assert.equal(await engine.hint(5, signal), "Combined hint 2.");
	assert.deepEqual(requests.map(x => x.kind), ["branch", "hunk"]);
	const branch = requests[0].data, hint = requests[1].data;
	assert.equal(branch.kind, "branch");
	assert.deepEqual(branch.branch.messages.map(m => m.number), [1, 2]);
	assert.deepEqual(branch.hunks.map(h => [h.index, h.commits]), [[4, [1]], [5, [1, 2]]]);
	assert.equal(hint.scope, "all changes");
	assert.deepEqual(hint.selectedHunk.commits, [1, 2]);
	assert.equal(hint.selectedHunk.total, 2);
	assert.deepEqual(hint.contributingCommits.map(c => c.subject), ["Guard requests", "Cancel requests"]);
	assert.equal(hint.commitExplanation, "Whole branch goal.");
	assert.equal(hint.related.length, 1, "related patches stay within All changes");
	assert.ok(reads.every(ci => ci === 0), "combined evidence comes from the tip");
	assert.equal(engine.commitCached(1), undefined, "branch prose does not fill commit caches");
	assert.equal(await engine.hint(5, signal), "Combined hint 2.");
	assert.equal(requests.length, 2, "cached revisit");
	assert.equal(await engine.hint(1, signal), "Combined hint 1.");
	assert.deepEqual(requests.slice(2).map(x => x.kind), ["commit", "hunk"]);
	assert.equal(requests[3].data.scope, "commit");
	assert.ok(requests[3].data.related.every(x => x.subject !== "All changes") && requests[3].data.related.length === 2, "commit hints never relate combined hunks");
	engine.forgetCommit(0);
	assert.equal(engine.commitCached(0), undefined);
	assert.equal(engine.hintCached(5), undefined);
	assert.equal(engine.hintCached(1), "Combined hint 1.");
});

// A controllable model: every call waits until released, so tests can observe concurrency and order.
function manual() {
	const calls = [];
	let active = 0, peak = 0;
	const generate = (kind, data, signal) => new Promise((resolve, reject) => {
		active++; peak = Math.max(peak, active);
		const call = { kind, index: kind === "commit" ? data.commit.index : data.selectedHunk.index, signal,
			done: text => { if (call.finished) return; call.finished = true; active--; resolve(text ?? `${kind} ${call.index}`); },
			fail: message => { call.finished = true; active--; reject(new Error(message)); } };
		signal.addEventListener("abort", () => { if (!call.finished) { call.finished = true; active--; } reject(signal.reason); }, { once: true });
		calls.push(call);
	});
	return { calls, generate, peak: () => peak, active: () => active };
}
const settle = async () => { for (let i = 0; i < 20; i++) await drain(); };
const bigRange = () => {
	const r = range();
	r.commits.push({ oid: "d".repeat(40), parent: "c".repeat(40), subject: "Third", message: "Third", hunks: [patch("a"), patch("b"), patch("c")] });
	return r;
};
function prefetchFixture(r = bigRange()) {
	const model = manual();
	const engine = new ReviewGeneration(r, async (kind, text, signal) => model.generate(kind, JSON.parse(text), signal),
		async (ci, path) => ({ path, oid: r.commits[ci - 1].oid, side: "commit", ranges: [], truncated: false }));
	return { engine, ...model };
}

test("prefetch starts with the focused commit and its nearest hints, then the other commits, never more than two calls at once", async () => {
	const { engine, calls, peak } = prefetchFixture();
	// Stops: commit 1 → 1,2; commit 2 → 3; commit 3 → 4,5,6. The user is on stop 5 (commit 3).
	engine.startPrefetch(5);
	await settle();
	const names = () => calls.map(c => `${c.kind}${c.index}`);
	assert.deepEqual(names(), ["commit3", "commit1"], "the focused commit's explanation first");
	calls[0].done(); await settle();
	assert.deepEqual(names().slice(2), ["hunk5"], "then the hint where the user is");
	calls[1].done(); await settle();
	assert.ok(["hunk4", "hunk6"].includes(names()[3]), "then the next nearest hint of that commit, before other explanations");
	calls[2].done(); calls[3].done(); await settle();
	assert.ok(names().slice(4).includes("commit2"), "then the remaining explanations");
	while (calls.some(c => !c.finished)) {
		const open = calls.filter(c => !c.finished);
		for (const c of open) c.done();
		await settle();
	}
	assert.equal(calls.filter(c => c.kind === "hunk").length, 6, "every commit hunk gets a hint");
	assert.equal(calls.filter(c => c.kind === "commit").length, 3);
	assert.equal(peak(), 2);
	assert.equal(engine.hintCached(1), "hunk 1");
});

test("the position the user waits for jumps the queue, and navigation does not cancel prefetched work", async () => {
	const { engine, calls, peak } = prefetchFixture();
	engine.startPrefetch(1);
	await settle();
	assert.equal(calls.length, 2, "two background commit explanations are running");
	// The user opens hunk 6 (commit 3) while both slots are busy: commit 3 waits first in line.
	engine.select(3);
	const waiting = engine.hint(6, new AbortController().signal);
	await settle();
	assert.equal(calls.length, 2);
	assert.ok(calls.every(c => !c.signal.aborted), "select does not cancel prefetched explanations");
	calls[0].done(); await settle();
	assert.equal(`${calls[2].kind}${calls[2].index}`, "commit3", "the waited-for commit takes the free slot");
	calls[2].done(); await settle();
	// Commit 2 is still running; the free slot goes to the waited-for hint before any background hint.
	assert.equal(`${calls[3].kind}${calls[3].index}`, "hunk6");
	calls[3].done("Hint 6."); assert.equal(await waiting, "Hint 6.");
	assert.ok(peak() <= 2);
	// A hint already being prefetched is shared, not requested twice.
	calls[1].done(); await settle();
	const prefetched = calls.find(c => c.kind === "hunk" && c.index !== 6);
	const shared = engine.hint(prefetched.index, new AbortController().signal);
	await settle();
	assert.equal(calls.filter(c => c.kind === "hunk" && c.index === prefetched.index).length, 1);
	prefetched.done("Shared."); assert.equal(await shared, "Shared.");
	engine.abort();
});

test("a failed background item is not retried by the queue, but visiting it retries", async () => {
	const r = range(); // commit 1 → stops 1,2; commit 2 → stop 3
	const { engine, calls } = prefetchFixture(r);
	engine.startPrefetch(1);
	await settle();
	calls[0].done(); calls[1].done(); await settle();
	const hint = n => calls.filter(c => c.kind === "hunk" && c.index === n);
	hint(1)[0].fail("proxy error"); await settle();
	for (const c of calls.filter(c => c.kind === "hunk" && c.index !== 1)) c.done();
	await settle();
	for (const c of calls.filter(c => c.kind === "hunk" && c.index !== 1 && !c.signal.aborted)) c.done?.();
	await settle();
	assert.equal(hint(1).length, 1, "no background retry");
	const visit = engine.hint(1, new AbortController().signal);
	await settle();
	assert.equal(hint(1).length, 2, "a visit retries");
	hint(1)[1].done("Second try."); assert.equal(await visit, "Second try.");
});

test("ending the review stops the queue and cancels running prefetch calls", async () => {
	const { engine, calls } = prefetchFixture();
	engine.startPrefetch(1);
	await settle();
	engine.abort();
	await settle();
	assert.ok(calls.every(c => c.signal.aborted));
	assert.equal(engine.prefetchActive, false);
	assert.equal(calls.length, 2, "nothing new starts");
});

test("skimming past uncached hunks demotes them, so the hunk the user is on gets the next slot", async () => {
	const { engine, calls, active } = prefetchFixture();
	// Stops: commit 1 → 1,2; commit 2 → 3; commit 3 → 4,5,6. Commits 1 and 2 are explained first.
	engine.startPrefetch(1);
	await settle();
	calls[0].done(); calls[1].done(); await settle();
	// Both slots are now busy with background work (commit 3 and one hint).
	assert.equal(active(), 2);
	const before = calls.length;
	// The user skims hunks 1 and 2, then stays on hunk 3; all three ask for a hint.
	engine.focus(1, 1); const a = engine.hint(1, new AbortController().signal).catch(() => {});
	engine.focus(1, 2); const b = engine.hint(2, new AbortController().signal).catch(() => {});
	engine.focus(2, 3); const current = engine.hint(3, new AbortController().signal);
	await settle();
	// Free one slot: the hunk the user is on (3) takes it, not 1 or 2.
	calls.find(c => !c.finished && !c.signal.aborted).done(); await settle();
	const started = calls.slice(before).map(c => `${c.kind}${c.index}`);
	assert.equal(started[0], "hunk3", JSON.stringify(started));
	calls.find(c => c.kind === "hunk" && c.index === 3).done("Current.");
	assert.equal(await current, "Current.");
	engine.abort(); await Promise.all([a, b]);
});

test("a prefetch window limits hints to the nearest commit hunks and moves with the focus", async () => {
	const { engine, calls } = prefetchFixture();
	engine.startPrefetch(1, 2);
	const finish = async () => { for (let i = 0; i < 10; i++) { for (const c of calls.filter(c => !c.finished)) c.done(); await settle(); } };
	await finish();
	const hints = () => calls.filter(c => c.kind === "hunk").map(c => c.index).sort();
	assert.equal(calls.filter(c => c.kind === "commit").length, 3, "every explanation");
	assert.deepEqual(hints(), [1, 2], "only the two nearest hints");
	engine.focus(3, 6);
	await finish();
	assert.deepEqual(hints(), [1, 2, 5, 6]);
	engine.abort();
});
