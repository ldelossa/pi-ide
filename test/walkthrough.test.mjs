import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Walkthrough } from "../editor-tools.ts";

const stop = (index, id = "tour") => ({
	id, title: "RX", index, total: 10, path: "/src/rx.c", line: index, note: `Note ${index}`, noteShown: true, origin: "editor",
});

function fixture(t) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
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
