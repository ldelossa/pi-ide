import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { setup, plugin, luaVal } from "./helpers/environment.mjs";

const options = { skip: !plugin, timeout: 20000 };

async function peekFixture(t) {
	const { workspace, remote, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const path = join(workspace, "source.c");
	const other = join(workspace, "other.c");
	const lines = Array.from({ length: 150 }, (_, i) => `source row ${i + 1}`);
	await writeFile(path, lines.join("\n"));
	await writeFile(other, "replacement\nnext\n");
	await runLua(`vim.o.lines = 40; vim.o.columns = 120; vim.cmd.edit(${luaVal(path)})
		parent = vim.api.nvim_get_current_win(); vim.wo.scrolloff = 2
		nav = require('pi-ide.navigation'); peek = require('pi-ide.peek')`);
	const start = (stops, title = "RX", show = true) => runLua(`nav.start(${luaVal({
		id: title, title, show_notes: show, stops: stops.map((s) => ({ path, note: "short", ...s })),
	})}, { id = 1 })`);
	const feed = (key) => runLua(`vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes(${luaVal(key)}, true, false, true), 'xt', false)`);
	const snapshot = async () => JSON.parse(await remote(`(function()
		local api = vim.api
		vim.cmd('redraw!')
		local data = { open = peek.is_open(), focus = api.nvim_get_current_win(), count = #api.nvim_list_wins() }
		if not data.open then return vim.json.encode(data) end
		for _, w in ipairs(api.nvim_list_wins()) do
			local c = api.nvim_win_get_config(w)
			if c.relative ~= '' then
				data[c.col == 0 and 'note' or 'list'] = {
					id = w, bar = vim.wo[w].winbar, height = c.height + 1, row = api.nvim_win_get_position(w)[1] + 1,
					width = c.width, relative = c.relative, top = vim.fn.getwininfo(w)[1].topline,
					hl = vim.wo[w].winhl, cursor = api.nvim_win_get_cursor(w)[1],
				}
			end
		end
		local buf = api.nvim_win_get_buf(parent)
		local line = api.nvim_win_get_cursor(parent)[1]
		data.row = vim.fn.screenpos(parent, line, 1).row
		data.line = line
		data.scrolloff = vim.wo[parent].scrolloff
		local function screen(row)
			local out = {}
			for col = 1, vim.o.columns do out[#out+1] = vim.fn.screenstring(row, col) end
			return table.concat(out)
		end
		data.source = screen(data.row)
		data.header = screen(data.row + 1)
		data.first = screen(data.row + 2)
		data.second = screen(data.row + 3)
		data.footer = screen(data.row + data.note.height)
		data.after = screen(data.row + data.note.height + 1)
		for _, name in ipairs({'pi-ide-peek','pi-ide-peek-hl'}) do
			local marks = api.nvim_buf_get_extmarks(buf, api.nvim_get_namespaces()[name], 0, -1, {details=true})
			data[name] = { count = #marks, line = marks[1][2]+1, height = #(marks[1][4].virt_lines or {}), hl = marks[1][4].line_hl_group }
		end
		return vim.json.encode(data)
	end)()`));
	const settled = async (check) => {
		let state;
		for (let i = 0; i < 30; i++) {
			state = await snapshot();
			if (check(state)) return state;
			await wait(20);
		}
		assert.fail(JSON.stringify(state));
	};
	return { start, feed, snapshot, settled, runLua, remote, other };
}

function inline(s, line) {
	assert.equal(s.line, line);
	assert.equal(s.note.row, s.row + 1);
	assert.equal(s.list.row, s.note.row);
	assert.equal(s.note.height, s.list.height);
	assert.equal(s.scrolloff, 2);
	assert.equal(s.source.trim(), `source row ${line}`);
	assert.equal(s.after.trim(), `source row ${line + 1}`);
	assert.deepEqual(s["pi-ide-peek"], { line, count: 1, height: s.note.height });
	assert.equal(s["pi-ide-peek-hl"].line, line);
	assert.equal(s["pi-ide-peek-hl"].hl, "CursorLine");
}

test("peek grid stays below nearby stops and tracks real resize while the list has focus", options, async (t) => {
	const { start, feed, snapshot, settled, runLua, remote } = await peekFixture(t);
	await start([{ line: 37 }, { line: 39 }, { line: 40 }]);
	const first = await snapshot();
	inline(first, 37);
	assert.equal(first.note.height, 21);
	assert.match(first.footer, /j\/k Move.*Note.*Scroll.*q Hide.*Q End/);
	assert.match(first.header, /Stop 1\/3 .*source.c:37 +RX \(3\)/);
	assert.match(first.second, /2\. source.c:39/);
	assert.match(first.note.hl, /Normal:NormalFloat/);
	await feed("j");
	const next = await settled((s) => s.line === 39);
	inline(next, 39);
	assert.equal(next.focus, next.list.id);
	assert.match(next.header, /Stop 2\/3 .*source.c:39/);
	await runLua("vim.o.columns = 86; vim.o.lines = 30");
	const small = await settled((s) => s.note?.relative === "editor" && s.note.height < 21);
	inline(small, 39);
	assert.equal(small.note.width + small.list.width, 86);
	assert.equal(await remote(`vim.wo[${small.list.id}].cursorline and vim.wo[${small.list.id}].cursorlineopt=='line'`), "true");
	await runLua("vim.o.columns = 120; vim.o.lines = 40");
	inline(await settled((s) => s.note?.relative === "win" && s.note.height === 21), 39);
	await feed("k");
	inline(await settled((s) => s.line === 37), 37);
});

test("peek scrolls long notes independently and switches panes without moving the tour", options, async (t) => {
	const { start, feed, snapshot, settled } = await peekFixture(t);
	const note = Array.from({ length: 45 }, (_, i) => `λ note ${i}`).join("\n");
	await start([{ line: 2, note }, { line: 5 }]);
	const before = await snapshot();
	await feed("<C-d>");
	const scrolled = await snapshot();
	assert.ok(scrolled.note.top > 1);
	assert.equal(scrolled.focus, before.list.id);
	assert.equal(scrolled.line, 2);
	await feed("<C-u>");
	assert.equal((await snapshot()).note.top, 1);
	await feed("<leader>l");
	assert.equal((await snapshot()).focus, before.note.id);
	await feed("<Tab>");
	const moved = await settled((s) => s.line === 5);
	assert.equal(moved.note.height, before.note.height);
	assert.equal(moved.focus, before.note.id);
	assert.match(moved.first, /short/);
	await feed("<Esc>");
	assert.equal((await snapshot()).focus, before.list.id);
	await feed("q");
	assert.equal((await snapshot()).count, 1);
});

test("detached peek stays with its source split and scrolls a wrapped one-line note", options, async (t) => {
	const { start, runLua, remote, snapshot, feed, settled } = await peekFixture(t);
	await runLua("vim.o.lines = 24; vim.o.columns = 84; vim.cmd('vsplit'); other = vim.api.nvim_get_current_win(); vim.api.nvim_set_current_win(parent)");
	await start([{ line: 2, note: "a long note ".repeat(80) }, { line: 8 }]);
	const initial = await snapshot();
	assert.equal(initial.note.relative, "editor");
	await feed("<C-d>");
	assert.ok(Number(await remote(`vim.api.nvim_win_call(${initial.note.id}, vim.fn.winsaveview).skipcol`)) > 0);
	await feed("j");
	const next = await settled((s) => s.line === 8);
	assert.equal(next.list.id, initial.list.id);
	assert.equal(next.focus, initial.list.id);
	assert.equal(await remote("vim.api.nvim_win_get_cursor(other)[1]"), "1");
});

test("source exploration leaves the peek anchored until its line scrolls offscreen", options, async t => {
	const { start, feed, runLua, remote, settled } = await peekFixture(t);
	await start([{ line: 15 }, { line: 60 }]);
	await feed("<C-w>k");
	assert.equal(await remote("tostring(vim.api.nvim_get_current_win() == parent)"), "true");
	await feed("2k");
	await feed("<C-e>");
	const anchored = await settled(s => s.open && s.line === 13 && s.note.row === s.row + 3);
	assert.equal(anchored["pi-ide-peek"].line, 15);
	await feed("<C-w>p");
	await settled(s => s.open && s.focus === s.list.id);
	await feed("<C-w>k");
	await feed("G");
	await settled(s => !s.open);
	assert.equal(await remote("vim.fn.line('.')"), "150");
	await runLua("vim.cmd('PiWalk peek')");
	inline(await settled(s => s.open && s.line === 15), 15);
});

test("config drives both footer and maps, highlights are buffer-local and cleared on jumps", options, async t => {
	const { start, feed, runLua, remote, settled } = await peekFixture(t);
	await runLua('vim.g.mapleader = " "; require("pi-ide").config.peek = {keys={switch="<leader>h",dismiss="z",finish="X",down="J"}}');
	await start([{ line: 4, note: "λ napi_build_skb() skb->data struct sk_buff ETH_P_IP \`example\`" }, { line: 5 }]);
	const view = await settled(s => s.open);
	assert.match(view.footer, /J\/k Move.*Space h Note.*z Hide.*X End/);
	const marks = async () => JSON.parse(await remote(`(function()
		local api = vim.api
		local ms = api.nvim_buf_get_extmarks(api.nvim_win_get_buf(${view.note.id}), api.nvim_get_namespaces()['pi-ide-peek-syntax'], 0, -1, {details=true})
		local groups = {}
		for _, m in ipairs(ms) do groups[#groups+1] = m[4].hl_group end
		return vim.json.encode(groups)
	end)()`));
	assert.deepEqual(await marks(), ["Function", "Identifier", "Type", "Constant", "String"]);
	await feed("<leader>h");
	await settled(s => s.focus === s.note.id && /Space h List/.test(s.footer));
	await feed("<leader>h");
	await feed("J");
	await settled(s => s.line === 5);
	assert.deepEqual(await marks(), []);
	await feed("z");
	await settled(s => !s.open);
	await runLua("vim.cmd('PiWalk peek')");
	await feed("X");
	await settled(s => !s.open);
	assert.equal(await remote("tostring(pcall(nav.peek))"), "false");
});

test("walkthrough list is a cursorless row selector while note and source retain normal cursors", options, async t => {
	const { start, feed, snapshot, runLua, remote, settled } = await peekFixture(t);
	await runLua("original_cursor=vim.o.guicursor");
	await start([{ line: 4, note: "A readable explanation." }, { line: 8 }]);
	const initial = await snapshot();
	assert.match(await remote("vim.o.guicursor"), /PiIdeMenuCursor/);
	await feed("lll$");
	assert.equal(await remote(`vim.api.nvim_win_get_cursor(${initial.list.id})[2]`), "0");
	assert.equal((await snapshot()).line, 4);
	await feed("j");
	await settled(s => s.line === 8);
	await feed("<leader>l");
	assert.equal(await remote("vim.o.guicursor==original_cursor"), "true");
	await feed("l");
	assert.equal(await remote("vim.api.nvim_win_get_cursor(0)[2]>0"), "true");
	await feed("<Esc>");
	assert.match(await remote("vim.o.guicursor"), /PiIdeMenuCursor/);
	await feed("q");
	assert.equal(await remote("vim.o.guicursor==original_cursor"), "true");
});

test("peek replacement, direct pane close, tiny windows and teardown do not leave stale state", options, async (t) => {
	const { start, snapshot, runLua, remote, other } = await peekFixture(t);
	await start(Array.from({ length: 100 }, (_, i) => ({ line: i + 1 })));
	await runLua("old = vim.api.nvim_win_get_buf(parent); nav.jump(100)");
	assert.match((await snapshot()).header, /Stop 100\/100/);
	await start([{ path: other, line: 1, note: "new" }], "Replacement");
	const next = await snapshot();
	assert.match(next.header, /Stop 1\/1 .*other.c:1 +Replacement \(1\)/);
	assert.match(next.first, /new +1\. other.c:1/);
	for (const ns of ["pi-ide-peek", "pi-ide-peek-hl"]) {
		assert.equal(await remote(`#vim.api.nvim_buf_get_extmarks(old, vim.api.nvim_get_namespaces()['${ns}'], 0, -1, {})`), "0");
	}
	for (const pane of ["list", "note"]) {
		await runLua(`vim.api.nvim_win_close(${(await snapshot())[pane].id}, true)`);
		assert.equal((await snapshot()).count, 1);
		await runLua("assert(nav.peek())");
	}
	await start([{ line: 2 }], "Text", false);
	assert.equal((await snapshot()).count, 1);
	await runLua("vim.o.columns = 42");
	await start([{ line: 4 }], "Tiny");
	assert.equal((await snapshot()).open, false);
	await runLua("vim.o.columns = 120; vim.cmd('belowright split'); vim.api.nvim_set_current_win(parent); assert(nav.peek())");
	await runLua("vim.api.nvim_win_close(parent, true)");
	assert.equal((await snapshot()).count, 1);
});

test("Pi's progress shows in the peek note header for the current stop only and clears on the next stop", options, async (t) => {
	const { start, runLua, remote } = await peekFixture(t);
	await start([{ line: 20 }, { line: 60 }], "PROG");
	const header = () => remote(`(function() for _,w in ipairs(vim.api.nvim_list_wins()) do
		local b=vim.api.nvim_win_get_buf(w);if vim.wo[w].winbar:find('Stop',1,true) then return vim.wo[w].winbar end end;return '' end)()`);
	assert.equal(await remote(`nav.progress({id=1},{id='PROG',index=2,progress='preparing explanation · 3s'})`), "false", "another stop is rejected");
	assert.equal(await remote(`nav.progress({id=2},{id='PROG',index=1,progress='x'})`), "false", "another client is rejected");
	assert.equal(await remote(`nav.progress({id=1},{id='PROG',index=1,progress='preparing explanation · 3s'})`), "true");
	assert.match(await header(), /Stop 1\/2.*%=.*preparing explanation · 3s/);
	await runLua("nav.move('next')");
	assert.doesNotMatch(await header(), /preparing/, "a new stop starts without progress");
	assert.match(await header(), /Stop 2\/2/);
	await runLua("nav.move('end')");
});

test("Ctrl-o in the peek and Alt-o anywhere during a tour ask Pi to expand its latest card; Alt-o is removed at the end", options, async (t) => {
	const { start, runLua, remote } = await peekFixture(t);
	await runLua(`sent={};require('pi-ide.server.init').send_notification=function(c,m,p) sent[#sent+1]=m..':'..p.id end`);
	await start([{ line: 20 }, { line: 60 }], "MORE");
	await runLua(`for _,w in ipairs(vim.api.nvim_list_wins()) do if vim.api.nvim_win_get_config(w).relative~='' and vim.wo[w].winbar:find('Stop',1,true) then vim.api.nvim_set_current_win(w) end end
		vim.api.nvim_feedkeys(vim.keycode('<C-o>'),'mx',false)
		vim.api.nvim_set_current_win(parent);vim.api.nvim_feedkeys(vim.keycode('<M-o>'),'mx',false)
		vim.cmd('PiWalk more')`);
	assert.deepEqual(JSON.parse(await remote("vim.json.encode(sent)")).filter(m => m.startsWith("code_review_explanation")), ["code_review_explanation:MORE", "code_review_explanation:MORE", "code_review_explanation:MORE"]);
	assert.match(await remote(`(function() for _,w in ipairs(vim.api.nvim_list_wins()) do local c=vim.api.nvim_win_get_config(w);if c.relative~='' and vim.wo[w].winbar:find('Stop',1,true) then local t={};for _,x in ipairs(c.footer or {}) do t[#t+1]=x[1] end;return table.concat(t) end end;return '' end)()`), /C-o More in Pi/);
	await runLua("nav.move('end')");
	assert.equal(await remote("vim.fn.maparg('<M-o>','n')"), "", "the tour's Alt-o is removed");
});
