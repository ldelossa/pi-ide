import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setup, plugin, tabs, ack, invoke, luaVal } from "./helpers/environment.mjs";

test("walkthrough approval, editor notes, chat and editor navigation, and live buffer reads", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua, prompt, takeDialog, toolResult, messages } = await setup(t, plugin, { "pi-ide": { walkthroughNotes: "editor" } });
	const a = join(workspace, "a.txt"), b = join(workspace, "b.txt");
	await writeFile(a, "first\nsaved\nlast\n");
	await writeFile(b, "other\nstop\n");
	await runLua(`vim.o.lines = 34; vim.o.columns = 100; vim.cmd.edit(${JSON.stringify(a)})`);
	const line = "vim.api.nvim_win_get_cursor(0)[1]";
	const reveal = prompt("Reveal a.txt line 2", invoke("reveal_file", { path: "a.txt", line: 2 }), ack);
	(await takeDialog("confirm"))(false);
	assert.match(JSON.stringify(toolResult(await reveal)), /declined/);
	assert.equal(await remote(line), "1");
	const start = prompt("Walk me through the example", invoke("start_walkthrough", { title: "Tour fixture", stops: [
		{ path: "a.txt", line: 2, note: "First stop fixture" }, { path: "b.txt", line: 2, note: "Second stop fixture" },
	] }), ack);
	(await takeDialog("confirm"))(true);
	assert.equal(toolResult(await start)?.isError, false);
	assert.equal(await remote(line), "2");
	assert.equal(await remote("(function() for _, w in ipairs(vim.api.nvim_list_wins()) do local c=vim.api.nvim_win_get_config(w); if c.relative=='win' and not c.focusable then return true end end; return false end)()"), "true");
	await runLua("vim.cmd.PiWalkNext()");
	const chat = await prompt("Explain this stop without moving", { text: "Still at the second stop", sees: '<ide_walkthrough>' });
	assert.match(JSON.stringify(chat), /Still at the second stop/);
	assert.equal(await remote("vim.fn.expand('%:t')"), "b.txt");
	const back = await prompt("Previous stop", invoke("navigate_walkthrough", { action: "back" }), ack);
	assert.equal(toolResult(back)?.isError, false);
	assert.equal(await remote("vim.fn.expand('%:t')"), "a.txt");
	await runLua("vim.api.nvim_buf_set_lines(0, 1, 2, false, {'unsaved fixture'}); require('pi-ide.selection').update()");
	const read = await prompt("What did I just change?", { ...invoke("read_editor_buffer", { path: "a.txt", offset: 2, limit: 1 }), sees: "<buffer_modified>" }, ack);
	assert.equal(toolResult(read)?.isError, false);
	assert.match(JSON.stringify(toolResult(read)), /unsaved fixture/);
	assert.equal(await readFile(a, "utf8"), "first\nsaved\nlast\n");
	const notes = (await messages()).filter((m) => m.customType === "pi-ide.walkthrough-note");
	assert.equal(notes.length, 2);
	assert.match(notes[0].content, /First stop fixture/);
	assert.match(notes[1].content, /Second stop fixture/);
	await runLua("vim.cmd.PiWalkEnd()");
	assert.equal(await remote("#vim.api.nvim_list_wins()"), "1");
});

test("Neovim UI text: walkthrough notes, status window, and diff panes", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua, prompt, takeDialog, toolResult, write, notification } = await setup(t, plugin, { "pi-ide": { walkthroughNotes: "editor" } });
	const a = join(workspace, "a.txt");
	await writeFile(a, "one\ntwo\nthree\n");
	await runLua(`vim.o.lines = 40; vim.o.columns = 100; vim.cmd.edit(${JSON.stringify(a)})`);

	// Returns the buffer text of the first floating window containing `needle`.
	const floating = (needle) => remote(`(function()
		for _, w in ipairs(vim.api.nvim_list_wins()) do
			local c = vim.api.nvim_win_get_config(w)
			if c.relative ~= '' then
				local text = table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w), 0, -1, false), '\\n')
				if text:find(${JSON.stringify(needle)}, 1, true) then return text end
			end
		end
		return ''
	end)()`);
	const noteFocusable = () => remote(`(function()
		for _, w in ipairs(vim.api.nvim_list_wins()) do
			local c = vim.api.nvim_win_get_config(w)
			if c.relative == 'win' then return c.focusable and 'focus' or 'nofocus' end
		end
		return 'none'
	end)()`);

	// Walkthrough note text is rendered per stop and never takes focus.
	const start = prompt("Walk me through", invoke("start_walkthrough", { title: "UI tour", stops: [
		{ path: "a.txt", line: 2, note: "Note one" }, { path: "a.txt", line: 3, note: "Note two" },
	] }), ack);
	(await takeDialog("confirm"))(true);
	assert.equal(toolResult(await start)?.isError, false);
	const noteOne = await floating("Note one");
	assert.match(noteOne, /Stop 1\/2/);
	assert.match(noteOne, /Note one/);
	assert.match(noteOne, /PiWalkNext/);
	assert.equal(await noteFocusable(), "nofocus");
	assert.equal(await remote("vim.api.nvim_win_get_config(0).relative == '' and 'normal' or 'floating'"), "normal");

	await runLua("vim.cmd.PiWalkNext()");
	const noteTwo = await floating("Note two");
	assert.match(noteTwo, /Stop 2\/2/);
	assert.match(noteTwo, /Note two/);

	await runLua("vim.cmd.PiWalkDismiss()");
	assert.equal(await floating("Note two"), "");
	await runLua("vim.cmd.PiWalkEnd()");

	// PiStatus floating window renders running state.
	await runLua("require('pi-ide').status()");
	const statusText = await floating("pi-ide: running");
	assert.match(statusText, /port:/);
	assert.match(statusText, /clients:/);
	assert.match(statusText, /lockfile:/);
	await runLua("for _, w in ipairs(vim.api.nvim_list_wins()) do local c = vim.api.nvim_win_get_config(w); if c.relative ~= '' then vim.api.nvim_win_close(w, true) end end");

	// Staged diff renders the on-disk snapshot in the original pane and the
	// proposal in the proposal pane, without writing either to disk.
	const path = join(workspace, "orig.txt");
	await writeFile(path, "disk original\n");
	await prompt("Stage a change", write("orig.txt", "proposal\n"), ack);
	assert.equal(await remote(tabs), "2");
	const panes = JSON.parse(await remote(`(function()
		local tab = vim.api.nvim_get_current_tabpage()
		local wins = vim.api.nvim_tabpage_list_wins(tab)
		local out = {}
		for i, w in ipairs(wins) do
			out[i] = table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w), 0, -1, false), '\\n')
		end
		return vim.json.encode(out)
	end)()`));
	assert.deepEqual(panes.sort(), ["disk original", "proposal"]);
	assert.equal(await readFile(path, "utf8"), "disk original\n");
	await runLua("vim.cmd('write')");
	await notification(`Saved IDE review: ${path}`);
	assert.equal(await readFile(path, "utf8"), "proposal\n");
});

test("navigation module code paths", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua } = await setup(t, plugin);
	const a = join(workspace, "nav.txt");
	await writeFile(a, "one\ntwo\nthree\n");
	await runLua(`vim.cmd.edit(${luaVal(a)})`);
	const nav = async (body) => JSON.parse(await remote(`(function() local ok, res = pcall(function() ${body} end); if ok then return vim.json.encode({ ok = true, value = res }) end; return vim.json.encode({ ok = false, error = tostring((type(res) == "table" and (res.message or res)) or res) }) end)()`));
	const start = (params, id) => nav(`return require("pi-ide.navigation").start(${luaVal(params)}, { id = ${id} })`);
	const move = (action, id) => nav(`return require("pi-ide.navigation").move(${luaVal(action)}, { id = ${id} })`);
	const reveal = (stop) => nav(`return require("pi-ide.navigation").reveal(${luaVal(stop)})`);
	const goodStop = { path: a, line: 2, note: "n" };

	// Validation errors.
	assert.equal((await start({ id: "x", title: "t", show_notes: false, stops: [{ path: "relative.txt", line: 1, note: "n" }] }, 1)).error, "Expected an absolute, normalized path");
	assert.match((await start({ id: "x", title: "t", show_notes: false, stops: [{ path: a, line: 0, note: "n" }] }, 1)).error, /1-based line/);
	assert.match((await start({ id: "x", title: "t", show_notes: false, stops: [{ path: a, line: 1, note: "" }] }, 1)).error, /short note/);
	assert.match((await start({ id: "x", title: "t", show_notes: false, stops: Array.from({ length: 21 }, () => goodStop) }, 1)).error, /Invalid walkthrough/);

	// Reveal errors.
	const missing = join(workspace, "missing.txt");
	assert.equal((await reveal({ path: missing, line: 1 })).error, "No readable file: " + missing);
	assert.match((await reveal({ path: a, line: 99 })).error, /Line is outside the buffer/);

	// Reveal success.
	assert.equal((await reveal({ path: a, line: 2 })).ok, true);

	// Start, ownership, and movement.
	assert.equal((await start({ id: "w", title: "t", show_notes: false, stops: [goodStop] }, 1)).ok, true);
	assert.match((await start({ id: "w2", title: "t", show_notes: false, stops: [goodStop] }, 2)).error, /Another Pi session/);
	assert.equal((await move("next", 1)).value, false);
	assert.equal((await move("back", 1)).value, false);
	assert.match((await move("bogus", 1)).error, /Expected next, back, or end/);
	assert.match((await move("next", 2)).error, /No active walkthrough/);
	assert.equal((await move("end", 1)).value, true);
	assert.match((await move("next", 1)).error, /No active walkthrough/);

	// Disconnect clears the owned tour.
	await start({ id: "w3", title: "t", show_notes: false, stops: [goodStop] }, 1);
	await nav("require('pi-ide.navigation').disconnect(1); return true");
	assert.match((await move("next", 1)).error, /No active walkthrough/);
});

test("navigation permission and capability guards", { skip: !plugin, timeout: 30000 }, async (t) => {
	// revealFile "auto" skips confirmation entirely.
	const { workspace, runLua, prompt, toolResult, remote, notification, requests } = await setup(t, plugin, { "pi-ide": { revealFile: "auto" } });
	const a = join(workspace, "auto.txt");
	await writeFile(a, "one\ntwo\nthree\n");
	await runLua(`vim.cmd.edit(${luaVal(a)})`);
	const records = await prompt("Show me line 2", invoke("reveal_file", { path: "auto.txt", line: 2 }), ack);
	assert.equal(toolResult(records)?.isError, false);
	assert.ok(!records.some((r) => r.type === "extension_ui_request" && r.method === "confirm"));
	assert.equal(await remote("vim.api.nvim_win_get_cursor(0)[1]"), "2");

	await runLua("require('pi-ide').stop()");
	await notification("IDE disconnected");
	await prompt("What can you do now?", ack);
	assert.ok(!requests.at(-1).tools.some(({ function: fn }) => fn.name === "reveal_file"));
});
