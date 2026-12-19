import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reviewRange } from "../review-range.ts";
import { reviewPresentation } from "../code-review.ts";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewDemoAnswer } from "./helpers/review-demo.mjs";
import { ack, connectIde, plugin, setup, tabs } from "./helpers/environment.mjs";
import { decode, input, payload } from "./helpers/contracts.mjs";

const options = { skip: !plugin, timeout: 25000 };
const source = 'vim.api.nvim_win_get_buf(vim.api.nvim_tabpage_list_wins(0)[2])';
const noteShown = `vim.wait(4200, function() for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if require('pi-ide.review_note').is_window(w) and table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),'\\n'):find('Only publish',1,true) then return true end end end)`;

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
	await assert.rejects(reviewRange(dir, "topic", "main"), /at least one commit/);
	await git("merge", "--no-ff", "topic", "-m", "Merge fixture");
	// A merge is one first-parent step, listing the commits it brought in.
	const merged = await reviewRange(dir, base, "HEAD");
	assert.deepEqual(merged.commits.map(c => [c.merge, c.mergedCount]), [[true, 3]]);
	assert.match(r.commits[0].message, /Ignore stale search replies/);
	const a = { explanation: "A full commit explanation.\n\nWith broader context.", hint: "This hunk retains the active controller for cancellation." };
	assert.deepEqual(reviewPresentation(a), { note: a.hint, panel: a.explanation });
	assert.deepEqual(reviewPresentation(a, false), { note: "", panel: a.explanation });
	const single = { explanation: "A single paragraph with no extra detail." };
	assert.deepEqual(reviewPresentation(single), { note: "", panel: single.explanation });
	const wrapped = { explanation: "Commit-wide context.", hint: "変更🚀 stays useful\nacross soft line breaks." };
	assert.deepEqual(reviewPresentation(wrapped), { note: wrapped.hint, panel: wrapped.explanation });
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
	// Untracked files no longer block a switch (Git refuses to overwrite them);
	// modified tracked files still do.
	await writeFile(join(workspace, "untracked"), "keep me");
	await writeFile(join(workspace, "transport.js"), "changed on disk\n");
	await assert.rejects(call("next", 3), /not clean/);
	await git("checkout", "--", "transport.js");
	await call("next", 3);
	assert.equal(await git("rev-parse", "HEAD"), second);
	assert.equal(await readFile(join(workspace, "untracked"), "utf8"), "keep me", "untracked files survive the switch");
	await rm(join(workspace, "untracked"));
	// Choosing a commit from a hunk opens that commit's overview.
	await runLua('vim.cmd("PiReview commit 1")');
	const chosen = await call("status");
	assert.equal(chosen.overview, true); assert.equal(chosen.commit, 1);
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

test("named layouts and cycling preserve review state and show the actual parent without navigation", options, async t => {
	const { workspace, lockDir, remote, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const { git, first, base, head } = await reviewHistory(workspace);
	const range = await reviewRange(workspace, base, head);
	const ide = await connectIde(t, lockDir);
	const events = [];
	ide.onNotification = (name, p) => { if (name === "code_review_changed") events.push(p); };
	const call = async (action, revision, args) => decode("codeReview", await ide.callTool("codeReview", {
		id: "layouts", action, revision, ...args,
	}, 5000));
	await runLua('vim.g.maplocalleader = ","; vim.o.lines=70; vim.o.columns=180');
	await call("start", undefined, { range });
	await call("jump", 0, { index: 2 });
	const pos = await call("mark", 1);
	await call("note", 2, { note: "Only publish current results" });
	await runLua(`right=vim.api.nvim_tabpage_list_wins(0)[2]; src=vim.api.nvim_win_get_buf(right)
		vim.api.nvim_win_set_cursor(right,{13,2})
		function inspect_layout()
			local info = { floats=0, diffs=0, windows=0, cursor=vim.api.nvim_win_get_cursor(right),
				win=vim.api.nvim_win_get_position(right), same=vim.api.nvim_win_get_buf(right)==src, note=false }
			for _,win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
				if require('pi-ide.review_note').is_window(win) then
					info.note=table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(win),0,-1,false),'\\n'):find('Only publish',1,true)~=nil
				else
				info.windows=info.windows+1
				if vim.api.nvim_win_get_config(win).relative~='' then info.floats=info.floats+1 end
				if vim.wo[win].diff then
					info.diffs=info.diffs+1
					if win~=right then
						local buf=vim.api.nvim_win_get_buf(win)
						info.parent=table.concat(vim.api.nvim_buf_get_lines(buf,0,-1,false),'\\n')
						info.parentPos=vim.api.nvim_win_get_position(win)
						info.parentWindow=win
						info.readonly=not vim.bo[buf].modifiable
					end
				end
				end
			end
			if info.parentWindow and info.note then
				vim.cmd('redraw')
				local a=vim.fn.screenpos(right,15,1).row
				local b=vim.fn.screenpos(info.parentWindow,13,1).row
				info.afterAligned=a>0 and b>0 and a-info.win[1]==b-info.parentPos[1]
			end
			return vim.json.encode(info)
		end`);
	const inspect = async () => JSON.parse(await remote("inspect_layout()"));
	const act = async action => {
		await runLua(`vim.cmd('PiReview ${action}')`);
		return inspect();
	};
	const original = await git("show", `${base}:search.js`);
	assert.deepEqual(JSON.parse(await remote("vim.json.encode(require('pi-ide.review_layout').names)")), ["inline", "stacked", "split"]);
	const completion = JSON.parse(await remote("vim.json.encode(vim.fn.getcompletion('PiReview layout ', 'cmdline'))"));
	assert.deepEqual(completion.sort(), ["inline", "next", "split", "stacked"]);
	assert.deepEqual(JSON.parse(await remote("vim.json.encode(require('pi-ide.review_layout').names)")), ["inline", "stacked", "split"], "Completion must not mutate the cycle");
	await runLua(`local layout=require('pi-ide.review_layout'); local state={layout='inline'}
		for _,name in ipairs({'peek','focus'}) do local ok,err=pcall(layout.select,state,name)
			assert(not ok and tostring(err):find('Expected inline, stacked, split or next',1,true)); assert(state.layout=='inline')
		end
		for _,buf in ipairs(vim.api.nvim_list_bufs()) do if vim.b[buf].pi_ide_menu then
			vim.api.nvim_buf_call(buf,function() assert(vim.fn.maparg('4','n')==''); assert(vim.fn.maparg('5','n')=='') end)
		end end
		vim.api.nvim_win_call(right,function() assert(vim.fn.maparg(',r4','n')==''); assert(vim.fn.maparg(',r5','n')=='') end)`);
	const layouts = [["stacked",5,2,0],["split",5,2,0],["inline",2,0,0]];
	for (const mode of ["named", "next", "keys", "numbers"]) {
		for (const [name, windows, diffs, floats] of layouts) {
			let info;
			if (mode === "keys" || mode === "numbers") {
				// Exercise source mappings on wraparound as well as menu bindings.
				const key = mode === "keys" ? (name === "inline" ? ",rl" : "L")
					: name === "inline" ? ",r1" : name === "stacked" ? "2" : "3";
				await runLua(`${name === "inline" ? "vim.api.nvim_set_current_win(right); " : ""}vim.api.nvim_feedkeys(${JSON.stringify(key)}, "xt", false)`);
				info = await inspect();
			} else info = await act(`layout ${mode === "next" ? "next" : name}`);
			assert.deepEqual([info.windows, info.diffs, info.floats], [windows, diffs, floats], `${mode}/${name}: ${JSON.stringify(info)}`);
			assert.ok(info.same && info.note, `${mode}/${name}: ${JSON.stringify(info)}`);
			assert.deepEqual(info.cursor, [13,2]);
			if (diffs) {
				assert.equal(info.parent, original);
				assert.equal(info.readonly, true);
				if (name === "split") assert.equal(info.afterAligned, true, `${mode}/${name}: ${JSON.stringify(info)}`);
				assert.ok(name === "split" ? info.parentPos[1] < info.win[1] : info.parentPos[0] < info.win[0]);
			}
			assert.equal((await act("nav")).windows, diffs ? 2 : 1);
			assert.equal((await act("nav")).windows, windows);
			assert.deepEqual(await call("status"), pos);
		}
	}
	// Omitting the layout argument uses the same forward cycle.
	assert.equal((await act("layout")).diffs, 2);
	assert.deepEqual(await call("status"), pos);
	assert.equal(events.length, 3);
	assert.equal(await git("rev-parse", "HEAD"), first);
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

test("layout attachment failure falls back to inline with hidden navigation and preserves cached hints", options, async t => {
	const { workspace, lockDir, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	const { git } = await reviewHistory(workspace);
	const range = await reviewRange(workspace, "main", "topic");
	const ide = await connectIde(t, lockDir);
	const call = async (action, revision, args) => decode("codeReview", await ide.callTool("codeReview", { id: "fallback", action, revision, ...args }, 5000));
	await runLua("vim.o.lines=70; vim.o.columns=180");
	await call("start", undefined, { range });
	const position = await call("jump", 0, { index: 4 });
	await call("note", 1, { note: "This hunk cancels the superseded request." });
	await runLua(`right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win())
		src=vim.api.nvim_win_get_buf(right); original=table.concat(vim.api.nvim_buf_get_lines(src,0,-1,false),'\\n')
		vim.api.nvim_win_set_cursor(right,{16,2})
		local layout=require('pi-ide.review_layout'); local real=layout.attach
		layout.attach=function() error('Simulated attachment failure') end
		vim.cmd('PiReview layout split'); layout.attach=real
		function fallback_state()
			local result={windows=0,diffs=0,note=false,cursor=vim.api.nvim_win_get_cursor(right),
				same=table.concat(vim.api.nvim_buf_get_lines(src,0,-1,false),'\\n')==original}
			for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
				if require('pi-ide.review_note').is_window(w) then result.note=true
				else result.windows=result.windows+1; if vim.wo[w].diff then result.diffs=result.diffs+1 end end
			end
			return vim.json.encode(result)
		end`);
	const fallback = JSON.parse(await remote("fallback_state()"));
	assert.deepEqual(fallback, { windows: 1, diffs: 0, note: true, cursor: [16,2], same: true });
	assert.deepEqual(await call("status"), position);
	await runLua("vim.cmd('PiReview nav')");
	assert.equal(JSON.parse(await remote("fallback_state()")).windows, 2);
	await runLua("vim.cmd('PiReview layout next')");
	const paired = JSON.parse(await remote("fallback_state()"));
	assert.equal(paired.diffs, 2);
	assert.equal(paired.windows, 5);
	assert.equal(paired.note, true);
	assert.equal(await remote(`(function() local before; for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
		if w~=right and vim.wo[w].diff then before=w end end
		return vim.api.nvim_win_get_position(before)[1]<vim.api.nvim_win_get_position(right)[1] end)()`), "true", "Fallback must cycle from inline into stacked");
	assert.deepEqual(await call("status"), position);
	await call("end", 1);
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

test("adjacent same-file hunks receive different inline hints while sharing one commit explanation", options, async t => {
	const env = await setup(t, plugin);
	const { git } = await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const prose = reviewDemoAnswer({ kind: "commit", commit: range.commits[0] });
	const hints = range.commits[0].hunks.map(h => reviewDemoAnswer({ kind: "hunk", commitExplanation: prose, selectedHunk: h }));
	const start = env.command("/ide-review main topic");
	const approve = await env.takeDialog("confirm");
	env.background.push({ text: prose }, ...hints.map(text => ({ text })));
	approve(true); await start; await env.notification("Review open");
	const shown = text => env.remote(`vim.wait(4200,function() for _,w in ipairs(vim.api.nvim_list_wins()) do
		if require('pi-ide.review_note').is_window(w) then
			return table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),'\\n')==${JSON.stringify(text)}
		end end end)`);
	await env.runLua('vim.cmd("PiReview jump 1")');
	assert.equal(await shown(hints[0]), "true");
	await env.runLua('vim.cmd("PiReview next")');
	assert.equal(await shown(hints[1]), "true");
	assert.notEqual(hints[0], hints[1]);
	const data = env.requests.map(r => JSON.parse(r.messages.findLast(m => m.role === "user").content));
	assert.deepEqual(data.map(d => d.kind), ["commit", "hunk", "hunk"]);
	assert.equal(data[1].selectedHunk.path, data[2].selectedHunk.path);
	assert.notEqual(data[1].selectedHunk.patch, data[2].selectedHunk.patch);
	assert.equal(data[1].commitExplanation, prose);
	assert.equal(data[2].commitExplanation, prose);
	assert.match(data[2].files[0].ranges[0].text, /let generation = 0/);
	await env.runLua('vim.cmd("PiReview back"); for _=1,3 do vim.cmd("PiReview layout next") end');
	assert.equal(await shown(hints[0]), "true");
	assert.equal(env.requests.length, 3);
	await env.runLua('vim.cmd("PiReview end")');
	assert.equal(await git("branch", "--show-current"), "main");
});

test("Pi confirms once, explains the commit separately from its hunk hint and caches both", options, async t => {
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
	assert.match(approve.message, /pinned-file context/);
	env.background.push(
		{ sees: "let generation = 0", text: "This commit protects the latest search through a generation invariant.\n\nAn earlier search must not override a later one." },
		{ sees: "commitExplanation", text: "Only publish current results." },
	);
	approve(true);
	await start;
	await env.notification("Review open");
	await env.runLua('vim.cmd("PiReview next")');
	assert.equal(await env.remote(noteShown), "true");
	assert.equal(await git("rev-parse", "HEAD"), first);
	await env.runLua('vim.cmd("PiReview note"); vim.cmd("PiReview next"); vim.cmd("PiReview back"); for _=1,3 do vim.cmd("PiReview layout next") end');
	assert.equal(await env.remote("require('pi-ide.review_note').height()"), "0");
	await env.runLua('vim.cmd("PiReview note")');
	assert.equal(await env.remote(noteShown), "true");
	assert.equal(env.requests.length, 2);
	const inline = await env.remote(`(function() for _,w in ipairs(vim.api.nvim_list_wins()) do
		if require('pi-ide.review_note').is_window(w) then return table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),'\\n') end
	end end)()`);
	assert.equal(inline, "Only publish current results.");
	assert.equal(await env.remote("require('pi-ide.review_note').height()"), "3");
	const overview = JSON.parse(env.requests[0].messages.findLast(m => m.role === "user").content);
	assert.equal(overview.kind, "commit");
	assert.equal(overview.hunks.length, 2);
	assert.match(overview.files[0].ranges[0].text, /let generation = 0/);
	const evidence = JSON.parse(env.requests[1].messages.findLast(m => m.role === "user").content);
	assert.equal(evidence.kind, "hunk");
	assert.equal(evidence.selectedHunk.index, 1);
	assert.match(evidence.commitExplanation, /generation invariant/);
	assert.equal(evidence.review.commits.length, 3);
	assert.match(evidence.commit.message, /Ignore stale search replies/);
	await env.runLua('vim.cmd("PiReview mark"); vim.cmd("PiReview next"); vim.cmd("PiReview back")');
	assert.equal(await env.remote(noteShown), "true");
	await env.runLua('for _ = 1, 3 do vim.cmd("PiReview layout next") end');
	assert.equal(await env.remote(noteShown), "true");
	assert.equal(env.requests.length, 2);
	await env.prompt("Which commit?", { ...ack, sees: first });
	assert.ok(env.requests.at(-1).messages.some(m => JSON.stringify(m).includes("An earlier search must not override a later one.")), "Full cached explanation stays available in Pi context");
	const disconnect = env.command("/ide");
	const select = await env.takeDialog();
	select(select.options[0]);
	await disconnect;
	assert.equal(await env.remote('vim.wait(3000, function() return #vim.api.nvim_list_tabpages()==1 end)'), 'true');
	assert.equal(await git("rev-parse", "HEAD"), base);
});

test("/ide-review with a forge spec or link asks the model to fetch the request and start the ordinary review", options, async t => {
	const env = await setup(t, plugin);
	const { git } = await reviewHistory(env.workspace);
	await git("switch", "-q", "main");
	const base = await git("rev-parse", "main");
	const target = "refs/pi-ide/review/github/acme/app/7";
	// The fixture model plays the forge-aware agent: fetch into the private ref, then start the review.
	env.background.push({ text: "Commit prose." });
	const run = env.prompt("/ide-review github://acme/app/7",
		{ tool: "bash", args: { command: `git fetch --no-tags . refs/heads/topic:${target}` }, sees: "refs/pull/N/head" },
		{ tool: "start_code_review", args: { base, head: target } },
		{ text: "The review is open." });
	const approve = await env.takeDialog("confirm");
	approve(true);
	const records = await run;
	const brief = env.requests[0].messages.map(m => JSON.stringify(m)).find(m => m.includes("github://acme/app/7"));
	assert.ok(brief, "the model receives the spec");
	assert.match(brief, /never comment, review, approve, push/);
	assert.match(brief, /Never run checkout, switch, reset, stash or rebase/);
	assert.match(brief, /parent of the request's first commit/);
	assert.ok(records.some(r => r.type === "tool_execution_end" && r.toolName === "start_code_review" && !r.isError));
	assert.equal(await git("rev-parse", target), await git("rev-parse", "topic"));
	assert.equal(await git("branch", "--show-current"), "main", "nothing was checked out");
	assert.equal(await env.remote("require('pi-ide.code_review').active()"), "true");
	await env.runLua('vim.cmd("PiReview end")');
	// Web links take the same path; plain words still mean BASE HEAD navigation.
	await env.prompt("/ide-review https://github.com/acme/app/pull/7/changes/abc123", { text: "ok", sees: "https://github.com/acme/app/pull/7/changes/abc123" });
});

test("reopening the current hunk keeps its hint, and Pi resends a cached hint the editor lost", options, async t => {
	const env = await setup(t, plugin);
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const prose = reviewDemoAnswer({ kind: "commit", commit: range.commits[0] });
	const hint = reviewDemoAnswer({ kind: "hunk", commitExplanation: prose, selectedHunk: range.commits[0].hunks[0] });
	const start = env.command("/ide-review main topic");
	const approve = await env.takeDialog("confirm");
	env.background.push({ text: prose }, { text: hint });
	approve(true); await start; await env.notification("Review open");
	const shown = () => env.remote(`vim.wait(4200,function() for _,w in ipairs(vim.api.nvim_list_wins()) do
		if require('pi-ide.review_note').is_window(w) then
			return table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),'\\n')==${JSON.stringify(hint)}
		end end end)`);
	const state = async () => JSON.parse(await env.remote(`(function() local cr=require('pi-ide.code_review');local a
		for i=1,30 do local n,v=debug.getupvalue(cr.active,i);if n=='active' then a=v end;if not n then break end end
		return vim.json.encode({rev=a.rev,index=a.index,hinted=a.note~=nil}) end)()`));
	await env.runLua('vim.cmd("PiReview jump 1")');
	assert.equal(await shown(), "true");
	const before = await state();
	// Enter on the current hunk and :PiReview jump to it keep the hint.
	await env.runLua(`local tree;for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w));if i and i.role=='tree' then tree=w end end
		vim.api.nvim_set_current_win(tree)
		for i,l in ipairs(vim.api.nvim_buf_get_lines(0,0,-1,false)) do if l:find('●',1,true) then vim.api.nvim_win_set_cursor(tree,{i,0}) end end
		vim.api.nvim_feedkeys(vim.keycode('<CR>'),'mx',false)`);
	await env.runLua('vim.cmd("PiReview jump 1")');
	assert.equal(await shown(), "true");
	assert.deepEqual(await state(), before, "no redraw and no new position");
	// A hint the editor lost (here: dropped by hand) is resent on the next same-hunk update.
	await env.runLua(`local cr=require('pi-ide.code_review');local a
		for i=1,30 do local n,v=debug.getupvalue(cr.active,i);if n=='active' then a=v end;if not n then break end end
		a.note=nil;require('pi-ide.review_note').close();vim.cmd('PiReview mark')`);
	assert.equal(await shown(), "true");
	assert.equal(env.requests.length, 2, "the cached hint is reused, not regenerated");
	await env.runLua('vim.cmd("PiReview end")');
});

test("a hint for the open hunk is accepted across unrelated revision bumps, but never for another hunk", options, async t => {
	const env = await setup(t, plugin);
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "rev", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	let pos = await call("jump", 0, { index: 1 });
	const stale = pos.revision;
	pos = await call("mark", pos.revision);
	assert.equal((await call("note", stale, { index: 1, note: "Late but current." })).shown, true);
	await assert.rejects(call("note", pos.revision, { index: 2, note: "Other hunk." }), /Stale/);
	await assert.rejects(call("note", stale, { note: "No index, old revision." }), /Stale/);
	await call("end", pos.revision);
});

test("the footer shows what is being prepared and for how long, and keeps a failure visible until the next move", options, async t => {
	const env = await setup(t, plugin);
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const prose = reviewDemoAnswer({ kind: "commit", commit: range.commits[0] });
	const start = env.command("/ide-review main topic");
	const approve = await env.takeDialog("confirm");
	let release;
	const slow = new Promise(done => { release = done; });
	// The commit explanation is slow; then its hunk hint fails.
	env.background.push({ text: prose, before: () => slow }, { error: "Bedrock proxy unavailable" });
	approve(true); await start; await env.notification("Review open");
	await env.runLua('vim.cmd("PiReview jump 1")');
	await env.status(/^Hunk 1\/\d+ · .* · preparing commit explanation · \d+s$/);
	await env.status(/preparing commit explanation · [1-9]\d*s$/);
	release();
	const failed = await env.status(/· failed: .* · move or \/ide-review explain to retry$/);
	assert.match(failed.statusText, /Bedrock proxy unavailable|failed/);
	assert.equal(await env.remote("require('pi-ide.review_note').is_open()"), "false");
	await env.runLua('vim.cmd("PiReview end")');
});

test("an overview's progress ticker stops once its commit explanation arrives", options, async t => {
	const env = await setup(t, plugin);
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const prose = reviewDemoAnswer({ kind: "commit", commit: range.commits[0] });
	const start = env.command("/ide-review main topic");
	const approve = await env.takeDialog("confirm");
	let release;
	const slow = new Promise(done => { release = done; });
	env.background.push({ text: prose, before: () => slow });
	approve(true); await start; await env.notification("Review open");
	await env.status(/^Commit 1\/\d+ · .* · preparing commit explanation · [1-9]\d*s$/);
	release();
	await env.status(/^Commit 1\/\d+ · [^·]+$/);
	await new Promise(done => setTimeout(done, 700));
	const settled = env.statuses().length;
	await new Promise(done => setTimeout(done, 2500));
	assert.deepEqual(env.statuses().slice(settled).filter(s => /preparing/.test(s ?? "")), [], "no ticker brings 'preparing' back");
	assert.doesNotMatch(env.statuses().at(-1), /preparing/);
	await env.runLua('vim.cmd("PiReview end")');
});

test("with reviewPrefetch, every commit explanation and commit hunk hint is generated in the background and visits use the cache", options, async t => {
	const env = await setup(t, plugin, { "pi-ide": { reviewPrefetch: true } });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const commitStops = range.commits.reduce((n, c) => n + c.hunks.length, 0);
	const total = range.commits.length + commitStops;
	const start = env.command("/ide-review main topic");
	const approve = await env.takeDialog("confirm");
	assert.match(approve.message ?? JSON.stringify(approve), /in the background/);
	for (let i = 1; i <= total; i++) env.background.push({ text: `Prefetched answer ${i}.` });
	approve(true); await start; await env.notification("Review open");
	const deadline = Date.now() + 15000;
	while (env.requests.length < total && Date.now() < deadline) await new Promise(done => setTimeout(done, 100));
	assert.equal(env.requests.length, total, "one call per commit explanation and commit hunk hint");
	const kinds = env.requests.map(r => JSON.parse(r.messages.findLast(m => m.role === "user").content).kind);
	assert.equal(kinds[0], "commit", "the focused commit's explanation starts first");
	assert.equal(kinds.filter(k => k === "commit").length, range.commits.length);
	assert.equal(kinds.filter(k => k === "hunk").length, commitStops);
	assert.ok(!kinds.includes("branch"), "All changes is not prefetched");
	// Prefetched items never place cards or move the position status.
	assert.ok(env.statuses().every(s => s === undefined || /^Commit 1\//.test(s)), JSON.stringify(env.statuses()));
	// A visit is served from the cache, without another model call.
	await env.runLua('vim.cmd("PiReview jump 4")');
	assert.equal(await env.remote(`vim.wait(3000,function() return require('pi-ide.review_note').is_open() end)`), "true");
	assert.equal(env.requests.length, total);
	await env.runLua('vim.cmd("PiReview end")');
});

test("the editor header shows progress after a short wait, clears it on arrival, and keeps a failure until the next move", options, async t => {
	const env = await setup(t, plugin);
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const prose = reviewDemoAnswer({ kind: "commit", commit: range.commits[0] });
	const start = env.command("/ide-review main topic");
	const approve = await env.takeDialog("confirm");
	let release;
	const slow = new Promise(done => { release = done; });
	env.background.push({ text: prose, before: () => slow }, { text: "A quick hint." }, { error: "Bedrock proxy unavailable" });
	approve(true); await start; await env.notification("Review open");
	await env.runLua("vim.o.lines=50;vim.o.columns=180");
	const header = () => env.remote(`(function() local cr=require('pi-ide.code_review');local w=cr.source_window(vim.api.nvim_get_current_win());return vim.wo[w].winbar end)()`);
	const waitHeader = async (pattern, ms = 6000) => {
		const end = Date.now() + ms;
		for (;;) { const h = await header(); if (pattern.test(h)) return h; if (Date.now() > end) assert.fail(`header ${h} !~ ${pattern}`); await new Promise(d => setTimeout(d, 100)); }
	};
	await env.runLua('vim.cmd("PiReview jump 1")');
	assert.doesNotMatch(await header(), /preparing/, "nothing before 1.5 s");
	await waitHeader(/preparing commit explanation · [2-9]s/);
	const cursor = await env.remote("vim.json.encode(vim.api.nvim_win_get_cursor(require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win())))");
	release();
	await waitHeader(/^(?!.*preparing).*$/);
	assert.equal(await env.remote("require('pi-ide.review_note').is_open()"), "true");
	assert.equal(await env.remote("vim.json.encode(vim.api.nvim_win_get_cursor(require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win())))"), cursor, "no cursor or row change");
	// The next hunk's hint fails: the failure stays in the header until a move.
	await env.runLua('vim.cmd("PiReview next")');
	await waitHeader(/hint failed · move or \/ide-review explain/);
	await env.runLua('vim.cmd("PiReview back")');
	assert.doesNotMatch(await header(), /failed/, "a move clears it");
	await env.runLua('vim.cmd("PiReview end")');
});

test("the editor rejects progress for a position that is not open", options, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "progress", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	const pos = await call("jump", 0, { index: 2 });
	await assert.rejects(call("progress", pos.revision, { index: 1, commit: 1, overview: false, progress: "preparing hint · 2s" }), /Stale/);
	await assert.rejects(call("progress", pos.revision, { commit: 1, overview: true, progress: "preparing commit explanation · 2s" }), /Stale/);
	assert.equal((await call("progress", pos.revision, { index: 2, commit: 1, overview: false, progress: "preparing hint · 2s" })).shown, true);
	assert.match(await env.remote("vim.wo[require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win())].winbar"), /preparing hint · 2s/);
	await call("end", pos.revision);
});

test("marking a hunk while its hint is pending keeps the progress count running", options, async t => {
	const env = await setup(t, plugin);
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const prose = reviewDemoAnswer({ kind: "commit", commit: range.commits[0] });
	const start = env.command("/ide-review main topic");
	const approve = await env.takeDialog("confirm");
	let release;
	const slow = new Promise(done => { release = done; });
	env.background.push({ text: prose, before: () => slow }, { text: "Hint." });
	approve(true); await start; await env.notification("Review open");
	await env.runLua('vim.cmd("PiReview jump 1")');
	await env.status(/· preparing commit explanation · [1-9]s$/);
	await env.runLua('vim.cmd("PiReview mark")');
	const marked = env.statuses().length;
	await new Promise(done => setTimeout(done, 2300));
	const later = env.statuses().slice(marked).filter(s => /preparing commit explanation · \d+s$/.test(s ?? ""));
	assert.ok(later.length >= 2, `still counting after the mark: ${JSON.stringify(env.statuses().slice(marked))}`);
	release();
	await env.status(/^Hunk 1\/\d+ · [^·]+$/);
	await env.runLua('vim.cmd("PiReview end")');
});

test("prefetch keeps working across layout changes and an explicit hint regeneration", options, async t => {
	const env = await setup(t, plugin, { "pi-ide": { reviewPrefetch: true } });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const total = range.commits.length + range.commits.reduce((n, c) => n + c.hunks.length, 0);
	const start = env.command("/ide-review main topic");
	const approve = await env.takeDialog("confirm");
	for (let i = 1; i <= total + 1; i++) env.background.push({ text: `Answer ${i}.` });
	approve(true); await start; await env.notification("Review open");
	// Change layouts and move while background work runs.
	await env.runLua('vim.cmd("PiReview jump 4"); vim.cmd("PiReview layout stacked"); vim.cmd("PiReview layout split"); vim.cmd("PiReview next")');
	const deadline = Date.now() + 15000;
	while (env.requests.length < total && Date.now() < deadline) await new Promise(done => setTimeout(done, 100));
	assert.equal(env.requests.length, total);
	const noteText = () => env.remote(`(function() for _,w in ipairs(vim.api.nvim_list_wins()) do if require('pi-ide.review_note').is_window(w) then
		return table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),' ') end end;return '' end)()`);
	assert.equal(await env.remote("vim.wait(3000,function() return require('pi-ide.review_note').is_open() end)"), "true");
	const before = await noteText();
	assert.match(before, /Answer \d+\./);
	// /ide-review explain on a hunk regenerates only that hint: exactly one more call.
	await env.command("/ide-review explain");
	const end = Date.now() + 8000;
	while (env.requests.length < total + 1 && Date.now() < end) await new Promise(done => setTimeout(done, 100));
	assert.equal(env.requests.length, total + 1);
	assert.equal(JSON.parse(env.requests.at(-1).messages.findLast(m => m.role === "user").content).kind, "hunk");
	assert.equal(await env.remote(`vim.wait(3000,function() return (${JSON.stringify("Answer " + (total + 1) + ".")}):len()>0 and (function() for _,w in ipairs(vim.api.nvim_list_wins()) do if require('pi-ide.review_note').is_window(w) then return table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),' '):find('Answer ${total + 1}.',1,true)~=nil end end end)() end)`), "true");
	await env.runLua('vim.cmd("PiReview end")');
});

test("moves within the checked-out commit run no worktree scan; switches check tracked files only, and Git still protects untracked ones", options, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	const { git } = await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "scan", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await env.runLua(`calls={};local sys=vim.system;vim.system=function(args,...) if args[1]=='git' then calls[#calls+1]=table.concat(args,' ') end;return sys(args,...) end`);
	let pos = await call("jump", 0, { index: 1 });
	await env.runLua("calls={}");
	pos = await call("jump", pos.revision, { index: 2 });
	const same = JSON.parse(await env.remote("vim.json.encode(calls)"));
	assert.ok(!same.some(c => / status /.test(c)), `no status within a commit: ${same.join("; ")}`);
	await env.runLua("calls={}");
	pos = await call("next", pos.revision);
	const across = JSON.parse(await env.remote("vim.json.encode(calls)"));
	assert.ok(across.some(c => / status .*--untracked-files=no/.test(c)), across.join("; "));
	assert.ok(!across.some(c => /--untracked-files=normal/.test(c)));
	// An untracked file that the target commit would overwrite is refused by Git; nothing is lost.
	pos = await call("jump", pos.revision, { index: 6 });
	assert.match(await env.remote(`vim.api.nvim_buf_get_lines(require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win()) and vim.api.nvim_win_get_buf(require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win())) or 0,0,1,false)[1]`), /Deleted/);
	const deleted = range.commits[2].hunks.find(h => h.status === "D").path;
	await writeFile(join(env.workspace, deleted), "my untracked notes\n");
	await assert.rejects(call("back", pos.revision), /untracked|overwritten|would be/i);
	assert.equal(await readFile(join(env.workspace, deleted), "utf8"), "my untracked notes\n");
	assert.equal(await git("rev-parse", "HEAD"), range.commits[2].oid, "no switch happened");
	await rm(join(env.workspace, deleted));
	await call("end", (await call("status")).revision);
});

test("/ide-review prune deletes fetched review refs after confirmation, keeping the active review's", options, async t => {
	const env = await setup(t, plugin);
	const { git } = await reviewHistory(env.workspace);
	await git("switch", "-q", "main");
	for (const n of [1, 2, 3]) await git("update-ref", `refs/pi-ide/review/github/acme/app/${n}`, "topic");
	const refs = async () => (await git("for-each-ref", "--format=%(refname)", "refs/pi-ide/review/")).split("\n").filter(Boolean);
	// Decline keeps everything.
	let run = env.command("/ide-review prune");
	let dialog = await env.takeDialog("confirm");
	dialog(false); await run;
	await env.notification("Kept the fetched review refs");
	assert.equal((await refs()).length, 3);
	// With a review open on one of them, that one is kept.
	const base = await git("rev-parse", "main");
	const start = env.command(`/ide-review ${base} refs/pi-ide/review/github/acme/app/2`);
	(await env.takeDialog("confirm"))(true); await start; await env.notification("Review open");
	run = env.command("/ide-review prune");
	dialog = await env.takeDialog("confirm");
	dialog(true); await run;
	await env.notification("Deleted 2 fetched review refs");
	assert.deepEqual(await refs(), ["refs/pi-ide/review/github/acme/app/2"]);
	// Ending mentions the kept ref and prune.
	await env.runLua('vim.cmd("PiReview end")');
	await env.notification("/ide-review prune deletes fetched review refs");
	run = env.command("/ide-review prune");
	(await env.takeDialog("confirm"))(true); await run;
	assert.deepEqual(await refs(), []);
	await env.command("/ide-review prune");
	await env.notification("No fetched review refs to delete");
});
