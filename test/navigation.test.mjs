import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { visibleWidth } from "@earendil-works/pi-tui";
import { registerNavigationTools, Walkthrough } from "../editor-tools.ts";
import { setup, plugin, tabs, ack, invoke, luaVal } from "./helpers/environment.mjs";

const sourceWindow = "require('pi-ide.peek').source_window(vim.api.nvim_get_current_win())";
const sourceFile = `vim.fn.fnamemodify(vim.api.nvim_buf_get_name(vim.api.nvim_win_get_buf(${sourceWindow})), ':t')`;
const sourceLine = `vim.api.nvim_win_get_cursor(${sourceWindow})[1]`;

test("walkthrough call renders streaming progress without trimming notes or guessing totals", () => {
	const tools = new Map();
	registerNavigationTools({ registerTool(tool) { tools.set(tool.name, tool); } }, () => null, null);
	const theme = { fg: (_, text) => text, bold: (text) => text };
	const render = (args, flags = {}, width = 80) => tools.get("start_walkthrough").renderCall(args, theme, flags).render(width);
	assert.match(render(undefined).join(""), /Preparing walkthrough · receiving stops/);
	const note = "DMA descriptor details. ".repeat(30);
	const args = { title: "Intel X710 🚀 RX", stops: [{ path: "rx.c", line: 1, note }, { path: "gro.c" }] };
	const progress = render(args).join("\n");
	assert.match(progress, /Preparing walkthrough · drafting stop 2/);
	assert.match(progress, /Intel X710 🚀 RX/);
	assert.doesNotMatch(progress, /descriptor|gro.c|2 stops/);
	assert.ok(render(args, {}, 15).every((line) => visibleWidth(line) <= 15));
	assert.doesNotMatch(render({ title: "RX\n\x1b[2J", stops: null }).join(""), /\x1b/);
	assert.match(render({ stops: args.stops.slice(0, 1) }, { argsComplete: true })[0], /Start walkthrough · 1 stop\s*$/);
	args.stops[1] = { path: "gro.c", line: 2, note };
	assert.match(render(args, { executionStarted: true })[0], /Start walkthrough · 2 stops/);
	assert.equal(args.stops[0].note, note);
});

const idle = { isIdle: () => true, hasPendingMessages: () => false };

test("explicit movement origins distinguish overlapping editor jumps and late Pi replies", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const turns = [];
	const walk = new Walkthrough({ sendMessage(message, options) { if (options.triggerTurn) turns.push(message); } });
	const event = { id: "t", title: "Tour", index: 1, total: 1, path: "/src/a.c", line: 1, note: "Start" };
	await walk.request(async () => {
		walk.update({ ...event, origin: "editor" }, idle);
		t.mock.timers.tick(750);
		assert.equal(turns.length, 1);
		walk.onAgentSettled(false, idle);
		walk.update(event, idle); // legacy notification inside a Pi request
		t.mock.timers.tick(750);
	});
	walk.update({ ...event, origin: "pi" }, idle);
	t.mock.timers.tick(750);
	assert.equal(turns.length, 1);
	walk.update(event, idle); // legacy editor movement
	t.mock.timers.tick(750);
	assert.equal(turns.length, 2);
});

test("only the latest settled visit gets a turn, and only successful explanations suppress repeats", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const turns = [], notes = [];
	const walk = new Walkthrough({ sendMessage(m, options) { (options.triggerTurn ? turns : notes).push(m); } });
	const visit = (index, ctx = idle) => walk.update({
		id: "rx", index, total: 6, title: "RX", note: "Stop " + index, path: "/a.c", line: index, origin: "editor",
	}, ctx);
	const finish = (stopReason) => {
		walk.onAgentEnd({ messages: [{ role: "custom", ...turns.at(-1) }, { role: "assistant", stopReason, content: [{ type: "text", text: "Answer" }] }] }, idle);
		walk.onAgentSettled(stopReason === "aborted", idle);
	};
	visit(2);
	t.mock.timers.tick(749);
	visit(4);
	visit(3);
	t.mock.timers.tick(749);
	assert.equal(turns.length, 0);
	assert.equal(notes.length, 3);
	t.mock.timers.tick(1);
	assert.match(turns[0].content, /Explain stop 3\/6 at "\/a.c:3"/);
	visit(4);
	visit(3); // already in progress
	finish("stop");
	visit(3); // already explained
	t.mock.timers.tick(800);
	assert.equal(turns.length, 1);
	walk.explain({ id: "old", index: 3 }, idle);
	walk.explain({ id: "rx", index: 2 }, idle);
	assert.equal(turns.length, 1);
	walk.explain({ id: "rx", index: 3 }, idle);
	assert.equal(turns.length, 2);
	assert.equal(notes.length, 6);
	finish("stop");
	visit(5, { ...idle, hasPendingMessages: () => true });
	t.mock.timers.tick(750);
	assert.equal(turns.length, 2);
	walk.onAgentSettled(false, idle);
	assert.equal(turns.length, 3);
	finish("error");
	visit(5);
	t.mock.timers.tick(750);
	assert.equal(turns.length, 4);
	visit(4);
	finish("aborted");
	t.mock.timers.tick(750);
	assert.equal(turns.length, 4);
});

test("no stale explanations after input, Pi movement, tour replacement, end, or disconnect", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const turns = [];
	const walk = new Walkthrough({ sendMessage(m, options) { if (options.triggerTurn) turns.push(m); } });
	const event = { id: "rx", index: 1, total: 1, title: "RX", note: "IRQ", path: "/a.c", line: 1 };
	const waiting = () => walk.update({ ...event, origin: "editor" }, idle);
	waiting();
	walk.arrival();
	walk.onAgentEnd({ messages: [{ role: "user" }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Answer" }] }] }, idle);
	walk.onAgentSettled(false, idle);
	t.mock.timers.tick(750);
	walk.reset();
	waiting();
	walk.cancelExplanation();
	t.mock.timers.tick(750);
	waiting();
	walk.update({ ...event, origin: "pi" }, idle);
	t.mock.timers.tick(750);
	waiting();
	walk.update({ ...event, id: "replacement", origin: "pi" }, idle);
	t.mock.timers.tick(750);
	waiting();
	walk.update({ id: "rx", ended: true }, idle);
	t.mock.timers.tick(750);
	waiting();
	walk.reset();
	t.mock.timers.tick(750);
	assert.equal(turns.length, 0);
});

test("only confirmed quota failures pause explanations, scoped to the active walkthrough", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const warnings = [], turns = [];
	const ctx = { hasUI: true, ui: { notify: (text) => warnings.push(text) } };
	const tour = new Walkthrough({ sendMessage(message, options) { if (options.triggerTurn) turns.push(message); } });
	const jump = (id) => {
		tour.update({ id, index: 1, total: 1, title: "RX", note: "IRQ", path: "/a.c", line: 1, origin: "editor" }, idle);
		t.mock.timers.tick(750);
	};
	const finish = (start, stopReason, errorMessage) => {
		tour.onAgentEnd({ messages: [start, { role: "assistant", stopReason, errorMessage }] }, ctx);
		tour.onAgentSettled(stopReason === "aborted", idle);
	};
	const user = { role: "user" };
	jump("a");
	const explain = { role: "custom", ...turns[0] };
	finish(explain, "error", "Request timed out");
	finish(explain, "error", "429: rate limit exceeded");
	finish(explain, "aborted", "usage_limit_reached");
	finish({ role: "custom", customType: "other" }, "error", "usage_limit_reached");
	assert.equal(warnings.length, 0);
	finish(explain, "error", "usage_limit_reached");
	finish(user, "error", "insufficient_quota");
	finish(explain, "stop");
	jump("a");
	assert.equal(warnings.length, 1);
	assert.equal(turns.length, 1);
	jump("b");
	finish(explain, "error", "usage_limit_reached"); // delayed result from tour a
	jump("b");
	assert.equal(turns.length, 3);
	finish(user, "error", "You exceeded your current quota");
	jump("b");
	assert.equal(turns.length, 3);
	tour.reset();
	jump("b");
	assert.equal(turns.length, 4);
});

test("usage limit keeps notes and navigation working without further model calls until a successful prompt", { skip: !plugin, timeout: 15000 }, async (t) => {
	const { workspace, prompt, neovimTurn, runLua, remote, messages, requests, notification } = await setup(t, plugin, {
		"pi-ide": { revealFile: "auto", walkthroughNotes: "editor" },
	});
	await writeFile(join(workspace, "rx.c"), "one\ntwo\n");
	const stops = [1, 2].map((line) => ({ path: "rx.c", line, note: `Original note ${line}` }));
	await prompt("Show RX", invoke("start_walkthrough", { title: "RX", stops }), ack);
	await neovimTurn("vim.cmd('PiWalk next')", { error: "Codex error: The usage limit has been reached" });
	assert.match((await notification("Walkthrough notes and navigation")).message, /resume/);
	const count = requests.length;
	await runLua("vim.cmd('PiWalk prev'); vim.cmd('PiWalk next')");
	assert.equal(await remote(sourceLine), "2");
	// A user turn is also a barrier for the preceding editor notifications.
	await prompt("Explain this stop", { ...ack, sees: "Original note 2" });
	assert.equal(requests.length, count + 1);
	const history = await messages();
	assert.ok(history.some((m) => m.stopReason === "error" && m.errorMessage.includes("usage limit")));
	assert.equal(history.some((m) => m.customType === "pi-ide.walkthrough-note"), false);
	assert.equal(history.filter((m) => m.customType === "pi-ide.walkthrough-explain").length, 1);
	await neovimTurn("vim.cmd('PiWalk prev'); vim.cmd('PiWalk next')", { ...ack, sees: "Explain stop 2/2" });
	assert.equal(requests.length, count + 2);
});

test("walkthrough permissions require both the approved file list and the active tour ID", () => {
	const tour = new Walkthrough({ sendMessage() {} });
	const stop = { path: "/src/a.c", line: 1, note: "Start" };
	const event = { ...stop, id: "tour", title: "A", index: 1, total: 1, origin: "pi" };
	tour.approve(event.id, [stop]);
	assert.equal(tour.covers(stop.path), false);
	tour.update(event, idle);
	assert.equal(tour.covers(stop.path), true);
	tour.update({ ...event, path: "/src/b.c" }, idle);
	assert.equal(tour.covers("/src/b.c"), false);
	tour.update({ ...event, id: "replacement" }, idle);
	tour.update(event, idle);
	assert.equal(tour.covers(stop.path), false);
	tour.approve(event.id, [stop]);
	tour.reset(); // disconnect or session shutdown
	tour.update(event, idle);
	assert.equal(tour.covers(stop.path), false);
});

test("the first model reply gets the stop and explanation cue before any navigation", { skip: !plugin, timeout: 20000 }, async (t) => {
	const { workspace, remote, prompt, takeDialog, requests, messages, toolResult } = await setup(t, plugin);
	await writeFile(join(workspace, "rx.c"), "void interrupt() { schedule_poll(); }\nvoid poll() { read_descriptor(); }\n");
	const stops = [
		{ path: "rx.c", line: 1, note: "The interrupt schedules polling." },
		{ path: "rx.c", line: 2, note: "The poll callback reads the descriptor." },
	];
	const explanation = "Explain this stop now";
	async function checkArrival(turn, index) {
		const records = await turn;
		const output = toolResult(records).result.content[0].text;
		assert.match(output, new RegExp(`Stop ${index}/2 .*rx.c:${index}`));
		assert.ok(output.includes(explanation));
		// Check what Pi actually sends, not the scripted assistant's reply.
		const request = requests.at(-1);
		assert.ok(request.messages.some((m) => m.role === "tool" && JSON.stringify(m).includes(explanation)));
		const context = request.messages.findLast((m) => JSON.stringify(m).includes("<ide_walkthrough>"));
		assert.ok(JSON.stringify(context).includes(stops[index - 1].note));
		assert.equal(await remote("vim.fn.line('.')"), String(index));
	}
	const start = prompt("Walk me through RX", invoke("start_walkthrough", { title: "RX", stops }), ack);
	(await takeDialog("confirm"))(true);
	await checkArrival(start, 1);
	const notes = async () => (await messages()).filter((m) => m.customType === "pi-ide.walkthrough-note");
	assert.deepEqual((await notes()).map((m) => m.content.split("\n").at(-1)), [stops[0].note]);
	await prompt("Why defer polling?", ack);
	assert.equal(await remote("vim.fn.line('.')"), "1");
	const move = (action) => prompt(action, invoke("navigate_walkthrough", { action }), ack);
	await checkArrival(move("next"), 2);
	await checkArrival(move("back"), 1);
	assert.equal((await notes()).length, 3);
	for (const action of ["back", "end"]) {
		assert.ok(!toolResult(await move(action)).result.content[0].text.includes(explanation));
	}
});

test("one approval covers listed files, not outside files or later walks", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua, prompt, takeDialog, toolResult } = await setup(t, plugin);
	for (const path of ["a.c", "b.c", "b.c.extra"]) await writeFile(join(workspace, path), "one\ntwo\nthree\n");
	const confirm = (r) => r.type === "extension_ui_request" && r.method === "confirm";
	const start = async (paths, accept = true) => {
		const stops = paths.map((path) => ({ path, line: 1, note: path }));
		const turn = prompt("Start a tour", invoke("start_walkthrough", { title: "Tour", stops }), ack);
		(await takeDialog("confirm"))(accept);
		const records = await turn;
		assert.equal(records.filter(confirm).length, 1);
		assert.match(JSON.stringify(records.find(confirm)), /anywhere in these files/);
		return toolResult(records);
	};
	const reveal = (path) => prompt("Show line 3", invoke("reveal_file", { path, line: 3 }), ack);
	const decline = async (path) => {
		const turn = reveal(path);
		(await takeDialog("confirm"))(false);
		assert.match(JSON.stringify(toolResult(await turn)), /declined/);
	};
	const withoutPrompt = async (turn) => {
		const records = await turn;
		assert.equal(records.some(confirm), false);
		assert.equal(toolResult(records).isError, false);
	};
	assert.equal((await start(["a.c", "b.c"])).isError, false);
	await withoutPrompt(reveal("./b.c")); // unvisited file, different line
	assert.equal(await remote("vim.fn.expand('%:t')"), "b.c");
	assert.equal(await remote("vim.fn.line('.')"), "3");
	await decline("b.c.extra");
	await withoutPrompt(prompt("Next", invoke("navigate_walkthrough", { action: "next" }), ack));
	assert.equal(await remote("vim.fn.line('.')"), "1"); // reveal did not advance
	await withoutPrompt(reveal(join(workspace, "a.c")));
	await withoutPrompt(prompt("Previous", invoke("navigate_walkthrough", { action: "back" }), ack));
	assert.match(JSON.stringify(await start(["b.c.extra"], false)), /declined/);
	await decline("b.c.extra");
	assert.equal((await start(["missing.c"])).isError, true);
	await decline("missing.c");
	await withoutPrompt(reveal("b.c")); // failed replacement preserved the original tour
	assert.equal((await start(["a.c"])).isError, false);
	await decline("b.c");
	await withoutPrompt(reveal("a.c"));
	await runLua("vim.cmd('PiWalk end')");
	await decline("a.c");
});

test("walkthrough approval, editor notes, chat and editor navigation, and live buffer reads", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua, prompt, takeDialog, toolResult, messages, neovimTurn } = await setup(t, plugin, { "pi-ide": { walkthroughNotes: "editor" } });
	const a = join(workspace, "a.txt"), b = join(workspace, "b.txt");
	await writeFile(a, "first\nsaved\nlast\n");
	await writeFile(b, "other\nstop\n");
	await runLua(`vim.o.lines = 34; vim.o.columns = 100; vim.cmd.edit(${JSON.stringify(a)})`);
	const line = "(function() for _, w in ipairs(vim.api.nvim_list_wins()) do if vim.api.nvim_win_get_config(w).relative == '' then return tostring(vim.api.nvim_win_get_cursor(w)[1]) end end; return '' end)()";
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
	assert.equal(await remote("tostring(require('pi-ide.peek').is_open())"), "true");
	await neovimTurn("vim.cmd('PiWalk next')");
	const chat = await prompt("Explain this stop without moving", { text: "Still at the second stop", sees: '<ide_walkthrough>' });
	assert.match(JSON.stringify(chat), /Still at the second stop/);
	assert.equal(await remote(sourceFile), "b.txt");
	const back = await prompt("Previous stop", invoke("navigate_walkthrough", { action: "back" }), ack);
	assert.equal(toolResult(back)?.isError, false);
	assert.equal(await remote(sourceFile), "a.txt");
	assert.equal(await remote("vim.api.nvim_win_get_config(0).relative"), "win");
	await runLua(`vim.api.nvim_buf_set_lines(vim.api.nvim_win_get_buf(${sourceWindow}), 1, 2, false, {'unsaved fixture'}); require('pi-ide.selection').update()`);
	const read = await prompt("What did I just change?", { ...invoke("read_editor_buffer", { path: "a.txt", offset: 2, limit: 1 }), sees: "<buffer_modified>" }, ack);
	assert.equal(toolResult(read)?.isError, false);
	assert.match(JSON.stringify(toolResult(read)), /unsaved fixture/);
	assert.equal(await readFile(a, "utf8"), "first\nsaved\nlast\n");
	const notes = (await messages()).filter((m) => m.customType === "pi-ide.walkthrough-note");
	assert.equal(notes.length, 0); // editor already showed both notes
	// A Neovim-side jump re-anchors Pi's active stop.
	await runLua("require('pi-ide.navigation').jump(2)");
	const jumped = await prompt("Which stop is active?", { text: "second stop", sees: "b.txt" });
	assert.match(JSON.stringify(jumped), /second stop/);
	await runLua("vim.cmd('PiWalk end')");
	assert.equal(await remote("#vim.api.nvim_list_wins()"), "1");
});

test("Neovim UI text: walkthrough notes, status window, and diff panes", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua, prompt, takeDialog, toolResult, write, notification, neovimTurn } = await setup(t, plugin, { "pi-ide": { walkthroughNotes: "editor" } });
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

	// Walkthrough note text renders per stop; the peek also shows the stop list.
	const start = prompt("Walk me through", invoke("start_walkthrough", { title: "UI tour", stops: [
		{ path: "a.txt", line: 2, note: "Note one" }, { path: "a.txt", line: 3, note: "Note two" },
	] }), ack);
	(await takeDialog("confirm"))(true);
	assert.equal(toolResult(await start)?.isError, false);
	const noteOne = await floating("Note one");
	assert.match(noteOne, /Note one/);

	await neovimTurn("vim.cmd('PiWalk next')");
	const noteTwo = await floating("Note two");
	assert.match(noteTwo, /Note two/);

	await runLua("vim.cmd('PiWalk peek')");
	assert.equal(await floating("Note two"), "");
	await runLua("vim.cmd('PiWalk end')");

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

test("reveal replaces any transient buffer and opens a new window for protected views", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const path = join(workspace, "target.c");
	await writeFile(path, "void fn(void) {}\nvoid other(void) {}\n");
	const nav = (body) => remote(`(function() local ok, res = pcall(function() ${body} end); if ok then return vim.json.encode({ ok = true, value = res }) end; return vim.json.encode({ ok = false, error = tostring((type(res) == "table" and (res.message or res)) or res) }) end)()`);
	const setOnly = (buftype, name = "", content = ["placeholder"]) => runLua(`local b = vim.api.nvim_create_buf(false, false)
		vim.bo[b].buftype = ${luaVal(buftype)}; vim.bo[b].bufhidden = 'wipe'
		vim.api.nvim_buf_set_lines(b, 0, -1, false, ${luaVal(content)})
		vim.bo[b].modified = false
		${name ? `vim.api.nvim_buf_set_name(b, ${luaVal(name)})` : ""}
		vim.api.nvim_win_set_buf(0, b)`);
	const reveal = () => nav(`return require("pi-ide.navigation").reveal(${luaVal({ path, line: 2 })})`);
	// Start pages and scratch buffers take several forms; any non-interactive
	// buffer is replaced in place.
	for (const buftype of ["nofile", "nowrite"]) {
		await setOnly(buftype);
		const r = JSON.parse(await reveal());
		assert.equal(r.ok, true, JSON.stringify(r));
		assert.equal(await remote("vim.fn.expand('%:t')"), "target.c");
		assert.equal(await remote("vim.fn.line('.')"), "2");
		assert.equal(await remote("vim.bo.buftype"), "");
		assert.equal(await remote("#vim.api.nvim_list_wins()"), "1");
	}
	// A protected view (e.g. terminal or quickfix) is preserved; reveal opens a
	// new window instead of clobbering it.
	await setOnly("quickfix", "", ["error list"]);
	const r = JSON.parse(await reveal());
	assert.equal(r.ok, true);
	assert.equal(await remote("vim.fn.expand('%:t')"), "target.c");
	assert.equal(await remote("#vim.api.nvim_list_wins()"), "2");
	const types = JSON.parse(await remote(`vim.json.encode(vim.tbl_map(function(w) return vim.bo[vim.api.nvim_win_get_buf(w)].buftype end, vim.api.nvim_list_wins()))`));
	assert.ok(types.includes("quickfix"));
	assert.ok(types.includes(""));
	await runLua("vim.cmd('only')");
	// A walkthrough from a dashboard-only window works the same way.
	await setOnly("nofile", "", ["Welcome"]);
	const start = JSON.parse(await nav(`return require("pi-ide.navigation").start(${luaVal({ id: "t", title: "T", show_notes: false, stops: [{ path, line: 2, note: "Second function" }] })}, { id = 1 })`));
	assert.equal(start.ok, true);
	assert.equal(await remote("vim.fn.expand('%:t')"), "target.c");
	assert.equal(await remote("vim.fn.line('.')"), "2");
});

test("walkthrough peek lists stops, shows notes and jump re-anchors navigation", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const a = join(workspace, "a.c"), b = join(workspace, "b.c");
	await writeFile(a, "one\ntwo\nthree\n");
	await writeFile(b, "alpha\nbeta\ngamma\n");
	await runLua(`vim.o.lines = 40; vim.o.columns = 120; vim.cmd.edit(${luaVal(a)})`);
	const nav = (body) => remote(`(function() local ok, res = pcall(function() ${body} end); if ok then return vim.json.encode({ ok = true, value = res }) end; return vim.json.encode({ ok = false, error = tostring((type(res) == "table" and (res.message or res)) or res) }) end)()`);
	const floats = async () => JSON.parse(await remote(`(function()
		local out = {}
		for _, w in ipairs(vim.api.nvim_list_wins()) do
			local c = vim.api.nvim_win_get_config(w)
			if c.relative ~= '' then
				out[#out+1] = { text = table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w), 0, -1, false), '\\n'), focusable = c.focusable ~= false, col = c.col }
			end
		end
		return vim.json.encode(out)
	end)()`));
	const reserved = async () => remote(`(function()
		local ns = vim.api.nvim_get_namespaces()['pi-ide-peek']
		local bufnr
		for _, w in ipairs(vim.api.nvim_list_wins()) do
			if vim.api.nvim_win_get_config(w).relative == '' then bufnr = vim.api.nvim_win_get_buf(w) end
		end
		if not ns or not bufnr then return 'false' end
		for _, m in ipairs(vim.api.nvim_buf_get_extmarks(bufnr, ns, 0, -1, { details = true })) do
			if m[4] and m[4].virt_lines then return 'true' end
		end
		return 'false'
	end)()`);

	const start = JSON.parse(await nav(`return require("pi-ide.navigation").start(${luaVal({ id: "t", title: "Tour", show_notes: true, stops: [
		{ path: a, line: 2, note: "First stop" }, { path: b, line: 3, note: "Second stop" }, { path: a, line: 1, note: "Third stop" },
	] })}, { id = 1 })`));
	assert.equal(start.ok, true);

	let windows = await floats();
	assert.equal(windows.length, 2);
	const note = windows.find((w) => w.text.includes("First stop"));
	const list = windows.find((w) => w.text.includes("a.c:2") && w.text.includes("b.c:3") && w.text.includes("a.c:1"));
	assert.ok(note, JSON.stringify(windows));
	assert.ok(list, JSON.stringify(windows));
	assert.equal(note.focusable, true);
	assert.equal(list.focusable, true);
	assert.equal(await remote(`(function() for _, w in ipairs(vim.api.nvim_list_wins()) do local c = vim.api.nvim_win_get_config(w); if c.relative ~= '' and vim.wo[w].winbar == '' then return 'false' end end; return 'true' end)()`), "true");
	assert.equal(await reserved(), "true");

	// Jump to the second stop re-anchors code and note, and pushes code down.
	const jump = JSON.parse(await nav(`return require("pi-ide.navigation").jump(2)`));
	assert.equal(jump.ok, true);
	assert.equal(await remote(sourceFile), "b.c");
	assert.equal(await remote(sourceLine), "3");
	assert.equal(await reserved(), "true");
	windows = await floats();
	assert.ok(windows.some((w) => w.text.includes("Second stop")), JSON.stringify(windows));

	// next/prev move from the jumped-to location.
	assert.equal(JSON.parse(await nav(`return require("pi-ide.navigation").move("next", { id = 1 })`)).value, true);
	assert.equal(await remote(sourceFile), "a.c");
	assert.equal(await remote(sourceLine), "1");
	assert.equal(JSON.parse(await nav(`return require("pi-ide.navigation").move("back", { id = 1 })`)).value, true);
	assert.equal(await remote(sourceFile), "b.c");
	assert.equal(await remote(sourceLine), "3");

	// Dismissing closes both panes and clears the reserved space.
	await nav(`require("pi-ide.navigation").dismiss()`);
	assert.equal((await floats()).length, 0);
	assert.equal(await remote("tostring(require('pi-ide.peek').is_open())"), "false");
	assert.equal(await reserved(), "false");

	// Re-opening re-anchors the active stop and focuses the list.
	const reopen = JSON.parse(await nav(`return require("pi-ide.navigation").peek()`));
	assert.equal(reopen.ok, true);
	assert.equal((await floats()).length, 2);
	assert.equal(await remote(`(function() for _, w in ipairs(vim.api.nvim_list_wins()) do if vim.api.nvim_win_get_config(w).relative == '' then return vim.fn.fnamemodify(vim.api.nvim_buf_get_name(vim.api.nvim_win_get_buf(w)), ':t') end end; return '' end)()`), "b.c");
	assert.equal(await remote(`(function() for _, w in ipairs(vim.api.nvim_list_wins()) do if vim.api.nvim_win_get_config(w).relative == '' then return tostring(vim.api.nvim_win_get_cursor(w)[1]) end end; return '' end)()`), "3");
	assert.equal(await remote("tostring(vim.api.nvim_win_get_config(vim.api.nvim_get_current_win()).relative ~= '')"), "true");
	assert.equal(await reserved(), "true");
	await nav(`require("pi-ide.navigation").dismiss()`);
});

test("walkthrough peek guards and keybindings jump immediately and dismiss", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const a = join(workspace, "k.c"), b = join(workspace, "k2.c");
	await writeFile(a, "a1\na2\na3\n");
	await writeFile(b, "b1\nb2\nb3\n");
	await runLua(`vim.o.lines = 40; vim.o.columns = 120; vim.cmd.edit(${luaVal(a)})`);
	const nav = (body) => remote(`(function() local ok, res = pcall(function() ${body} end); if ok then return vim.json.encode({ ok = true, value = res }) end; return vim.json.encode({ ok = false, error = tostring((type(res) == "table" and (res.message or res)) or res) }) end)()`);
	const floats = async () => JSON.parse(await remote(`(function()
		local out = {}
		for _, w in ipairs(vim.api.nvim_list_wins()) do
			local c = vim.api.nvim_win_get_config(w)
			if c.relative ~= '' then
				out[#out+1] = { text = table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w), 0, -1, false), '\\n'), focusable = c.focusable ~= false }
			end
		end
		return vim.json.encode(out)
	end)()`));
	const codeFile = () => remote(`(function() for _, w in ipairs(vim.api.nvim_list_wins()) do if vim.api.nvim_win_get_config(w).relative == '' then return vim.fn.fnamemodify(vim.api.nvim_buf_get_name(vim.api.nvim_win_get_buf(w)), ':t') end end; return '' end)()`);
	const codeLine = () => remote(`(function() for _, w in ipairs(vim.api.nvim_list_wins()) do if vim.api.nvim_win_get_config(w).relative == '' then return tostring(vim.api.nvim_win_get_cursor(w)[1]) end end; return '' end)()`);
	const feed = (keys) => remote(`vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes(${JSON.stringify(keys)}, true, false, true), 'xt', false)`);

	// Guards: peek/jump without a walkthrough or without notes fail clearly.
	assert.match(JSON.parse(await nav(`return require("pi-ide.navigation").peek()`)).error, /No active walkthrough/);
	assert.match(JSON.parse(await nav(`return require("pi-ide.navigation").jump(1)`)).error, /No active walkthrough/);
	await nav(`require("pi-ide.navigation").start(${luaVal({ id: "k", title: "K", show_notes: false, stops: [{ path: a, line: 1, note: "n" }] })}, { id = 1 })`);
	assert.match(JSON.parse(await nav(`return require("pi-ide.navigation").peek()`)).error, /no editor notes/);
	assert.match(JSON.parse(await nav(`return require("pi-ide.navigation").jump(9)`)).error, /out of range/);

	// With notes, the keybindings are registered on the list buffer.
	await nav(`require("pi-ide.navigation").start(${luaVal({ id: "k2", title: "K2", show_notes: true, stops: [
		{ path: a, line: 2, note: "Stop A" }, { path: b, line: 3, note: "Stop B" }, { path: a, line: 3, note: "Stop C" },
	] })}, { id = 1 })`);
	const lhss = JSON.parse(await remote(`(function() for _, w in ipairs(vim.api.nvim_list_wins()) do local c = vim.api.nvim_win_get_config(w); if c.relative ~= '' and c.col > 0 then local out = {}; for _, m in ipairs(vim.api.nvim_buf_get_keymap(vim.api.nvim_win_get_buf(w), 'n')) do out[#out+1] = m.lhs:lower() end; return vim.json.encode(out) end end; return '[]' end)()`));
	for (const key of ["<cr>", "<esc>", "q", "o"]) assert.ok(lhss.includes(key), `${key} not bound: ${JSON.stringify(lhss)}`);

	// j moves to a stop and jumps immediately, without a separate enter.
	await feed("j");
	await runLua("vim.wait(50, function() return false end)");
	let windows = await floats();
	assert.ok(windows.some((w) => w.text.includes("Stop B")), JSON.stringify(windows));
	assert.equal(await codeFile(), "k2.c");
	assert.equal(await codeLine(), "3");

	// Another j advances to the next stop.
	await feed("j");
	await runLua("vim.wait(50, function() return false end)");
	assert.equal(await codeFile(), "k.c");
	assert.equal(await codeLine(), "3");

	// <Esc> dismisses and returns focus to the code window.
	await feed("<Esc>");
	await runLua("vim.wait(50, function() return false end)");
	assert.equal((await floats()).length, 0);
	assert.equal(await remote("tostring(vim.api.nvim_win_get_config(vim.api.nvim_get_current_win()).relative == '')"), "true");
});

test("rapid movements abort the obsolete automatic request and explain only the final destination", { skip: !plugin, timeout: 20000 }, async (t) => {
	const { workspace, prompt, requests, messages, neovimTurn, remote, runLua } = await setup(t, plugin, {
		"pi-ide": { walkthroughNotes: "editor", revealFile: "auto" },
	});
	const stops = [1, 2, 3, 4, 5].map((line) => ({ path: "rx.c", line, note: "Position " + line }));
	await writeFile(join(workspace, "rx.c"), "one\ntwo\nthree\nfour\nfive\n");
	await prompt("Start", invoke("start_walkthrough", { title: "RX", stops }), ack);
	const count = requests.length;
	let disconnected = false;
	await neovimTurn("vim.cmd('PiWalk next')", {
		...ack, sees: "Explain stop 2/5", before: async (res) => {
			res.once("close", () => { disconnected = !res.writableEnded; });
			await runLua("vim.cmd('PiWalk next'); vim.cmd('PiWalk next'); vim.cmd('PiWalk next'); vim.cmd('PiWalk prev'); vim.cmd('PiWalk next')");
			await delay(1600); // the next request must arrive before this answer
		},
	}, { text: "Final answer at 5", sees: "Explain stop 5/5", before: () => assert.ok(disconnected) });
	assert.equal(await remote(sourceLine), "5");
	assert.equal(requests.length, count + 2);
	await runLua("vim.cmd('PiWalk prev'); vim.cmd('PiWalk next'); vim.cmd('PiWalk jump 1')");
	await delay(850);
	assert.equal(requests.length, count + 2); // initial Pi stop already explained
	await neovimTurn("vim.cmd('PiWalk explain')", { ...ack, sees: "Explain stop 1/5" });
	assert.equal(await remote(sourceLine), "1");
	const history = await messages();
	assert.ok(history.some(m => m.role === "assistant" && m.stopReason === "aborted"));
	assert.equal(history.some(m => m.customType === "pi-ide.walkthrough-note"), false);
	assert.deepEqual(history.filter(m => m.customType === "pi-ide.walkthrough-explain").map(m => m.details.index), [2, 5, 1]);
	await runLua("vim.cmd('PiWalk jump 5')");
	await delay(850);
	assert.equal(requests.length, count + 3);
	await prompt("Why did it do that?", ack);
	assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /previousExplanation.*Final answer at 5/);
	await runLua("vim.cmd('PiWalk jump 3')");
	await prompt("Question instead", { ...ack, sees: "Position 3" });
	await delay(850);
	assert.equal(requests.length, count + 5);
});

test("a nonsequential list jump triggers one explanation, then Pi advances from that stop", { skip: !plugin, timeout: 20000 }, async (t) => {
	const { workspace, prompt, requests, messages, neovimTurn, remote, runLua } = await setup(t, plugin, {
		"pi-ide": { walkthroughNotes: "editor", revealFile: "auto" },
	});
	const stops = [1, 2, 3, 4, 5].map((line) => ({ path: "rx.c", line, note: "Position " + line }));
	await writeFile(join(workspace, "rx.c"), "one\ntwo\nthree\nfour\nfive\n");
	await runLua("vim.o.lines = 40; vim.o.columns = 120");
	await prompt("Walk me through RX in the IDE", invoke("start_walkthrough", { title: "RX", stops }), ack);
	const context = () => JSON.stringify(requests.at(-1).messages.at(-1).content);
	assert.match(context(), /walkthroughNotes.*editor/);
	const count = requests.length;
	await neovimTurn('vim.api.nvim_feedkeys("3j", "xt", false)');
	assert.equal(requests.length, count + 1);
	assert.match(JSON.stringify(requests.at(-1).messages.at(-2)), /Explain stop 4\/5/);
	assert.match(context(), /Position 4/);
	await prompt("Next", invoke("navigate_walkthrough", { action: "next" }), ack);
	assert.match(context(), /Position 5/);
	await prompt("Show me line 2", invoke("reveal_file", { path: "rx.c", line: 2 }), ack);
	assert.equal(await remote("tostring(require('pi-ide.peek').is_open())"), "false");
	assert.match(context(), /Position 5/);
	await runLua("vim.cmd('PiWalk peek')");
	assert.equal(await remote("vim.api.nvim_win_get_cursor(0)[1]"), "5");
	const notes = (await messages()).filter((m) => m.customType === "pi-ide.walkthrough-note");
	assert.equal(notes.length, 0);
});

test("immediate context follows reveals and jumps; invalid stops never auto-advance", { skip: !plugin, timeout: 20000 }, async (t) => {
	const { workspace, remote, runLua, prompt, requests, neovimTurn, toolResult } = await setup(t, plugin, {
		"pi-ide": { walkthroughNotes: "editor", revealFile: "auto" },
	});
	for (const name of ["one.c", "two.c"]) await writeFile(join(workspace, name), "first\nsecond\n");
	const context = () => JSON.stringify(requests.at(-1).messages.at(-1).content);
	const tool = async (name, args) => toolResult(await prompt(name, invoke(name, args), ack));
	await runLua('vim.cmd.edit("one.c"); vim.api.nvim_buf_set_lines(0,0,1,false,{"dirty"}); require("pi-ide.selection").update()');
	await tool("reveal_file", { path: "two.c", line: 2 });
	assert.match(context(), /two\.c<\/file>.*line 2/);
	assert.doesNotMatch(context(), /one\.c|buffer_modified/);
	const stops = [
		{ path: "one.c", line: 1, note: "first" }, { path: "one.c", line: 54, note: "unreachable" },
		{ path: "two.c", line: 2, note: "third" }, { path: "two.c", line: 1, note: "fourth" },
	];
	await tool("start_walkthrough", { title: "Probe", stops });
	assert.match(context(), /one\.c<\/file>.*buffer_modified/);
	assert.doesNotMatch(context(), /two\.c/);
	const move = (action, index) => tool("navigate_walkthrough", { action, index });
	assert.match(JSON.stringify(await move("next")), /Stop 2:.*:PiWalk jump N/);
	assert.equal(await remote("vim.fn.line('.')"), "1");
	assert.equal((await move("jump")).isError, true);
	assert.equal((await move("jump", 3)).isError, false);
	assert.match(context(), /two\.c<\/file>.*third/);
	assert.equal(await remote("vim.fn.line('.')"), "3");
	await neovimTurn('vim.api.nvim_feedkeys("j","xt",false)');
	assert.match(context(), /fourth/);
	await runLua('vim.cmd("PiWalk jump 1")');
	await prompt("What changed here?", ack);
	assert.match(context(), /one\.c<\/file>.*buffer_modified/);
});

test("a failed reveal never splits and a nohidden dirty buffer stays intact", { skip: !plugin }, async (t) => {
	const { workspace, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	const path = join(workspace, "target.c");
	await writeFile(path, "line\n");
	await runLua('vim.bo.buftype="quickfix"');
	const reveal = (line) => remote(`(function() local ok=pcall(require('pi-ide.navigation').reveal,{path=${luaVal(path)},line=${line}});return tostring(ok) end)()`);
	assert.equal(await reveal(40), "false");
	assert.equal(await remote("#vim.api.nvim_list_wins()"), "1");
	await runLua('vim.bo.buftype=""; vim.o.hidden=false; dirty=vim.api.nvim_get_current_buf(); vim.api.nvim_buf_set_lines(0,0,-1,false,{"keep me"})');
	assert.equal(await reveal(1), "true");
	assert.equal(await remote("#vim.api.nvim_list_wins()"), "2");
	assert.equal(await remote("vim.api.nvim_buf_get_lines(dirty,0,1,false)[1]"), "keep me");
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
	assert.match((await start({ id: "x", title: "t", show_notes: false, stops: Array.from({ length: 101 }, () => goodStop) }, 1)).error, /Invalid walkthrough/);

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
