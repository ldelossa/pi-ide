import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";
import { REVIEW_FILE_BYTES, reviewFileContext } from "../review-files.ts";

async function fixture(t) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "review-evidence-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	return { root, ...await reviewHistory(root) };
}

test("file context is pinned to the reviewed commit or deleted file's parent, never the mutable checkout", async t => {
	const { root } = await fixture(t);
	const range = await reviewRange(root, "main", "topic");
	assert.doesNotMatch(await readFile(join(root, "search.js"), "utf8"), /let generation/);
	await writeFile(join(root, "search.js"), "Mutable checkout content must never reach the model.\n");
	const context = await reviewFileContext(root, range.commits[0], "search.js");
	assert.equal(context.oid, range.commits[0].oid);
	assert.equal(context.side, "commit");
	assert.match(context.ranges[0].text, /let generation = 0/);
	assert.doesNotMatch(context.ranges[0].text, /Mutable checkout/);
	assert.equal(context.truncated, false);
	const deleted = await reviewFileContext(root, range.commits[2], "manual test.txt");
	assert.equal(deleted.side, "parent");
	assert.equal(deleted.oid, range.commits[2].parent);
	assert.match(deleted.ranges[0].text, /slow reply cannot replace/);
	await assert.rejects(reviewFileContext(root, range.commits[0], "unknown"), /Invalid pinned/);
});

test("file excerpts include surrounding algorithm rows, stay UTF-8 bounded and mark missing large-file context", async t => {
	const { root, git } = await fixture(t);
	const path = "unicode.js";
	await writeFile(join(root, path), Array.from({ length: 2200 }, (_, i) => `source ${i + 1}: 変更🚀 周辺のアルゴリズム`).join("\n"));
	await git("add", path); await git("commit", "-qm", "Add contextual source");
	const commit = { oid: await git("rev-parse", "HEAD"), parent: await git("rev-parse", "HEAD^"),
		hunks: [{ path, status: "A", start: 1500, line: 1500, patch: "@@ -0,0 +1500 @@\n+changed\n" }] };
	const context = await reviewFileContext(root, commit, path);
	assert.equal(context.truncated, true);
	assert.ok(context.ranges.some(r => r.start <= 1500 && r.end >= 1500 && r.text.includes("source 1500:")));
	assert.ok(context.ranges.reduce((n, r) => n + Buffer.byteLength(r.text), 0) <= REVIEW_FILE_BYTES);
	assert.ok(context.ranges.every(r => !r.text.includes("\ufffd")));
	await writeFile(join(root, path), "🚀".repeat(300000));
	await git("add", path); await git("commit", "-qm", "Enlarge source beyond the evidence read budget");
	const large = await reviewFileContext(root, { ...commit, oid: await git("rev-parse", "HEAD") }, path);
	assert.equal(large.truncated, true);
	assert.equal(large.ranges.length, 0);
	assert.match(large.unavailable, /1 MiB read limit/);
});
