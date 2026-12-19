import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as drain, setTimeout as delay } from "node:timers/promises";
import { WalkthroughPrefetch, excerpt } from "../walkthrough-prefetch.ts";
import { setup, plugin, ack, invoke } from "./helpers/environment.mjs";

const stops = Array.from({ length: 6 }, (_, i) => ({ path: "rx.c", line: i + 1, note: `Position ${i + 1}` }));
const reply = text => ({ stopReason: "stop", content: [{ type: "text", text }], usage: { totalTokens: 15 } });

function pool(t) {
	const calls = [], answers = new Map(), errors = [], usage = [];
	const modelRegistry = {
		streamSimple(_model, prompt, { signal }) {
			const data = JSON.parse(prompt.messages[0].content);
			assert.equal(data.savedSource, undefined);
			const { promise, resolve } = Promise.withResolvers();
			calls.push({ index: data.index, signal, resolve });
			return { result: () => promise };
		},
	};
	const worker = new WalkthroughPrefetch({
		id: "abc", title: "Tour", stops, ctx: { modelRegistry }, model: {}, pi: { appendUsage: u => usage.push(u) },
		canRead: () => false, answers, onAnswer: (i, text) => answers.set(i, text), onFailure: e => errors.push(e),
		// As in the extension: only an exhausted quota stops the queue.
		fatal: e => /usage_limit_reached|usage limit/i.test(String(e)), onStopFailure: (i, e) => errors.push(e),
	});
	t.after(() => worker.close());
	return { worker, calls, answers, errors, usage, order: () => calls.map(c => c.index) };
}

test("two slots in tour order, promote in place, drain cancellation before replacing, resume displaced work", async t => {
	const { worker, calls, order, answers, errors, usage } = pool(t);
	assert.equal(calls.length, 0);
	worker.resume();
	assert.deepEqual(order(), [1, 2]);
	worker.prioritize(2);
	assert.ok(calls.every(c => !c.signal.aborted));
	worker.prioritize(5);
	worker.prioritize(6);
	assert.equal(calls[1].signal.aborted, true);
	assert.equal(calls[0].signal.aborted, false);
	assert.deepEqual(order(), [1, 2]);
	calls[1].resolve(reply("obsolete"));
	await drain();
	assert.deepEqual(order(), [1, 2, 6]);
	assert.equal(answers.has(2), false);
	worker.prioritize(undefined);
	calls[2].resolve(reply("six"));
	await drain();
	assert.equal(answers.get(6), "six");
	assert.deepEqual(order(), [1, 2, 6, 2]);
	for (const i of [0, 3, 4, 5, 6]) {
		calls[i].resolve(reply(String(calls[i].index)));
		await drain();
	}
	assert.deepEqual(order(), [1, 2, 6, 2, 3, 4, 5]);
	assert.equal(usage.length, 7);
	assert.equal(answers.size, 6);
	assert.deepEqual(errors, []);
});

test("pause does not race manual answers; close rejects late callbacks", async t => {
	const { worker, calls, order, answers } = pool(t);
	worker.resume();
	worker.pause();
	assert.ok(calls.every(c => c.signal.aborted));
	answers.set(2, "manual answer");
	worker.resume();
	assert.equal(calls.length, 2);
	for (const c of calls) c.resolve(reply("stale answer"));
	await drain();
	assert.deepEqual(order(), [1, 2, 1, 3]);
	worker.close();
	for (const c of calls) c.resolve(reply("stale answer"));
	await drain();
	assert.deepEqual([...answers], [[2, "manual answer"]]);
	assert.equal(calls.length, 4);
});

test("an incomplete or failed request cannot fill the cache or keep spending quota", async t => {
	const { worker, calls, answers, errors } = pool(t);
	worker.resume();
	calls[0].resolve({ ...reply("partial"), stopReason: "error", errorMessage: "usage_limit_reached" });
	await drain();
	assert.match(String(errors[0]), /usage_limit_reached/);
	assert.equal(calls[1].signal.aborted, true);
	calls[1].resolve(reply("late"));
	worker.resume();
	await drain();
	assert.equal(calls.length, 2);
	assert.equal(answers.size, 0);
});

test("excerpt is bounded, workspace-local, and excludes symlinks and binary data", async t => {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-tour-")));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const read = path => excerpt(cwd, { path, line: 15 }, new AbortController().signal);
	const file = join(cwd, "rx.c");
	await writeFile(file, "🌳".repeat(350).concat("\n").repeat(50));
	const lines = (await read(file)).split("\n");
	assert.equal(lines.length, 25);
	assert.equal(lines[0], "5: " + "🌳".repeat(200));
	assert.match(lines.at(-1), /^29:/);
	await symlink(file, join(cwd, "link"));
	assert.equal(await read(join(cwd, "link")), undefined);
	assert.equal(await read(join(cwd, "../other")), undefined);
	await writeFile(file, "\0".repeat(30));
	assert.equal(await read(file), undefined);
});

const settings = { "pi-ide": { revealFile: "auto", walkthroughNotes: "editor", walkthroughPrefetch: 2 } };
const start = invoke("start_walkthrough", { title: "Network", stops });

test("prefetch needs consent even in auto mode and handles stop 1 without a chat turn", { skip: !plugin, timeout: 20000 }, async t => {
	const { workspace, requests, prompt, takeDialog, messages, runLua, background } = await setup(t, plugin, settings);
	await writeFile(join(workspace, "rx.c"), "source_marker\n".repeat(10));
	const declined = prompt("decline", start, ack);
	const deny = await takeDialog("confirm");
	assert.match(deny.message, /6 stops.*two at a time.*quota.*25 lines/);
	deny(false);
	await declined;
	assert.equal(requests.length, 2);
	const visit = prompt("private question", start);
	background.push(...stops.map(() => ({ text: "Generated answer for this stop" })));
	(await takeDialog("confirm"))(true);
	await visit;
	await t.waitFor(() => assert.equal(requests.length, 9));
	const jobs = requests.slice(3);
	assert.ok(jobs.every(j => !j.tools?.length && !JSON.stringify(j).includes("private question")));
	const payloads = jobs.map(j => {
		const content = j.messages.at(-1).content;
		return JSON.parse(typeof content === "string" ? content : content[0].text);
	});
	assert.deepEqual(payloads.map(p => p.index).sort(), [1, 2, 3, 4, 5, 6]);
	assert.ok(payloads.every(p => p.savedSource.includes("source_marker")));
	await runLua("vim.cmd('PiWalk jump 6')");
	await delay(900);
	assert.equal(requests.length, 9);
	assert.doesNotMatch(JSON.stringify(await messages()), /Generated answer|pi-ide.walkthrough-explain/);
	await prompt("How does that work?", { ...ack, sees: "Generated answer for this stop" });
	await runLua("vim.cmd('PiWalk end')");
});

test("provider quota stops both workers; cached notes and editor navigation survive", { skip: !plugin, timeout: 15000 }, async t => {
	const { workspace, requests, prompt, takeDialog, runLua, notification, background } = await setup(t, plugin, settings);
	await writeFile(join(workspace, "rx.c"), "source\n".repeat(10));
	background.push({ error: "The usage limit has been reached" }, { error: "usage_limit_reached" });
	const visit = prompt("show", start);
	(await takeDialog("confirm"))(true);
	await visit;
	await notification("Usage limit reached");
	await runLua("vim.cmd('PiWalk jump 5')");
	await delay(900);
	assert.ok(requests.length <= 3);
	await prompt("Question", { ...ack, sees: "Position 5" });
});

test("walkthrough prefetch is on by default with editor notes, and 0 turns it off", { skip: !plugin, timeout: 20000 }, async t => {
	// undefined drops the key, so the extension's default applies.
	const on = await setup(t, plugin, { "pi-ide": { walkthroughNotes: "editor", walkthroughPrefetch: undefined } });
	await writeFile(join(on.workspace, "rx.c"), "source\n".repeat(10));
	const declined = on.prompt("decline", start, ack);
	const dialog = await on.takeDialog("confirm");
	assert.match(dialog.message, /Prepare panel explanations for 6 stops.*two at a time/);
	dialog(false);
	await declined;
	const off = await setup(t, plugin, { "pi-ide": { walkthroughNotes: "editor", walkthroughPrefetch: 0 } });
	await writeFile(join(off.workspace, "rx.c"), "source\n".repeat(10));
	const second = off.prompt("decline", start, ack);
	const plain = await off.takeDialog("confirm");
	assert.doesNotMatch(plain.message, /Prepare panel explanations/);
	plain(false);
	await second;
});
