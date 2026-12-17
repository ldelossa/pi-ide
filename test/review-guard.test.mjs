import assert from "node:assert/strict";
import { test } from "node:test";
import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const options = { skip: !plugin, timeout: 30000 };

async function session(t, layout = "inline") {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	await env.runLua("vim.o.lines=60;vim.o.columns=200");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "guard", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await call("jump", 0, { index: 4 });
	await env.runLua(`review=require('pi-ide.code_review');owned=require('pi-ide.owned_buffers')
		vim.cmd('PiReview layout ${layout}')
		reviewtab=vim.api.nvim_get_current_tabpage()
		function role(w) local i=owned.info(vim.api.nvim_win_get_buf(w));return i and i.role or vim.fn.fnamemodify(vim.api.nvim_buf_get_name(vim.api.nvim_win_get_buf(w)),':t') end
		function win_of(r,tab) tab=tab or reviewtab;if not vim.api.nvim_tabpage_is_valid(tab) then return nil end;for _,w in ipairs(vim.api.nvim_tabpage_list_wins(tab)) do if role(w)==r then return w end end end
		function state() local tabs={}
			for _,tab in ipairs(vim.api.nvim_list_tabpages()) do local ws={};for _,w in ipairs(vim.api.nvim_tabpage_list_wins(tab)) do ws[#ws+1]=role(w) end;tabs[#tabs+1]=ws end
			return vim.json.encode({tabs=tabs,current=vim.api.nvim_get_current_tabpage()==reviewtab and 'review' or role(vim.api.nvim_get_current_win()),
				cursor=vim.api.nvim_win_get_cursor(vim.api.nvim_get_current_win()),source_cursor=win_of('search.js') and vim.api.nvim_win_get_cursor(win_of('search.js')),active=review.active()}) end`);
	const state = async () => { await env.remote("vim.wait(50)"); return JSON.parse(await env.remote("state()")); };
	return { ...env, call, state };
}

test("foreign buffers entering the review source open in one reused exploration tab instead", options, async t => {
	const e = await session(t);
	// The same file also visible in another tab (no BufWinLeave) must not confuse the restore.
	await e.runLua("vim.cmd('1tabnext');vim.cmd('edit search.js');vim.api.nvim_set_current_tabpage(reviewtab)");
	await e.runLua("src=win_of('search.js');vim.api.nvim_set_current_win(src);vim.api.nvim_win_set_cursor(src,{16,2});before=vim.fn.winsaveview()");
	await e.runLua("vim.cmd('edit +2 transport.js')");
	let s = await e.state();
	assert.equal(s.active, true);
	assert.deepEqual(s.tabs[1], ["tree", "search.js"], "the review tab is untouched");
	assert.deepEqual(s.tabs[2], ["transport.js"], "the file opens in the exploration tab");
	assert.equal(s.current, "transport.js"); assert.equal(s.cursor[0], 2, "at the jump target");
	assert.deepEqual(s.source_cursor, [16, 2], "the review source keeps its position");
	assert.equal(await e.remote("(function() local v=vim.api.nvim_win_call(src,vim.fn.winsaveview);return v.topline==before.topline end)()"), "true");
	// LSP-style jumps (nvim_win_set_buf) and :b reuse the same exploration tab.
	await e.runLua("vim.api.nvim_set_current_tabpage(reviewtab);vim.api.nvim_set_current_win(src);local b=vim.fn.bufadd('manual test.txt');vim.fn.bufload(b);vim.api.nvim_win_set_buf(src,b)");
	s = await e.state();
	assert.equal(s.tabs.length, 3, "no second exploration tab");
	assert.deepEqual(s.tabs[2], ["manual test.txt"]);
	assert.deepEqual(s.tabs[1], ["tree", "search.js"]);
	// The review's own navigation is not redirected.
	await e.runLua("vim.api.nvim_set_current_tabpage(reviewtab);vim.cmd('PiReview next')");
	s = await e.state();
	assert.equal(s.tabs.length, 3); assert.equal(s.current, "review");
	await e.runLua("vim.cmd('PiReview overview');vim.cmd('PiReview next')");
	assert.equal((await e.state()).tabs.length, 3);
	// In the overview, the overview is what comes back.
	await e.runLua("vim.cmd('PiReview overview');vim.api.nvim_set_current_win(review.source_window(win_of('tree')));vim.cmd('edit transport.js')");
	s = await e.state();
	assert.deepEqual(s.tabs[1], ["tree", "overview"]);
	assert.deepEqual(s.tabs[2], ["transport.js"]);
	await e.runLua("vim.api.nvim_set_current_tabpage(reviewtab)");
	// Ending the review closes the unmodified exploration tab.
	await e.runLua("vim.cmd('PiReview end')");
	s = await e.state();
	assert.equal(s.active, false); assert.equal(s.tabs.length, 1);
});

test("the stacked parent pane is guarded too, and unsaved exploration edits block ending like any other", options, async t => {
	const e = await session(t, "stacked");
	await e.runLua("vim.api.nvim_set_current_win(win_of('parent'));vim.cmd('edit transport.js')");
	let s = await e.state();
	assert.ok(s.tabs[1].includes("parent") && s.tabs[1].includes("commits"), JSON.stringify(s.tabs[1]));
	assert.deepEqual(s.tabs[2], ["transport.js"]);
	await e.runLua("vim.cmd('normal! Ox')");
	await e.runLua("msgs={};local n=vim.notify;vim.notify=function(m) msgs[#msgs+1]=tostring(m) end;vim.api.nvim_set_current_tabpage(reviewtab);vim.cmd('PiReview end')");
	s = await e.state();
	assert.equal(s.active, true, "the checkout cannot be restored over unsaved edits");
	assert.match(await e.remote("table.concat(msgs,'\\n')"), /Unsaved buffer: .*transport\.js/);
	assert.equal(s.tabs.length, 3, "review and exploration tabs stay");
	await e.runLua("vim.api.nvim_buf_call(vim.fn.bufnr('transport.js'),function() vim.cmd('edit!') end);vim.cmd('PiReview end')");
	s = await e.state();
	assert.equal(s.active, false);
	assert.equal(s.tabs.length, 1);
});

test("plugin-only panes refuse other buffers with winfixbuf: tree, drawers, hint, details and walkthrough peek", options, async t => {
	const e = await session(t, "stacked");
	await e.call("note", (await e.call("status")).revision, { note: "A hint." });
	const attempt = async (find, command) => JSON.parse(await e.remote(`(function()
		local w=${find};assert(w,'pane not found');vim.api.nvim_set_current_win(w);local before=vim.api.nvim_win_get_buf(w)
		local ok,err=pcall(vim.cmd,'${command}')
		return vim.json.encode({fixed=vim.wo[w].winfixbuf,ok=ok,err=tostring(err):match('E%d+'),same=vim.api.nvim_win_get_buf(w)==before}) end)()`));
	const hint = "(function() for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if require('pi-ide.review_note').is_window(w) then return w end end end)()";
	for (const [label, find] of [["commits", "win_of('commits')"], ["files", "win_of('files')"], ["hunks", "win_of('hunks')"], ["hint", hint]]) {
		for (const command of ["edit transport.js", "bnext"]) {
			const r = await attempt(find, command);
			assert.equal(r.fixed, true, `${label} has winfixbuf`);
			assert.equal(r.same, true, `${label} keeps its buffer after ${command}`);
			assert.equal(r.ok, false); assert.equal(r.err, "E1513");
		}
	}
	await e.runLua("vim.api.nvim_set_current_tabpage(reviewtab);vim.cmd('PiReview layout inline')");
	assert.equal((await attempt("win_of('tree')", "edit transport.js")).err, "E1513");
	// Details popup.
	await e.runLua("local t=win_of('tree');vim.api.nvim_set_current_win(t);for i,l in ipairs(vim.api.nvim_buf_get_lines(0,0,-1,false)) do if l:find('Cancel superseded',1,true) then vim.api.nvim_win_set_cursor(t,{i,0}) end end;vim.cmd('normal d');vim.cmd('normal d')");
	const details = await attempt("vim.api.nvim_get_current_win()", "edit transport.js");
	assert.deepEqual([details.fixed, details.same, details.err], [true, true, "E1513"]);
	await e.runLua("vim.cmd('normal q');vim.cmd('PiReview end')");
	// Walkthrough peek note and list.
	await e.runLua(`nav=require('pi-ide.navigation');nav.start({id='tour',title='Tour',show_notes=true,stops={{path=vim.fn.getcwd()..'/search.js',line=4,note='A note.'},{path=vim.fn.getcwd()..'/search.js',line=12,note='B note.'}}},{id=1})`);
	const peekWins = JSON.parse(await e.remote(`(function() local out={};for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if vim.api.nvim_win_get_config(w).relative~='' then out[#out+1]=w end end;return vim.json.encode(out) end)()`));
	assert.ok(peekWins.length >= 2);
	for (const w of peekWins) {
		const r = await attempt(String(w), "edit transport.js");
		assert.deepEqual([r.fixed, r.same, r.err], [true, true, "E1513"]);
	}
	await e.runLua("nav.move('next')");
	assert.equal(await e.remote("require('pi-ide.navigation').active()"), "true", "moving stops still works with fixed panes");
	await e.runLua("nav.move('end')");
});
