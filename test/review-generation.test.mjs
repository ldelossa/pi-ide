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
