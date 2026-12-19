import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Walkthrough } from "../editor-tools.ts";
import { enableCards, showPosition, toggleLatestCard } from "../walkthrough-panel.ts";

const stop = (index, id = "tour") => ({
	id, title: "RX", index, total: 10, path: "/src/rx.c", line: index, note: `Note ${index}`, noteShown: true, origin: "editor",
});

function fixture(t) {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const visits = [], turns = [], chat = [];
	const statuses = [];
	const ui = { setStatus(_key, text) { statuses.push(text); }, setWidget() { throw new Error("cards replace the widget"); } };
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
	return { walk, visits, turns, chat, idle, busy, ui, statuses, start, finish, tick: () => t.mock.timers.tick(750) };
}

// Cards are the position view: a display-only entry per arrival plus a footer status.
const cardLog = [];
const cardPi = { registerEntryRenderer(_type, fn) { this.renderer = fn; }, appendEntry(_type, data) { cardLog.push(data); } };
enableCards(cardPi);
const plain = { fg: (_, text) => text, bg: (_, text) => text, bold: text => text };
const renderCard = (data, expanded = false) => cardPi.renderer({ data }, { expanded }, plain).render(60).join("\n");
const DWELL = 800;

test("commit cards use the full commit subject instead of a file/line label", t => {
	initTheme("dark", false);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const statuses = [];
	const ui = { setStatus(_k, text) { statuses.push(text); } };
	showPosition(ui, { kind: "Commit", index: 2, total: 3, path: "Preserve send/receive ordering", line: 0 }, "The full commit algorithm.");
	t.mock.timers.tick(DWELL);
	const card = cardLog.at(-1);
	assert.match(card.title, /^Commit 2\/3 · Preserve send\/receive ordering$/);
	assert.doesNotMatch(card.title, /:0/);
	assert.match(renderCard(card), /The full commit algorithm\./);
	assert.equal(statuses.at(-1), card.title);
	showPosition(ui);
});

test("peek visits are session-only; the cached card and local reader do not replay an answer in chat", async (t) => {
	initTheme("dark", false);
	const { walk, idle, visits, turns, chat, ui, tick, finish, statuses } = fixture(t);
	const tui = { terminal: { rows: 22 }, requestRender() {} };
	walk.update({ ...stop(1), origin: "pi" }, idle);
	walk.arrival();
	finish("Saved answer: " + "🚀 packet data. ".repeat(50) + "Last word");
	const before = cardLog.length;
	for (const i of [4, 3, 2, 1]) walk.update(stop(i), idle);
	tick();
	t.mock.timers.tick(DWELL);
	assert.deepEqual(visits, [1, 4, 3, 2, 1]);
	assert.deepEqual(chat, []);
	assert.deepEqual(turns, []);
	// Skimming 4 → 3 → 2 placed nothing; staying on stop 1 placed its cached card.
	assert.deepEqual(cardLog.slice(before).map(c => c.title), ["Stop 1/10 · rx.c:1"]);
	const card = cardLog.at(-1);
	assert.equal(card.summary, "Note 1");
	assert.match(card.prose, /^Saved answer[\s\S]*Last word$/);
	assert.match(renderCard(card), /Note 1[\s\S]*Ctrl\+O for more/);
	assert.match(renderCard(card, true), /Last word/);
	assert.doesNotMatch(walk.context(), /hidden reasoning/);
	let closed = false;
	ui.custom = async factory => {
		const reader = factory(tui, plain, {}, () => { closed = true; });
		for (let i = 0; i < 80; i++) reader.handleInput("j");
		assert.match(reader.render(36).join("\n"), /Last word/);
		reader.handleInput("q");
	};
	await walk.showCached(idle);
	assert.ok(closed);
	walk.onUserInput();
	assert.equal(statuses.at(-1), undefined, "typing clears the position status");
	assert.match(walk.context(), /Saved answer/);
	walk.update(stop(1, "replacement"), idle);
	t.mock.timers.tick(DWELL);
	assert.ok(!cardLog.slice(before + 1).some(c => /Saved answer/.test(c.prose ?? "")), "a replacement tour does not reuse old answers");
	assert.doesNotMatch(walk.context(), /Saved answer/);
	walk.update({ ...stop(2, "replacement"), noteShown: false }, idle);
	assert.equal(chat.length, 1);
	assert.equal(chat[0].display, true);
	assert.match(chat[0].content, /Note 2/);
	walk.reset();
});

test("the footer status shows the position and pending state, and clears on removal", t => {
	const { ui, statuses } = fixture(t);
	const location = { ...stop(1), path: "/src/" + "長い名前".repeat(10) + ".c" };
	const before = cardLog.length;
	showPosition(ui, location, undefined, true);
	assert.match(statuses.at(-1), /^Stop 1\/10 · .* · preparing( explanation · \d+s)?$/);
	t.mock.timers.tick(2000);
	assert.equal(cardLog.length, before, "no card until content is ready");
	showPosition(ui, location, "Ready now.");
	assert.match(statuses.at(-1), /^Stop 1\/10 · [^·]*$/);
	showPosition(ui, location, undefined, true);
	showPosition(ui);
	t.mock.timers.tick(2000);
	assert.equal(statuses.at(-1), undefined);
	assert.equal(cardLog.length, before, "removal cancels a pending card");
});

for (const move of [false, true]) {
	test(`prefetch places the first card without a revisit and respects early navigation (move=${move})`, async t => {
		initTheme("dark", false);
		const { walk, idle, ui, turns, chat, tick, statuses } = fixture(t);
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
		const before = cardLog.length;
		walk.update({ ...stops[0], origin: "pi" }, ctx);
		walk.startPrefetch("tour", "RX", stops, ctx, () => false);
		const result = walk.arrival({ id: "tour", stop: stops[0], total: 2 });
		assert.equal(result.terminate, true);
		assert.doesNotMatch(result.content[0].text, /Explain this stop now/);
		assert.match(statuses.at(-1), /^Stop 1\/2 .* · preparing( explanation · \d+s)?$/);
		assert.equal(jobs.size, 0);
		walk.onAgentSettled(false, ctx);
		assert.deepEqual([...jobs.keys()], [1, 2]);
		if (move) {
			walk.update(stops[1], ctx);
			assert.match(statuses.at(-1), /^Stop 2\/2 .* · preparing( explanation · \d+s)?$/);
			tick();
		} else {
			walk.update({ ...stops[0], change: "visibility", peekVisible: false }, ctx);
			tick();
			walk.update({ ...stops[0], change: "visibility", peekVisible: true }, ctx);
			assert.match(statuses.at(-1), /^Stop 1\/2 .* · preparing( explanation · \d+s)?$/);
		}
		jobs.get(1)();
		await drain();
		t.mock.timers.tick(DWELL);
		if (move) assert.equal(cardLog.length, before, "an answer for a stop you left places nothing");
		else {
			assert.deepEqual(cardLog.slice(before).map(c => [c.title, c.prose]), [["Stop 1/2 · rx.c:1", "Answer 1"]]);
			assert.match(walk.context(), /Answer 1/);
		}
		jobs.get(2)();
		await drain();
		t.mock.timers.tick(DWELL);
		assert.equal(cardLog.at(-1).prose, move ? "Answer 2" : "Answer 1");
		assert.equal(cardLog.length - before, 1, "one card per arrival");
		assert.equal(turns.length + chat.length, 0);
		walk.reset();
	});
}

test("prefetch falls back to the first chat explanation when the editor cannot show the note", t => {
	const { walk, idle } = fixture(t);
	const first = { ...stop(1), origin: "pi", noteShown: false };
	const before = cardLog.length;
	walk.update(first, idle);
	walk.startPrefetch("tour", "RX", [first], { ...idle, model: {} }, () => false);
	const result = walk.arrival({ id: "tour", stop: first, total: 1 });
	assert.equal(result.terminate, undefined);
	assert.match(result.content[0].text, /Explain this stop now/);
	t.mock.timers.tick(DWELL);
	assert.equal(cardLog.length, before);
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

test("explanation cards: placed after a short dwell, once per arrival, collapsed to the note with Ctrl+O for more", async t => {
	initTheme("dark", false);
	// Clear state left by earlier tests before mocking timers: Node's timer mock
	// mis-handles clearing a timer created under a previous test's mock.
	showPosition({ setStatus() {} });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { enableCards, flushCard, latestCard } = await import("../walkthrough-panel.ts");
	const entries = [];
	const pi = { registerEntryRenderer(_type, fn) { this.renderer = fn; }, appendEntry(type, data) { entries.push({ type, data }); } };
	enableCards(pi);
	const statuses = [];
	const ui = { setStatus(_k, text) { statuses.push(text); }, setWidget() { throw new Error("cards replace the widget"); } };
	const at = (index, note) => ({ index, total: 5, path: "/src/search.js", line: index * 4, note });
	// Content not ready yet: only the footer status, no card.
	showPosition(ui, at(1, "Counter note."), undefined, true);
	t.mock.timers.tick(2000);
	assert.equal(entries.length, 0);
	assert.match(statuses.at(-1), /Stop 1\/5 · search\.js:4 · preparing/);
	// Ready: placed after the dwell, collapsed to the editor's note.
	showPosition(ui, at(1, "Counter note."), "Full explanation of the counter.");
	assert.equal(entries.length, 0);
	t.mock.timers.tick(800);
	assert.equal(entries.length, 1);
	const { serial, ...card } = entries[0].data;
	assert.deepEqual(card, { title: "Stop 1/5 · search.js:4", summary: "Counter note.", prose: "Full explanation of the counter." });
	assert.match(serial, /^\d+-[0-9a-z]+-\d+$/, "process-unique serial");
	assert.equal(latestCard().prose, "Full explanation of the counter.");
	const theme = { fg: (_, text) => text, bg: (_, text) => text, bold: text => text };
	const collapsed = pi.renderer({ data: entries[0].data }, { expanded: false }, theme).render(60).join("\n");
	assert.match(collapsed, /Stop 1\/5 · search\.js:4[\s\S]*Counter note\.[\s\S]*Ctrl\+O for more/);
	assert.doesNotMatch(collapsed, /Full explanation/);
	const expanded = pi.renderer({ data: entries[0].data }, { expanded: true }, theme).render(60).join("\n");
	assert.match(expanded, /Counter note\.[\s\S]*Full explanation of the counter\./);
	assert.match(expanded, /Counter note\.\s*\n\s*\n\s*Full explanation/, "a blank line separates the note from the explanation");
	assert.doesNotMatch(expanded, /Ctrl\+O/);
	// Re-arriving where the latest card is places nothing.
	showPosition(ui, at(1, "Counter note."), "Full explanation of the counter.");
	t.mock.timers.tick(2000);
	assert.equal(entries.length, 1);
	// Skimming: only the stop you stay on gets a card.
	showPosition(ui, at(2, "Entry note."), "Entry explanation.");
	t.mock.timers.tick(300);
	showPosition(ui, at(3, "Cancel note."), "Cancel explanation.");
	t.mock.timers.tick(300);
	showPosition(ui, at(4, "Error note."), "Error explanation.");
	t.mock.timers.tick(800);
	assert.deepEqual(entries.map(e => e.data.summary), ["Counter note.", "Error note."]);
	// Ctrl+O is global, but only the latest card expands; older ones stay at their note.
	const older = pi.renderer({ data: entries[0].data }, { expanded: true }, theme).render(60).join("\n");
	assert.match(older, /Counter note\./);
	assert.doesNotMatch(older, /Full explanation|Ctrl\+O/);
	const newest = pi.renderer({ data: entries[1].data }, { expanded: true }, theme).render(60).join("\n");
	assert.match(newest, /Error note\.[\s\S]*Error explanation\./);
	// A card restored from an earlier session never counts as the latest.
	assert.doesNotMatch(pi.renderer({ data: { ...entries[1].data, serial: "old-1" } }, { expanded: true }, theme).render(60).join("\n"), /Error explanation/);
	// Coming back after other cards places a fresh preview at the bottom.
	showPosition(ui, at(1, "Counter note."), "Full explanation of the counter.");
	// A question before the dwell flushes the card so it sits above the question.
	flushCard();
	assert.deepEqual(entries.map(e => e.data.summary), ["Counter note.", "Error note.", "Counter note."]);
	// A commit overview has no editor note: its preview is the first paragraph.
	showPosition(ui, { kind: "Commit", index: 2, total: 3, path: "Cancel superseded requests", line: 0 }, "First paragraph here.\n\nSecond paragraph.");
	t.mock.timers.tick(800);
	const overview = pi.renderer({ data: entries.at(-1).data }, { expanded: false }, theme).render(60).join("\n");
	assert.match(overview, /Commit 2\/3 · Cancel superseded requests[\s\S]*First paragraph here\.[\s\S]*Ctrl\+O for more/);
	assert.doesNotMatch(overview, /Second paragraph/);
	showPosition(ui);
	assert.equal(statuses.at(-1), undefined);
	assert.equal(latestCard(), undefined);
});

test("a collapsed card previews the first real paragraph, skipping leading Markdown headings", t => {
	initTheme("dark", false);
	const prose = "## Purpose and scope\n\nCommit `f7367e9` refactors the expected IPsec key count.\n\n## Algorithm\n\nIt counts ingress separately.";
	const collapsed = renderCard({ title: "Commit 1/4 · ipsec", prose, serial: undefined });
	assert.match(collapsed, /refactors the expected IPsec key count/);
	assert.doesNotMatch(collapsed, /Purpose and scope/);
	assert.doesNotMatch(collapsed, /counts ingress separately/, "only the first paragraph");
	// A heading on the paragraph's first line is dropped too; text-only prose is unchanged.
	assert.match(renderCard({ title: "T", prose: "### Goal\nKeep totals stable.\n\nMore." }), /Keep totals stable\./);
	assert.match(renderCard({ title: "T", prose: "Plain first.\n\nSecond." }), /Plain first\./);
});

test("the editor's explanation key flips only the latest card, independently of Pi's Ctrl+O, and redraws", t => {
	initTheme("dark", false);
	enableCards(cardPi);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const statuses = [];
	const ui = { setStatus(_k, text) { statuses.push(text); } };
	assert.equal(toggleLatestCard(ui), false, "no card yet");
	showPosition(ui, { kind: "Commit", index: 1, total: 2, path: "First", line: 0 }, "First explanation.\n\nMore detail one.");
	t.mock.timers.tick(DWELL);
	const older = cardLog.at(-1);
	showPosition(ui, { kind: "Commit", index: 2, total: 2, path: "Second", line: 0 }, "Second explanation.\n\nMore detail two.");
	t.mock.timers.tick(DWELL);
	const latest = cardLog.at(-1);
	assert.doesNotMatch(renderCard(latest), /More detail two/);
	const before = statuses.length;
	assert.equal(toggleLatestCard(ui), true);
	assert.ok(statuses.length > before, "a status write makes Pi redraw");
	assert.equal(statuses.at(-1), latest.title, "the status itself is unchanged");
	assert.match(renderCard(latest), /More detail two/, "expanded without Ctrl+O");
	assert.doesNotMatch(renderCard(older, true), /More detail one/, "older cards never expand");
	assert.doesNotMatch(renderCard(latest, true), /More detail two/, "with Pi's Ctrl+O on, the key collapses it instead");
	toggleLatestCard(ui);
	assert.doesNotMatch(renderCard(latest), /More detail two/);
	showPosition(ui);
});

test("walkthrough prefetch uses generous limits, a failed stop does not stop the tour, and visiting it retries", async t => {
	initTheme("dark", false);
	const { walk, idle, statuses, tick } = fixture(t);
	const stops = [1, 2, 3].map(index => ({ ...stop(index), total: 3 }));
	const calls = [];
	const ctx = { ...idle, model: {}, modelRegistry: {
		streamSimple(_, prompt, options) {
			const { index } = JSON.parse(prompt.messages[0].content);
			calls.push({ index, options });
			const { promise, resolve } = Promise.withResolvers();
			const attempt = calls.filter(c => c.index === index).length;
			// Stop 1 fails once (provider error), every other request succeeds.
			resolve(index === 1 && attempt === 1 ? { stopReason: "error", errorMessage: "Bedrock proxy unavailable", content: [] }
				: { stopReason: "stop", content: [{ type: "text", text: `Answer ${index}` }] });
			return { result: () => promise };
		},
	} };
	walk.update({ ...stops[0], origin: "pi" }, ctx);
	walk.startPrefetch("tour", "RX", stops, ctx, () => false);
	walk.arrival({ id: "tour", stop: stops[0], total: 3 });
	walk.onAgentSettled(false, ctx);
	for (let i = 0; i < 5; i++) await drain();
	assert.equal(calls[0].options.maxTokens, 4096);
	assert.deepEqual(calls.map(c => c.index).sort(), [1, 2, 3], "the queue continued past the failure");
	assert.match(statuses.at(-1), /^Stop 1\/3 .* · failed: Bedrock proxy unavailable · move or :PiWalkExplain to retry$/);
	// Moving away and back retries the failed stop.
	walk.update(stops[1], ctx); tick();
	walk.update(stops[0], ctx); tick();
	for (let i = 0; i < 5; i++) await drain();
	assert.equal(calls.filter(c => c.index === 1).length, 2, "visiting retried it");
	assert.equal(walk.context().includes("Answer 1"), true);
	walk.reset();
});

test("a prefetched explanation for the current stop survives unrelated revision bumps", async t => {
	initTheme("dark", false);
	enableCards(cardPi);
	const { walk, idle } = fixture(t);
	const stops = [1, 2].map(index => ({ ...stop(index), total: 2 }));
	let release;
	const ctx = { ...idle, model: {}, modelRegistry: { streamSimple(_, prompt) {
		const { index } = JSON.parse(prompt.messages[0].content);
		const { promise, resolve } = Promise.withResolvers();
		if (index === 1) release = () => resolve({ stopReason: "stop", content: [{ type: "text", text: "Answer 1" }] });
		return { result: () => promise };
	} } };
	walk.update({ ...stops[0], origin: "pi" }, ctx);
	walk.startPrefetch("tour", "RX", stops, ctx, () => false);
	walk.arrival({ id: "tour", stop: stops[0], total: 2 });
	walk.onAgentSettled(false, ctx);
	// The peek is hidden and shown again: two revision bumps on the same stop.
	walk.update({ ...stops[0], change: "visibility", peekVisible: false, revision: 2 }, ctx);
	walk.update({ ...stops[0], change: "visibility", peekVisible: true, revision: 3 }, ctx);
	const before = cardLog.length;
	for (let i = 0; i < 5 && !release; i++) await drain();
	release();
	for (let i = 0; i < 5; i++) await drain();
	t.mock.timers.tick(DWELL);
	assert.match(walk.context() ?? "", /Answer 1/, "kept by stop identity, not revision");
	assert.ok(cardLog.slice(before).some(c => c.prose === "Answer 1"), "and shown as the current card");
	walk.reset();
});
