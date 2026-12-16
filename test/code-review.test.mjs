import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reviewRange } from "../review-range.ts";
import { reviewPresentation } from "../code-review.ts";
import { reviewHistory } from "./helpers/review-history.mjs";
import { ack, connectIde, plugin, setup, tabs } from "./helpers/environment.mjs";
import { decode, input, payload } from "./helpers/contracts.mjs";

const options = { skip: !plugin, timeout: 25000 };
const source = 'vim.api.nvim_win_get_buf(vim.api.nvim_tabpage_list_wins(0)[2])';
const noteShown = `vim.wait(4200, function() for _,m in ipairs(vim.api.nvim_buf_get_extmarks(${source}, -1, 0, -1, {details=true})) do if vim.inspect(m):find('Only publish') then return true end end end)`;

test("pinned Git history uses immediate parents and literal paths; placement changes need no model", async t => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "review-")));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const { git, first, second, base, head } = await reviewHistory(dir);
	const r = await reviewRange(dir, "main", "topic");
	assert.deepEqual(r.commits.map(c => [c.parent, c.oid]), [[base, first], [first, second], [second, head]]);
	assert.equal(r.commits[0].hunks.length, 2);
	assert.equal(r.commits[0].hunks[0].line, 4);
	assert.match(r.commits[1].hunks[1].patch, /-    const hits = await fetchHits\(url\);/);
	assert.equal(r.commits[2].hunks[0].path, "manual test.txt");
	assert.equal(r.commits[2].hunks[0].status, "D");
	assert.equal(r.commits[2].hunks[1].status, "A");
	assert.equal(await git("rev-parse", "HEAD"), base);
	await assert.rejects(reviewRange(dir, "--all", "topic"), /ref/);
	await assert.rejects(reviewRange(dir, "topic", "main"), /linear/);
	await git("merge", "--no-ff", "topic", "-m", "Merge fixture");
	await assert.rejects(reviewRange(dir, base, "HEAD"), /linear/);
	const a = { note: "note", explanation: "details" };
	assert.deepEqual(reviewPresentation(a), { note: "note", panel: "details" });
	assert.deepEqual(reviewPresentation(a, false), { note: "", panel: "note\n\ndetails" });
});

test("editor guards switches, reuses real buffers and restores branch on end", options, async t => {
	const { workspace, lockDir, remote, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const { git, first, second, base, head } = await reviewHistory(workspace);
	const range = await reviewRange(workspace, base, head);
	const ide = await connectIde(t, lockDir), other = await connectIde(t, lockDir);
	const events = [];
	ide.onNotification = (method, p) => { if (method === "code_review_changed") events.push(payload(method, p)); };
	const call = async (action, revision, args = {}, client = ide) => decode("codeReview", await client.callTool("codeReview",
		input("codeReview", { id: "local", action, ...(revision === undefined ? {} : { revision }), ...args }), 5000));
	await runLua('vim.cmd.edit("search.js"); initial = vim.api.nvim_get_current_buf()');
	const start = await call("start", undefined, { range });
	assert.equal(start.overview, true);
	assert.equal(await remote(tabs), "2");
	await runLua('vim.cmd("PiReview commit 2")');
	assert.equal(await git("rev-parse", "HEAD"), base);
	await assert.rejects(call("jump", 0, { index: 1 }), /Stale/);
	await assert.rejects(call("next", 1, {}, other), /matching/);
	const p = await call("jump", 1, { index: 2 });
	assert.equal(p.index, 2);
	assert.equal(await git("rev-parse", "HEAD"), first);
	assert.equal(await remote(`${source} == initial`), "true");
	assert.equal(await remote('vim.api.nvim_buf_get_lines(initial,3,4,false)[1]'), 'let generation = 0;');
	await call("mark", 2);
	await assert.rejects(call("note", 2, { note: "stale" }), /Stale/);
	assert.equal((await call("note", 3, { note: "Only publish current results" })).shown, true);
	assert.equal(await remote(noteShown), "true");
	await runLua('vim.api.nvim_buf_set_lines(initial, 0, 1, false, {"unsaved"})');
	await assert.rejects(call("next", 3), /Unsaved/);
	await assert.rejects(call("end", 3), /Unsaved/);
	assert.equal(await git("rev-parse", "HEAD"), first);
	await runLua('vim.api.nvim_buf_call(initial, function() vim.cmd("edit!") end)');
	await writeFile(join(workspace, "untracked"), "keep me");
	await assert.rejects(call("next", 3), /not clean/);
	await rm(join(workspace, "untracked"));
	await call("next", 3);
	assert.equal(await git("rev-parse", "HEAD"), second);
	await runLua('vim.cmd("PiReview commit 1")');
	assert.equal((await call("status")).index, 2);
	await call("jump", 5, { index: 6 });
	assert.match(await remote(`vim.api.nvim_buf_get_lines(${source},0,1,false)[1]`), /Deleted/);
	assert.equal(await git("rev-parse", "HEAD"), head);
	await call("end", 6);
	assert.equal(await git("branch", "--show-current"), "main");
	assert.equal(await remote(tabs), "1");
	assert.equal(await git("status", "--porcelain"), "");
	assert.equal(events.at(-1).ended, true);
	assert.equal(events.at(-1).reviewed, 1);
});

test("local presets preserve review state and show the actual parent without navigation", options, async t => {
	const { workspace, lockDir, remote, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const { git, first, base, head } = await reviewHistory(workspace);
	const range = await reviewRange(workspace, base, head);
	const ide = await connectIde(t, lockDir);
	const events = [];
	ide.onNotification = (name, p) => { if (name === "code_review_changed") events.push(p); };
	const call = async (action, revision, args) => decode("codeReview", await ide.callTool("codeReview", {
		id: "layouts", action, revision, ...args,
	}, 5000));
	await call("start", undefined, { range });
	await call("jump", 0, { index: 2 });
	const pos = await call("mark", 1);
	await call("note", 2, { note: "Only publish current results" });
	await runLua(`right=vim.api.nvim_tabpage_list_wins(0)[2]; src=vim.api.nvim_win_get_buf(right)
		vim.api.nvim_win_set_cursor(right,{13,2})
		function inspect_layout()
			local info = { floats=0, diffs=0, windows=0, cursor=vim.api.nvim_win_get_cursor(right),
				win=vim.api.nvim_win_get_position(right), same=vim.api.nvim_win_get_buf(right)==src,
				note=vim.inspect(vim.api.nvim_buf_get_extmarks(src,-1,0,-1,{details=true})):find('Only publish')~=nil }
			for _,win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
				info.windows=info.windows+1
				if vim.api.nvim_win_get_config(win).relative~='' then info.floats=info.floats+1 end
				if vim.wo[win].diff then
					info.diffs=info.diffs+1
					if win~=right then
						local buf=vim.api.nvim_win_get_buf(win)
						info.parent=table.concat(vim.api.nvim_buf_get_lines(buf,0,-1,false),'\\n')
						info.parentPos=vim.api.nvim_win_get_position(win)
						info.readonly=not vim.bo[buf].modifiable
					end
				end
			end
			return vim.json.encode(info)
		end`);
	const inspect = async () => JSON.parse(await remote("inspect_layout()"));
	const act = async action => {
		await runLua(`vim.cmd('PiReview ${action}')`);
		return inspect();
	};
	const original = await git("show", `${base}:search.js`);
	for (const [name, windows, diffs, floats] of [["split",5,2,0],["peek",4,0,3],["stacked",5,2,0],["focus",1,0,0],["inline",2,0,0]]) {
		const info = await act(`layout ${name}`);
		assert.deepEqual([info.windows, info.diffs, info.floats], [windows, diffs, floats], `${name}: ${JSON.stringify(info)}`);
		assert.ok(info.same && info.note);
		assert.deepEqual(info.cursor, [13,2]);
		if (diffs) {
			assert.equal(info.parent, original);
			assert.equal(info.readonly, true);
			assert.ok(name === "split" ? info.parentPos[1] < info.win[1] : info.parentPos[0] < info.win[0]);
		}
		assert.equal((await act("nav")).windows, name === "focus" ? 4 : diffs ? 2 : 1);
		assert.equal((await act("nav")).windows, windows);
		assert.deepEqual(await call("status"), pos);
	}
	assert.equal(events.length, 3);
	assert.equal(await git("rev-parse", "HEAD"), first);
	await act("layout split");
	await call("jump", 2, { index: 6 });
	assert.match((await inspect()).parent, /Check that a slow reply/);
	assert.equal(await remote("vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(right),0,1,false)[1]"), "");
	await call("next", 3);
	assert.equal((await inspect()).parent, "");
	assert.equal((await act("layout stacked")).diffs, 2);
	await call("end", 4);
	assert.equal(await remote(tabs), "1");
	assert.equal(await git("branch", "--show-current"), "main");
});

test("a review does not overwrite external HEAD changes and can restore a detached start", options, async t => {
	const { workspace, lockDir } = await setup(t, plugin, undefined, { editorOnly: true });
	const { git, first, base, head } = await reviewHistory(workspace);
	const range = await reviewRange(workspace, base, head);
	const ide = await connectIde(t, lockDir);
	const call = async (action, revision) => decode("codeReview", await ide.callTool("codeReview", {
		id: "drift", action, revision, ...(action === "start" ? { range } : {}),
	}, 5000));
	await git("switch", "--detach", base);
	await call("start");
	await call("next", 0);
	await git("switch", "topic");
	await assert.rejects(call("next", 1), /HEAD changed/);
	await assert.rejects(call("end", 1), /HEAD changed/);
	assert.equal(await git("branch", "--show-current"), "topic");
	await git("switch", "--detach", first);
	await call("end", 1);
	assert.equal(await git("rev-parse", "HEAD"), base);
	assert.equal(await git("branch", "--show-current"), "");
});

test("Pi confirms once, explains the selected patch, caches on return and restores on disconnect", options, async t => {
	const env = await setup(t, plugin);
	const { git, base, first } = await reviewHistory(env.workspace);
	const decline = env.command("/ide-review main topic");
	(await env.takeDialog("confirm"))(false);
	await decline;
	await env.notification("declined");
	assert.equal(await env.remote(tabs), "1");
	assert.equal(await git("branch", "--show-current"), "main");
	const start = env.command("/ide-review main topic");
	const approve = await env.takeDialog("confirm");
	assert.match(approve.message, /without further prompts/);
	approve(true);
	await start;
	await env.notification("Review open");
	env.background.push({ sees: "let generation = 0", text: "Only publish current results.\n\nAn earlier search must not override a later one." });
	await env.runLua('vim.cmd("PiReview next")');
	assert.equal(await env.remote(noteShown), "true");
	assert.equal(await git("rev-parse", "HEAD"), first);
	await env.runLua('vim.cmd("PiReview mark"); vim.cmd("PiReview next"); vim.cmd("PiReview back")');
	assert.equal(await env.remote(noteShown), "true");
	await env.runLua('vim.cmd("PiReview layout split"); vim.cmd("PiReview layout focus"); vim.cmd("PiReview layout inline")');
	assert.equal(await env.remote(noteShown), "true");
	assert.equal(env.requests.length, 1);
	await env.prompt("Which commit?", { ...ack, sees: first });
	const disconnect = env.command("/ide");
	const select = await env.takeDialog();
	select(select.options[0]);
	await disconnect;
	assert.equal(await env.remote('vim.wait(3000, function() return #vim.api.nvim_list_tabpages()==1 end)'), 'true');
	assert.equal(await git("rev-parse", "HEAD"), base);
});
