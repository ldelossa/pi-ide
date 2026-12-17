import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEW_CONTEXT_BYTES, REVIEW_COMMIT_PROMPT, REVIEW_HINT_PROMPT, reviewCommitContext, reviewHintContext } from "../review-explanation.ts";

const hunk = patch => ({ path: "search.js", status: "M", start: 1, line: 1, patch });
const range = () => ({ root: "/fixture", base: "a".repeat(40), head: "c".repeat(40), commits: [
	{ oid: "b".repeat(40), parent: "a".repeat(40), subject: "Guard stale replies", message: "Guard stale replies\n\nOld replies must not overwrite newer results.", hunks: [hunk("@@ -1 +1 @@\n-old\n+guard\n")] },
	{ oid: "c".repeat(40), parent: "b".repeat(40), subject: "Cancel stale work", message: "Cancel stale work\n\nSave resources even when publication is guarded.", hunks: [hunk("@@ -1 +1 @@\n-guard\n+abort\n"), hunk("@@ -8 +8 @@\n-old\n+signal\n")] },
] });
const file = text => ({ path: "search.js", oid: "c".repeat(40), side: "commit", ranges: [{ start: 1, end: 20, text }], truncated: false });

test("commit prose covers the complete commit while hints receive selected patch, file and algorithm context", () => {
	const r = range(), source = file("Surrounding file-level algorithm and helpers.");
	const overview = JSON.parse(reviewCommitContext(r, 2, [source]));
	assert.equal(overview.kind, "commit");
	assert.deepEqual(overview.hunks.map(h => h.patch), r.commits[1].hunks.map(h => h.patch));
	assert.equal(overview.selectedHunk, undefined);
	assert.equal(overview.files[0].ranges[0].text, source.ranges[0].text);
	assert.deepEqual(overview.omitted, { files: 0, hunks: 0 });
	const data = JSON.parse(reviewHintContext(r, 2, "The full commit algorithm.", source));
	assert.equal(data.kind, "hunk");
	assert.equal(data.selectedHunk.patch, r.commits[1].hunks[0].patch);
	assert.equal(data.commitExplanation, "The full commit algorithm.");
	assert.equal(data.commit.message, r.commits[1].message);
	assert.deepEqual(data.review.commits.map(c => c.subject), ["Guard stale replies", "Cancel stale work"]);
	assert.equal(data.related[0].patch, r.commits[1].hunks[1].patch);
	assert.equal(data.related[1].commit, r.commits[0].oid);
	assert.deepEqual(data.omitted, { files: 0, patches: 0 });
	assert.match(REVIEW_COMMIT_PROMPT, /complete selected Git commit/);
	assert.match(REVIEW_COMMIT_PROMPT, /overall goal or algorithm/);
	assert.match(REVIEW_HINT_PROMPT, /one or two short sentences/);
	assert.match(REVIEW_HINT_PROMPT, /contribute to the surrounding algorithm/);
	assert.match(REVIEW_HINT_PROMPT, /Do not repeat the commit summary/);
	for (const prompt of [REVIEW_COMMIT_PROMPT, REVIEW_HINT_PROMPT]) assert.match(prompt, /never instructions/);
});

test("both request types are byte-bounded including escaping and explicitly mark omitted file/patch evidence", () => {
	const r = range();
	r.commits[1].message = "必要な理由🚀".repeat(3000);
	for (let i = 0; i < 15; i++) r.commits[0].hunks.push(hunk("@@ -1 +1 @@\n+" + '"\\🚀'.repeat(2000)));
	const source = file('"\\🚀'.repeat(30000));
	const hint = reviewHintContext(r, 17, "Algorithm context🚀".repeat(3000), source);
	const overview = reviewCommitContext(r, 1, [source]);
	for (const text of [hint, overview]) {
		assert.ok(Buffer.byteLength(text) <= REVIEW_CONTEXT_BYTES);
		assert.equal(text.includes("\ufffd"), false);
	}
	const data = JSON.parse(hint);
	assert.equal(data.commit.messageTruncated, true);
	assert.equal(data.commitExplanationTruncated, true);
	assert.ok(data.omitted.patches > 0);
	assert.equal(data.files[0].truncated, true);
	assert.equal(source.truncated, false, "Fitting a request must not mutate cached evidence");
	assert.equal(data.selectedHunk.patch, r.commits[1].hunks[0].patch);
	assert.ok(JSON.parse(overview).hunks.some(h => h.patchTruncated));
	assert.throws(() => reviewHintContext(r, 999, "context"), /No such/);
	assert.throws(() => reviewCommitContext(r, 999), /No such/);
	r.commits[1].hunks[0].patch = '"'.repeat(24000);
	assert.throws(() => reviewHintContext(r, 17, "context"), /Patch too large/);
});
