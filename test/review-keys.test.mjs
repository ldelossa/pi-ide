import assert from "node:assert/strict";
import { test } from "node:test";
import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const options = { skip: !plugin, timeout: 30000 };

async function session(t, keys) {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	await env.runLua(`vim.o.lines=60;vim.o.columns=200;require('pi-ide').config=vim.tbl_extend('force',require('pi-ide').config or {},{review={keys=${keys}}})`);
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "keys", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await env.runLua(`review=require('pi-ide.code_review');tree=vim.api.nvim_get_current_buf()
		function feed(k) vim.api.nvim_feedkeys(vim.keycode(k),'mx',false) end
		function popup() for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w))
			if i and i.role=='details' then return w end end end`);
	return { ...env, call };
}

const popupLines = env => env.remote("(function() local w=popup();return w and table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),'\\n') or '' end)()");

test("configured keys replace defaults, false disables a key, and ? lists exactly the active keys", options, async t => {
	const e = await session(t, "{ next = 'J', back = { 'K', '[h' }, mark = false, help = 'g?' }");
	await e.runLua("vim.api.nvim_set_current_win(vim.fn.bufwinid(tree));vim.api.nvim_win_set_cursor(0,{1,0})");
	assert.equal(await e.remote("vim.fn.maparg(']h','n',false,true).buffer or 0"), "0", "the default next key is gone");
	assert.equal(await e.remote("vim.fn.maparg('m','n',false,true).buffer or 0"), "0", "mark is disabled");
	await e.runLua("feed('J')");
	let pos = await e.call("status");
	assert.equal(pos.overview, false); assert.equal(pos.index, 1);
	await e.runLua("feed('J')");
	assert.equal((await e.call("status")).index, 2);
	await e.runLua("vim.api.nvim_set_current_win(vim.fn.bufwinid(tree));feed('[h')");
	assert.equal((await e.call("status")).index, 1, "a list of keys binds each");
	await e.runLua("vim.api.nvim_set_current_win(vim.fn.bufwinid(tree));feed('g?')");
	const help = await popupLines(e);
	assert.match(help, /^J\s+Next hunk$/m);
	assert.match(help, /^K \[h\s+Previous hunk$/m);
	assert.match(help, /^d\s+Commit details/m);
	assert.match(help, /^g\?\s+Show these keys$/m);
	assert.doesNotMatch(help, /Toggle reviewed/, "disabled keys are not listed");
	assert.doesNotMatch(help, /Next drawer pane/, "drawer keys are not listed in the tree");
	// Pressing the help key again focuses the popup; q closes it.
	await e.runLua("feed('g?')");
	assert.equal(await e.remote("vim.api.nvim_get_current_win()==popup()"), "true");
	await e.runLua("feed('q')");
	assert.equal(await e.remote("popup()==nil"), "true");
});

test("? works in drawers, and :PiReview help in the source lists the source keys", options, async t => {
	const e = await session(t, "{ source = { help = '<LocalLeader>h' } }");
	let pos = await e.call("jump", 0, { index: 1 });
	await e.runLua("vim.cmd('PiReview layout stacked')");
	await e.runLua(`for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w))
		if i and i.role=='files' then vim.api.nvim_set_current_win(w) end end;feed('?')`);
	let help = await popupLines(e);
	assert.match(help, /^h\s+Previous drawer pane$/m);
	assert.match(help, /^l\s+Next drawer pane$/m);
	assert.match(help, /^d\s+Commit details/m, "d works on file rows too");
	await e.runLua("feed('q');vim.api.nvim_set_current_win(review.source_window(vim.api.nvim_get_current_win()));vim.cmd('PiReview help')");
	help = await popupLines(e);
	assert.match(help, /^<LocalLeader>h\s+Show review keys$/m);
	assert.match(help, /^<LocalLeader>rn\s+Show or hide navigation$/m);
	await e.runLua("vim.cmd('PiReview end')");
});

test("d on a file or hunk row shows the details of the commit it belongs to, in the tree and in drawers", options, async t => {
	const e = await session(t, "{}");
	await e.call("jump", 0, { index: 4 });
	const details = async (find) => JSON.parse(await e.remote(`(function() ${find}
		vim.api.nvim_feedkeys('d','mx',false)
		local w=popup();if not w then return 'null' end
		return vim.json.encode({title=vim.wo[w].winbar,body=table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),'\\n')}) end)()`));
	const row = text => `local t=vim.fn.bufwinid(tree);vim.api.nvim_set_current_win(t)
		for i,l in ipairs(vim.api.nvim_buf_get_lines(tree,0,-1,false)) do if l:find('${text}',1,true) then vim.api.nvim_win_set_cursor(t,{i,0});break end end`;
	for (const text of ["M search.js", "L16"]) {
		const d = await details(row(text));
		assert.ok(d, `details for ${text}`);
		assert.match(d.title, /Cancel superseded requests.*2\/3/);
		await e.runLua("feed('q')");
	}
	await e.runLua("vim.cmd('PiReview layout stacked')");
	for (const role of ["files", "hunks"]) {
		const d = await details(`for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w))
			if i and i.role=='${role}' then vim.api.nvim_set_current_win(w) end end`);
		assert.ok(d, `details from the ${role} drawer`);
		assert.match(d.title, /Cancel superseded requests.*2\/3/);
		await e.runLua("feed('q')");
	}
	await e.runLua("vim.cmd('PiReview end')");
});

test("Enter on a commit row opens that commit's overview, from a hunk too, in the tree and the Commits drawer", options, async t => {
	const e = await session(t, "{}");
	await e.call("jump", 0, { index: 4 });
	const enter = async find => { await e.runLua(`${find};feed('<CR>')`); return e.call("status"); };
	const row = text => `local t=vim.fn.bufwinid(tree);vim.api.nvim_set_current_win(t)
		for i,l in ipairs(vim.api.nvim_buf_get_lines(tree,0,-1,false)) do if l:find('${text}',1,true) then vim.api.nvim_win_set_cursor(t,{i,0});break end end`;
	// The open commit (2) and another one (1).
	let pos = await enter(row("Cancel superseded requests"));
	assert.deepEqual([pos.overview, pos.commit], [true, 2]);
	await e.call("jump", pos.revision, { index: 4 });
	pos = await enter(row("Ignore stale search replies"));
	assert.deepEqual([pos.overview, pos.commit], [true, 1]);
	// Enter on a hunk row still opens the hunk.
	pos = await enter(row("L4 "));
	assert.equal(pos.overview, false);
	await e.runLua("vim.cmd('PiReview layout stacked')");
	pos = await enter(`for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w))
		if i and i.role=='commits' then vim.api.nvim_set_current_win(w)
			for n,l in ipairs(vim.api.nvim_buf_get_lines(0,0,-1,false)) do if l:find('Test out-of-order',1,true) then vim.api.nvim_win_set_cursor(w,{n,0}) end end end end`);
	assert.deepEqual([pos.overview, pos.commit], [true, 3]);
	await e.runLua("vim.cmd('PiReview end')");
});

test("the hint is toggled and scrolled from the source with Alt keys, never takes focus, and its footer lists the keys for the focused window", options, async t => {
	const e = await session(t, "{}");
	let pos = await e.call("jump", 0, { index: 4 });
	await e.call("note", pos.revision, { index: 4, note: Array.from({ length: 14 }, (_, i) => `Hint line ${i + 1}.`).join("\n\n") });
	await e.runLua(`notes=require('pi-ide.review_note');review=require('pi-ide.code_review')
		src=review.source_window(vim.fn.bufwinid(tree))
		function hint() for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if notes.is_window(w) then return w end end end
		function footer() local w=hint();if not w then return '' end;local f=vim.api.nvim_win_get_config(w).footer or {}
			local t={};for _,c in ipairs(f) do t[#t+1]=c[1] end;return vim.trim(table.concat(t)) end`);
	// From the source.
	await e.runLua("vim.api.nvim_set_current_win(src)");
	assert.match(await e.remote("footer()"), /^M-e Hide +M-d\/u Scroll +M-o More in Pi$/);
	const top = () => e.remote("vim.fn.line('w0', hint())");
	await e.runLua("feed('<M-d>')");
	assert.notEqual(await top(), "1", "Alt-D scrolls the hint");
	await e.runLua("feed('<M-u>')");
	assert.equal(await top(), "1");
	await e.runLua("feed('<M-e>')");
	assert.equal(await e.remote("hint()==nil"), "true", "Alt-E hides it");
	await e.runLua("feed('<M-e>')");
	assert.equal(await e.remote("hint()~=nil"), "true", "and shows it again");
	assert.equal(await e.remote("vim.api.nvim_get_current_win()==src"), "true", "showing never takes focus");
	// From the tree: pane keys.
	await e.runLua("vim.api.nvim_set_current_win(vim.fn.bufwinid(tree))");
	assert.match(await e.remote("footer()"), /^E Hide +C-d\/u Scroll +C-o More in Pi$/);
	// Inside the hint.
	await e.runLua("vim.api.nvim_set_current_win(hint())");
	assert.match(await e.remote("footer()"), /^q Hide +C-d\/u Scroll +Esc Back$/);
	await e.runLua("feed('<Esc>')");
	assert.equal(await e.remote("vim.api.nvim_get_current_win()==src"), "true");
	await e.runLua("vim.cmd('PiReview end')");
});

test("Ctrl-O in review panes and Alt-O in the source ask Pi to expand the latest explanation", options, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const ide = await connectIde(t, env.lockDir);
	const events = [];
	ide.onNotification = (method, params) => { if (method === "code_review_explanation") events.push(params); };
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "expand", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await call("jump", 0, { index: 1 });
	await env.runLua(`local tree;for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w));if i and i.role=='tree' then tree=w end end
		vim.api.nvim_set_current_win(tree);vim.api.nvim_feedkeys(vim.keycode('<C-o>'),'mx',false)
		vim.api.nvim_set_current_win(require('pi-ide.code_review').source_window(tree));vim.api.nvim_feedkeys(vim.keycode('<M-o>'),'mx',false)
		vim.cmd('PiReview explanation')`);
	await env.remote("vim.wait(200)");
	assert.deepEqual(events, [{ id: "expand" }, { id: "expand" }, { id: "expand" }]);
	await call("end", (await call("status")).revision);
});
