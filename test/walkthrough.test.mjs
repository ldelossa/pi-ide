import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Walkthrough } from "../editor-tools.ts";
import { showPosition } from "../walkthrough-panel.ts";

const stop = (index, id = "tour") => ({
	id, title: "RX", index, total: 10, path: "/src/rx.c", line: index, note: `Note ${index}`, noteShown: true, origin: "editor",
});

function fixture(t) {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const visits = [], turns = [], chat = [];
	const ui = { setWidget(key, widget) { this.widget = widget; } };
	const walk = new Walkthrough({
		appendEntry(type, data) {
			assert.equal(type, "pi-ide.walkthrough-note");
			visits.push(data.index);
		},
		sendMessage(message, opts) { (opts.triggerTurn ? turns : chat).push(message); },
	});
	const idle = { isIdle: () => true, hasPendingMessages: () => false, hasUI: true, ui };
	const controller = new AbortController();
	const busy = { ...idle, isIdle: () => false, signal: controller.signal, abort: () => controller.abort() };
	const start = () => walk.onMessageStart({ message: { role: "custom", ...turns.at(-1) } }, busy);
	const finish = (text, aborted = false) => {
		walk.onAgentEnd({ messages: [{ role: "assistant", stopReason: aborted ? "aborted" : "stop", content: [
			{ type: "thinking", thinking: "hidden reasoning" }, { type: "text", text },
		] }] }, idle);
		walk.onAgentSettled(aborted, idle);
	};
	return { walk, visits, turns, chat, idle, busy, ui, start, finish, tick: () => t.mock.timers.tick(750) };
}

test("commit explanation panels use the full commit subject instead of a file/line label", () => {
	initTheme("dark", false);
	const ui = { setWidget(_key, widget) { this.widget = widget; } };
	showPosition(ui, { kind: "Commit", index: 2, total: 3, path: "Preserve send/receive ordering", line: 0 }, "The full commit algorithm.");
	const view = ui.widget({ terminal: { rows: 30 }, requestRender() {} }, { fg: (_key, text) => text, bold: text => text });
	const lines = view.render(100);
	assert.match(lines[0], /Commit 2\/3.*Preserve send\/receive ordering/);
	assert.doesNotMatch(lines[0], /:0/);
	view.dispose();
});

test("peek visits are session-only; the cached panel and local reader do not replay an answer in chat", async (t) => {
	initTheme("dark", false);
	const { walk, idle, visits, turns, chat, ui, tick, finish } = fixture(t);
	const tui = { terminal: { rows: 22 }, requestRender() {} };
	const theme = { fg: (_, text) => text, bold: (text) => text };
	const render = () => ui.widget(tui, theme).render(36);
	walk.update({ ...stop(1), origin: "pi" }, idle);
	walk.arrival();
	finish("Saved answer: " + "🚀 packet data. ".repeat(50) + "Last word");
	for (const i of [4, 3, 2, 1]) walk.update(stop(i), idle);
	tick();
	assert.deepEqual(visits, [1, 4, 3, 2, 1]);
	assert.deepEqual(chat, []);
	assert.deepEqual(turns, []);
	const panel = render();
	assert.match(panel.join("\n"), /cached.*\n.*Saved answer/);
	assert.match(panel.at(-1), /ide-answer/);
	assert.ok(panel.length > 8 && panel.length <= 11 && panel.every(line => visibleWidth(line) <= 36));
	assert.ok(panel.every(line => line.startsWith("│ ")));
	tui.terminal.rows = 55;
	assert.match(render().join("\n"), /Last word/);
	assert.doesNotMatch(render().join("\n"), /ide-answer/);
	tui.terminal.rows = 22;
	assert.doesNotMatch(walk.context(), /hidden reasoning/);
	let closed = false;
	ui.custom = async factory => {
		const reader = factory(tui, theme, {}, () => { closed = true; });
		for (let i = 0; i < 80; i++) reader.handleInput("j");
		assert.match(reader.render(36).join("\n"), /Last word/);
		reader.handleInput("q");
	};
	await walk.showCached(idle);
	assert.ok(closed);
	walk.onUserInput();
	assert.equal(ui.widget, undefined);
	assert.match(walk.context(), /Saved answer/);
	walk.update(stop(1, "replacement"), idle);
	assert.doesNotMatch(render().join("\n"), /cached|Saved answer/);
	assert.doesNotMatch(walk.context(), /Saved answer/);
	walk.update({ ...stop(2, "replacement"), noteShown: false }, idle);
	assert.equal(ui.widget, undefined);
	assert.equal(chat.length, 1);
	assert.equal(chat[0].display, true);
	assert.match(chat[0].content, /Note 2/);
	walk.reset();
});

function mountPanel(ui) {
	let widget;
	const tui = { terminal: { rows: 30 }, renders: 0, requestRender() { this.renders++; } };
	const theme = { fg: (_, text) => text, bold: text => text };
	ui.setWidget = (_, factory) => {
		widget?.dispose();
		widget = factory?.(tui, theme);
	};
	return { tui, panel: (width = 80) => widget?.render(width).join("\n") };
}

test("the spinner takes one rail cell, preserves the status and stops on replacement or removal", t => {
	const { ui } = fixture(t);
	const { tui, panel } = mountPanel(ui);
	const location = { ...stop(1), path: "/src/" + "長い名前".repeat(10) + ".c" };
	showPosition(ui, location, undefined, true);
	assert.match(panel(40), /^⠋ Stop 1\/10 .* · Generating$/);
	for (let i = 0; i < 10; i++) {
		const before = panel();
		for (const width of [0, 1, 2, 3, 16, 32, 40, 80]) {
			assert.ok(visibleWidth(panel(width)) <= width);
			assert.doesNotMatch(panel(width), /\n/);
		}
		t.mock.timers.tick(100);
		assert.notEqual(panel()[0], before[0]);
		assert.equal(panel().slice(1), before.slice(1));
	}
	assert.equal(tui.renders, 10);
	showPosition(ui, location);
	assert.match(panel(), /^│ Stop/);
	t.mock.timers.tick(500);
	assert.equal(tui.renders, 10);
	showPosition(ui, location, undefined, true);
	showPosition(ui);
	t.mock.timers.tick(500);
	assert.equal(tui.renders, 10);
});

for (const move of [false, true]) {
	test(`prefetch fills the first panel without a revisit and respects early navigation (move=${move})`, async t => {
		initTheme("dark", false);
		const { walk, idle, ui, turns, chat, tick } = fixture(t);
		const stops = [1, 2].map(index => ({ ...stop(index), total: 2 }));
		const jobs = new Map();
		const ctx = { ...idle, model: {}, modelRegistry: {
			streamSimple(_, prompt) {
				const { index } = JSON.parse(prompt.messages[0].content);
				const { promise, resolve } = Promise.withResolvers();
				jobs.set(index, () => resolve({ stopReason: "stop", content: [{ type: "text", text: `Answer ${index}` }] }));
				return { result: () => promise };
			},
		} };
		const { tui, panel } = mountPanel(ui);
		walk.update({ ...stops[0], origin: "pi" }, ctx);
		walk.startPrefetch("tour", "RX", stops, ctx, () => false);
		const result = walk.arrival({ id: "tour", stop: stops[0], total: 2 });
		assert.equal(result.terminate, true);
		assert.doesNotMatch(result.content[0].text, /Explain this stop now/);
		assert.match(panel(), /^⠋ Stop 1\/2 .* · Generating$/);
		assert.equal(jobs.size, 0);
		walk.onAgentSettled(false, ctx);
		assert.deepEqual([...jobs.keys()], [1, 2]);
		if (move) {
			walk.update(stops[1], ctx);
			assert.match(panel(), /^⠋ Stop 2\/2 .*Generating/);
			tick();
		} else {
			walk.update({ ...stops[0], change: "visibility", peekVisible: false }, ctx);
			tick();
			assert.equal(tui.renders, 0);
			assert.equal(panel(), undefined);
			walk.update({ ...stops[0], change: "visibility", peekVisible: true }, ctx);
			t.mock.timers.tick(100);
			assert.match(panel(), /^⠙ Stop 1\/2 .*Generating/);
		}
		jobs.get(1)();
		await drain();
		if (move) {
			assert.match(panel(), /Stop 2\/2 .*Generating/);
			assert.doesNotMatch(panel(), /Answer 1/);
		} else {
			assert.match(panel(), /Stop 1\/2 .*cached\n│ Answer 1/);
			assert.match(walk.context(), /Answer 1/);
		}
		jobs.get(2)();
		await drain();
		assert.match(panel(), move ? /Answer 2/ : /Answer 1/);
		assert.match(panel(), /^│ Stop .*cached/);
		const renders = tui.renders;
		tick();
		assert.equal(tui.renders, renders);
		assert.equal(turns.length + chat.length, 0);
		walk.reset();
	});
}

test("prefetch falls back to the first chat explanation when the editor cannot show the note", t => {
	const { walk, idle, ui } = fixture(t);
	const first = { ...stop(1), origin: "pi", noteShown: false };
	walk.update(first, idle);
	walk.startPrefetch("tour", "RX", [first], { ...idle, model: {} }, () => false);
	const result = walk.arrival({ id: "tour", stop: first, total: 1 });
	assert.equal(result.terminate, undefined);
	assert.match(result.content[0].text, /Explain this stop now/);
	assert.equal(ui.widget, undefined);
	walk.reset();
});

test("cancellation requires the same verified automatic run and no user or queued work", (t) => {
	const { walk, idle, busy, turns, tick, start } = fixture(t);
	walk.update(stop(1), idle);
	tick();
	walk.onMessageStart({ message: { role: "custom", ...turns[0], details: { requestId: "other" } } }, busy);
	walk.update(stop(2), busy);
	assert.equal(busy.signal.aborted, false);
	walk.update(stop(1), busy);
	start();
	walk.update(stop(2), { ...busy, signal: new AbortController().signal });
	walk.update(stop(3), { ...busy, hasPendingMessages: () => true });
	walk.onMessageStart({ message: { role: "user" } }, busy);
	walk.update(stop(4), busy);
	assert.equal(busy.signal.aborted, false);
	walk.onAgentSettled(false, idle);
	walk.explain(stop(4), idle);
	start();
	walk.update(stop(5), busy);
	assert.equal(busy.signal.aborted, false); // explicit PiWalkExplain
	walk.reset();
});

test("moving back during cancellation retries the uncached target, never the partial reply", (t) => {
	const { walk, idle, busy, turns, tick, start, finish } = fixture(t);
	walk.update(stop(2), idle);
	tick();
	walk.update(stop(3), busy); // movement while before_agent_start is running
	start();
	assert.equal(busy.signal.aborted, true);
	walk.update(stop(2), busy);
	tick();
	assert.equal(turns.length, 1);
	finish("Incomplete reply", true);
	assert.deepEqual(turns.map(m => m.details.index), [2, 2]);
	assert.notEqual(turns[0].details.requestId, turns[1].details.requestId);
	assert.doesNotMatch(walk.context(), /Incomplete/);
	finish("Finished reply");
	assert.match(walk.context(), /Finished reply/);
});
