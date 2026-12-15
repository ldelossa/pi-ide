import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Walkthrough } from "../editor-tools.ts";
import { setup, connectIde, plugin, invoke, ack } from "./helpers/environment.mjs";
import { decode, input, payload } from "./helpers/contracts.mjs";

const options = { skip: !plugin, timeout: 25000 };
const stops = [1, 2, 3].map(line => ({ path: "tour.c", line, note: `Here ${line}` }));
const idle = { isIdle: () => true, hasPendingMessages: () => false };
const snapshot = (id, revision, index) => ({ id, revision, index, total: 3, title: "Tour", path: "/tour.c", line: index,
	note: `Here ${index}`, noteShown: true, peekVisible: true, change: "visit", origin: "pi" });
const reply = (marker, state) => ({ content: [marker, ...(state ? [JSON.stringify(state)] : [])].map(text => ({ type: "text", text })) });

test("either delivery order commits once; late replies, duplicate visits and retired tours cannot rewind Pi", async () => {
	const log = [];
	const walk = new Walkthrough({ appendEntry: (_, state) => log.push([state.id, state.index]) });
	const client = { supportsInput: () => true, isConnected: () => true };
	const first = snapshot("a", 1, 1);
	client.callTool = async (_, args) => {
		assert.equal(args.expectedRevision, 0);
		return reply("WALKTHROUGH_STARTED", first);
	};
	await walk.transition(client, idle, { id: "a" }); // reply before event
	walk.update(first, idle);
	walk.approve("a", [{ path: first.path }]);
	const second = snapshot("a", 2, 2);
	client.callTool = async (_, args) => {
		assert.equal(args.id, "a");
		assert.equal(args.expectedRevision, 1);
		walk.update(second, idle);
		walk.update(first, idle);
		return reply("WALKTHROUGH_MOVED", second);
	};
	await walk.navigate(client, idle, "next", undefined, true);
	const third = snapshot("a", 3, 3);
	client.callTool = async () => {
		walk.update(third, idle);
		walk.update({ ...third, change: "visibility", revision: 4, peekVisible: false }, idle);
		return reply("WALKTHROUGH_MOVED", third);
	};
	await assert.rejects(walk.navigate(client, idle, "next"), /changed/);
	assert.match(walk.status(), /3\/3.*hidden/);
	assert.ok(walk.covers(first.path));
	client.callTool = async () => reply("WALKTHROUGH_STARTED", snapshot("b", 5, 1));
	await walk.transition(client, idle, { id: "b" });
	assert.equal(walk.covers(first.path), false);
	walk.update({ id: "a", revision: 6, ended: true }, idle);
	walk.update(third, idle);
	assert.match(walk.status(), /1\/3/);
	walk.update({ id: "b", revision: 6, ended: true }, idle);
	walk.update(snapshot("b", 5, 1), idle);
	walk.update(snapshot("invented", 7, 1), idle);
	assert.equal(walk.context(), null);
	assert.deepEqual(log, [["a", 1], ["a", 2], ["a", 3], ["b", 1]]);
});

test("no editor-initiated sessions; a lost reply reconciles once and never replays the mutation", async () => {
	const walk = new Walkthrough({ appendEntry() {} });
	walk.onNotification(snapshot("unsolicited", undefined, 1), idle);
	assert.equal(walk.context(), null);
	const actions = [];
	const client = { supportsInput: () => true, isConnected: () => true, callTool: async (tool, args) => {
		if (tool === "startWalkthrough") return reply("WALKTHROUGH_STARTED", snapshot("a", 1, 1));
		actions.push(args.action);
		if (args.action !== "status") throw new Error("IDE request timed out: tools/call");
		return reply("WALKTHROUGH_STATUS", snapshot("a", 2, 2));
	} };
	await walk.transition(client, idle, { id: "a" });
	await assert.rejects(walk.navigate(client, idle, "next"), /timed out.*2\/3/);
	assert.deepEqual(actions, ["next", "status"]);
	assert.match(walk.status(), /2\/3/);
	walk.disconnect(idle);
	assert.equal(walk.status(), undefined);
	walk.onNotification(snapshot("a", 3, 3), idle);
	assert.equal(walk.context(), null);
});

test("older editors still receive unversioned navigation without new visibility actions", async () => {
	const walk = new Walkthrough({ appendEntry() {} });
	const calls = [];
	const client = { isConnected: () => true, supportsInput: () => false, callTool: async (_, args) => {
		calls.push(JSON.parse(JSON.stringify(args)));
		return reply("WALKTHROUGH_MOVED");
	} };
	walk.update(snapshot("old", undefined, 1), idle);
	await walk.navigate(client, idle, "next", undefined, true);
	await assert.rejects(walk.navigate(client, idle, "peek"), /cannot control/);
	await assert.rejects(walk.navigate(client, idle, "dismiss"), /cannot control/);
	assert.deepEqual(calls, [{ action: "next" }]);
});

test("Neovim guards revision and owner, reports visibility without new visits and retains end across replacement", options, async t => {
	const { workspace, runLua, remote, lockDir } = await setup(t, plugin, undefined, { editorOnly: true });
	const owner = await connectIde(t, lockDir), other = await connectIde(t, lockDir);
	const path = join(workspace, "tour.c");
	await writeFile(path, "1\n2\n3\n");
	const events = [];
	owner.onNotification = (name, params) => { if (name === "walkthrough_changed") events.push(params); };
	async function call(client, name, args) {
		const [marker, json] = decode(name, await client.callTool(name, input(name, args), 2000));
		return { marker, state: json && payload("walkthrough_changed", JSON.parse(json)) };
	}
	const start = (id, expectedRevision) => call(owner, "startWalkthrough", { id, expectedRevision, title: "Tour", show_notes: true, stops: stops.map(s => ({ ...s, path })) });
	const move = (action, expectedRevision, id = "a") => call(owner, "navigateWalkthrough", { action, id, expectedRevision });
	const status = async () => (await call(owner, "navigateWalkthrough", { action: "status" })).state;
	assert.equal((await start("a", 0)).state.revision, 1);
	assert.equal((await call(other, "navigateWalkthrough", { action: "status" })).state, undefined);
	await assert.rejects(call(other, "navigateWalkthrough", { action: "end", id: "a", expectedRevision: 1 }), /No active/);
	await runLua("vim.cmd.PiWalkNext()");
	const stale = await move("next", 1);
	assert.equal(stale.marker, "WALKTHROUGH_STALE");
	assert.equal(stale.state.index, 2);
	assert.equal((await start("b", 1)).marker, "WALKTHROUGH_STALE");
	await runLua("vim.cmd.PiWalkDismiss()");
	assert.equal((await status()).peekVisible, false);
	assert.equal((await move("dismiss", 3)).state.revision, 3);
	assert.equal((await move("peek", 3)).state.revision, 4);
	assert.equal((await move("peek", 4)).state.revision, 4);
	await runLua("vim.api.nvim_win_close(0, true)");
	assert.equal((await status()).peekVisible, false);
	await runLua("vim.cmd.PiWalkPeek()");
	assert.equal((await status()).revision, 6);
	await call(owner, "revealFile", { path, line: 1 });
	assert.equal((await status()).index, 2);
	assert.equal((await status()).peekVisible, false);
	assert.equal((await start("b", 7)).state.revision, 8);
	assert.equal((await move("end", 8, "a")).marker, "WALKTHROUGH_STALE");
	assert.equal((await status()).id, "b");
	await runLua('vim.api.nvim_feedkeys("Q", "xt", false)');
	const ended = await status();
	assert.equal(ended.ended, true);
	assert.equal(ended.id, "b");
	assert.equal((await move("next", 8, "b")).marker, "WALKTHROUGH_STALE");
	assert.deepEqual(events.map(e => e.revision), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
	assert.deepEqual(events.map(e => e.change), ["visit", "visit", ...Array(5).fill("visibility"), "visit", "end"]);
	for (const event of events) payload("walkthrough_changed", event);
	assert.equal((await start("c", 9)).state.revision, 10);
	owner.close();
	await t.waitFor(async () => assert.equal(await remote("tostring(require('pi-ide.peek').is_open())"), "false"));
	assert.equal(await remote("tostring(pcall(require('pi-ide.navigation').peek))"), "false");
});

for (const driver of ["editor", "command", "model"]) {
	test(`${driver} drives every active tour transition and Pi mirrors Neovim`, options, async t => {
		const { workspace, runLua, remote, prompt, requests, command, toolResult } = await setup(t, plugin, {
			"pi-ide": { walkthroughNotes: "editor", revealFile: "auto" },
		});
		await writeFile(join(workspace, "tour.c"), "1\n2\n3\n");
		const context = () => {
			const c = requests.at(-1).messages.at(-1).content;
			const text = typeof c === "string" ? c : c.map(p => p.text).join("");
			const m = text.match(/\n(\{[^\n]+\})\n<\/ide_walkthrough>/);
			return m && JSON.parse(m[1]);
		};
		const start = async () => {
			await prompt("Begin", invoke("start_walkthrough", { title: "Tour", stops }), ack);
			assert.equal(context().index, 1);
		};
		const editor = { next: "Next", back: "Prev", jump: "Jump 3", dismiss: "Dismiss", peek: "Peek", end: "End" };
		async function check(action, index, visible) {
			const count = requests.length;
			if (driver === "model") {
				const move = invoke("navigate_walkthrough", { action, ...(action === "jump" ? { index: 3 } : {}) });
				const result = toolResult(await prompt(action, move, ack));
				assert.equal(result.isError, false, JSON.stringify(result));
			} else {
				if (driver === "command") await command("/ide-walk " + (action === "jump" ? "jump 3" : action === "back" ? "prev" : action));
				else await runLua(`vim.cmd('PiWalk${editor[action]}')`);
				assert.equal(requests.length, count);
				await prompt("Inspect current position", ack);
			}
			assert.equal(await remote("tostring(require('pi-ide.peek').is_open())"), String(visible));
			if (index === null) return assert.equal(context(), null);
			assert.equal(context().index, index, action);
			assert.equal(context().peekVisible, visible, action);
			assert.equal(await remote("vim.api.nvim_win_get_cursor(require('pi-ide.peek').source_window(vim.api.nvim_get_current_win()))[1]"), String(index));
		}
		await start();
		await check("next", 2, true);
		await check("back", 1, true);
		await check("dismiss", 1, false);
		await check("peek", 1, true);
		await check("dismiss", 1, false);
		await check("jump", 3, true);
		await check("end", null, false);
		await start();
		await check("dismiss", 1, false);
		await check("end", null, false);
	});
}

test("two workers continue through hide and reopen, but end cancels both and removes context", options, async t => {
	const { workspace, runLua, requests, prompt, takeDialog, command, background } = await setup(t, plugin, {
		"pi-ide": { walkthroughNotes: "editor", walkthroughPrefetch: 2 },
	});
	await writeFile(join(workspace, "tour.c"), "1\n2\n3\n4\n");
	const locks = Array.from({ length: 3 }, () => Promise.withResolvers());
	const closed = [];
	t.after(() => locks.forEach(lock => lock.resolve()));
	for (const [idx, lock] of locks.entries()) background.push({ text: "Cached answer", before: res => {
		res.once("close", () => { if (!res.writableEnded) closed.push(idx); });
		return lock.promise;
	} });
	const first = prompt("Start", invoke("start_walkthrough", { title: "Tour", stops: [...stops, { ...stops[0], line: 4 }] }), ack);
	(await takeDialog("confirm"))(true);
	await first;
	await t.waitFor(() => assert.equal(requests.length, 4));
	await runLua("vim.cmd.PiWalkDismiss()");
	locks[0].resolve();
	await t.waitFor(() => assert.equal(requests.length, 5));
	await command("/ide-walk peek");
	assert.deepEqual(closed, []);
	await command("/ide-walk end");
	await t.waitFor(() => assert.equal(closed.length, 2));
	await prompt("Back to normal", ack);
	const context = JSON.stringify(requests.at(-1).messages.at(-1));
	assert.doesNotMatch(context, /ide_walkthrough|Cached answer/);
	assert.match(context, /ide_connection/);
});

test("a delayed model next cannot advance again after a local jump during inference", options, async t => {
	const { workspace, runLua, prompt, toolResult, remote } = await setup(t, plugin, { "pi-ide": { revealFile: "auto", walkthroughNotes: "editor" } });
	await writeFile(join(workspace, "tour.c"), "1\n2\n3\n");
	await prompt("Start", invoke("start_walkthrough", { title: "Tour", stops }), ack);
	const turn = await prompt("Next", { ...invoke("navigate_walkthrough", { action: "next" }), before: async () => {
		await runLua("vim.cmd.PiWalkNext()");
		await wait(80);
	} }, ack);
	assert.match(JSON.stringify(toolResult(turn)), /changed since the request/);
	assert.equal(await remote("vim.api.nvim_win_get_cursor(0)[1]"), "2");
	await runLua("vim.cmd.PiWalkEnd()");
});
