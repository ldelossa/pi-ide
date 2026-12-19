import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewRange } from "../review-range.ts";

const exec = promisify(execFile);
const editor = { skip: !plugin, timeout: 30000 };

async function repo(dir) {
	dir ??= await mkdtemp(join(tmpdir(), "pi-ide-shapes-"));
	const git = async (...args) => (await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
		"-c", "user.name=Shape Fixture", "-c", "user.email=shape@example.invalid", ...args], { cwd: dir })).stdout.trim();
	await git("init", "-q", "-b", "main");
	return { dir, git, file: (path, text) => writeFile(join(dir, path), text) };
}

const body = n => Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i === 6 ? n : i};`).join("\n") + "\n";

test("a renamed file is one R entry from old to new, with only its real changes as hunks", async () => {
	const { git, file } = await repo();
	await file("old.js", body(0)); await file("same.js", "// unrelated\n" + body(7));
	await git("add", "-A"); await git("commit", "-qm", "Base");
	await git("mv", "old.js", "new.js"); await file("new.js", body(42));
	await git("mv", "same.js", "moved.js");
	await git("commit", "-qam", "Rename and edit");
	const range = await reviewRange(join((await git("rev-parse", "--show-toplevel"))), "HEAD~1", "HEAD");
	const [c] = range.commits;
	assert.deepEqual(c.hunks.map(h => [h.status, h.oldPath, h.path]), [["R", "old.js", "new.js"]]);
	assert.match(c.hunks[0].patch, /-export const v6 = 0;\n\+export const v6 = 42;/);
	assert.deepEqual(c.skipped, [{ path: "same.js → moved.js", reason: "renamed, unchanged" }]);
});

test("merges are reviewed against their first parent and list the commits they brought in", async () => {
	const { git, file } = await repo();
	await file("main.js", body(0)); await git("add", "-A"); await git("commit", "-qm", "Base");
	const base = await git("rev-parse", "HEAD");
	await git("switch", "-qc", "topic");
	await file("topic.js", body(1)); await git("add", "-A"); await git("commit", "-qm", "Topic one");
	await git("switch", "-q", "main");
	await file("side.js", body(2)); await git("add", "-A"); await git("commit", "-qm", "Side work");
	await file("other.js", body(3)); await git("add", "-A"); await git("commit", "-qm", "More side work");
	await git("switch", "-q", "topic");
	await git("merge", "-q", "--no-edit", "main");
	await file("topic.js", body(9)); await git("commit", "-qam", "Topic two");
	const range = await reviewRange(await git("rev-parse", "--show-toplevel"), base, "topic");
	assert.deepEqual(range.commits.map(c => c.subject), ["Topic one", "Merge branch 'main' into topic", "Topic two"]);
	const merge = range.commits[1];
	assert.equal(merge.merge, true);
	assert.equal(merge.parent, range.commits[0].oid, "first parent");
	assert.deepEqual(merge.merged.map(m => m.subject), ["More side work", "Side work"]);
	assert.equal(merge.mergedCount, 2);
	assert.deepEqual([...new Set(merge.hunks.map(h => h.path))].sort(), ["other.js", "side.js"]);
	// All changes stays base..tip; provenance maps merged lines to the merge.
	const side = range.all.hunks.find(h => h.path === "side.js");
	assert.deepEqual(side.commits, [2]);
	// A base off the first-parent line is refused with a clear message.
	await assert.rejects(reviewRange(await git("rev-parse", "--show-toplevel"), "main~1", "topic"), /first-parent history/);
});

test("ranges are not capped at 30 commits", async () => {
	const { git, file } = await repo();
	await file("n.js", body(0)); await git("add", "-A"); await git("commit", "-qm", "Base");
	for (let i = 1; i <= 35; i++) { await file("n.js", body(i)); await git("commit", "-qam", `Step ${i}`); }
	const range = await reviewRange(await git("rev-parse", "--show-toplevel"), "HEAD~35", "HEAD");
	assert.equal(range.commits.length, 35);
});

test("the editor shows a rename as old → new, reads the parent from the old path, and lists merged commits", editor, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	const { git, file } = await repo(env.workspace);
	await file("old.js", body(0)); await git("add", "-A"); await git("commit", "-qm", "Base");
	const base = await git("rev-parse", "HEAD");
	await git("switch", "-qc", "side");
	await file("side.js", body(5)); await git("add", "-A"); await git("commit", "-qm", "Side work");
	await git("switch", "-q", "main");
	await git("switch", "-qc", "topic");
	await git("mv", "old.js", "new.js"); await file("new.js", body(42)); await git("commit", "-qam", "Rename and edit");
	await git("merge", "-q", "--no-edit", "side");
	await git("switch", "-q", "main");
	const range = await reviewRange(env.workspace, base, "topic");
	await env.runLua("vim.o.lines=60;vim.o.columns=200");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "shapes", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	const source = "vim.api.nvim_win_get_buf(require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win()))";
	assert.match(await env.remote(`table.concat(vim.api.nvim_buf_get_lines(${source},0,-1,false),'\\n')`), /R\s+old\.js → new\.js/);
	let pos = await call("jump", 0, { index: 1 });
	await env.runLua("vim.cmd('PiReview layout stacked')");
	const parent = JSON.parse(await env.remote(`(function() for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w))
		if i and i.role=='parent' then return vim.json.encode({line=vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),6,7,false)[1],bar=vim.wo[w].winbar}) end end end)()`));
	assert.equal(parent.line, "export const v6 = 0;", "parent content from old.js");
	assert.match(parent.bar, /Parent · old\.js/);
	await env.runLua("vim.cmd('PiReview layout inline'); require('pi-ide.code_review').command('commit', 2)");
	const overview = await env.remote(`table.concat(vim.api.nvim_buf_get_lines(${source},0,-1,false),'\\n')`);
	assert.match(overview, /Merges 1 commit/);
	assert.match(overview, /[0-9a-f]{8}  Side work/);
	const details = await env.remote(`(function() local d=require('pi-ide.review_details');local cr=require('pi-ide.code_review');local a
		for i=1,30 do local n,v=debug.getupvalue(cr.active,i);if n=='active' then a=v end;if not n then break end end
		return table.concat(d.content(a,2,nil,70),'\\n') end)()`);
	assert.match(details, /^Merge +first-parent diff · brings in 1 commit$/m);
	assert.match(details, /^[0-9a-f]{8}  Side work$/m);
	await call("end", (await call("status")).revision);
});
