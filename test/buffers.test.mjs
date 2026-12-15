import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { input, decode } from "./helpers/contracts.mjs";
import { ack, connectIde, invoke, luaVal, plugin, setup } from "./helpers/environment.mjs";

test("live snapshots paginate, clip only at UTF-8 boundaries and never load or save files", { skip: !plugin }, async (t) => {
	const { workspace, lockDir, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	const ide = await connectIde(t, lockDir);
	const path = join(workspace, "live.txt");
	const saved = Array.from({ length: 220 }, (_, i) => `line ${i + 1}\n`).join("");
	await writeFile(path, saved);
	const name = "readEditorBuffer";
	const snapshot = async (options = {}) => decode(name, await ide.callTool(name, input(name, { path, ...options }), 2000));
	await assert.rejects(snapshot(), /No loaded ordinary editor buffer/);
	assert.equal(await remote(`vim.fn.bufloaded(${luaVal(path)})`), "0");
	await runLua(`vim.cmd.edit(${luaVal(path)})`);
	const first = await snapshot();
	assert.equal(first.modified, false);
	assert.equal(first.nextOffset, 101);
	assert.equal((await snapshot({ limit: 400 })).nextOffset, 201);
	const last = await snapshot({ offset: first.nextOffset, limit: 200 });
	assert.equal(first.text + last.text, saved);
	assert.equal(last.nextOffset, undefined);
	assert.equal(last.revision, first.revision);
	await runLua("vim.bo.eol = false");
	assert.equal((await snapshot({ offset: 220 })).text, "line 220");
	assert.notEqual((await snapshot()).revision, first.revision);
	assert.equal((await snapshot({ offset: 219, limit: 1 })).text, "line 219\n");
	assert.equal((await snapshot({ offset: 221 })).text, "");
	await runLua('vim.api.nvim_buf_set_lines(0, 0, 1, false, {string.rep("🚀", 5000)})');
	const dirty = await snapshot();
	assert.equal(dirty.modified, true);
	assert.notEqual(dirty.revision, first.revision);
	assert.equal(dirty.clippedLine, true);
	assert.equal(dirty.nextOffset, 2);
	assert.equal(dirty.text, "🚀".repeat(3999));
	const tail = await snapshot({ continuation: dirty.continuation, limit: 1 });
	assert.equal(dirty.text + tail.text, "🚀".repeat(5000) + "\n");
	assert.equal(tail.nextOffset, 2);
	assert.equal(tail.revision, dirty.revision);
	await assert.rejects(snapshot({ continuation: dirty.continuation, offset: 1 }), /Invalid or stale/);
	await runLua('vim.api.nvim_buf_set_lines(0,0,1,false,{"changed again"})');
	await assert.rejects(snapshot({ continuation: dirty.continuation }), /stale continuation/);
	assert.equal(await readFile(path, "utf8"), saved);
});

test("empty files and one blank line stay distinct; Pi can finish a clipped final line", { skip: !plugin }, async (t) => {
	const { workspace, runLua, prompt, toolResult } = await setup(t, plugin);
	const read = async (path, continuation) => {
		const records = await prompt("read", invoke("read_editor_buffer", { path, continuation }), ack);
		const result = toolResult(records);
		assert.equal(result.isError, false, JSON.stringify(result));
		const [, meta, ...text] = result.result.content[0].text.split("\n");
		return { ...JSON.parse(meta), text: text.join("\n") };
	};
	for (const [name, contents] of [["empty", ""], ["blank", "\n"], ["long", "λ".repeat(22345)]]) {
		const path = join(workspace, name);
		await writeFile(path, contents);
		await runLua("vim.cmd.edit(" + luaVal(path) + ")");
		let snapshot = await read(path);
		let text = snapshot.text;
		for (let i = 0; i < 3 && snapshot.continuation; i++) {
			snapshot = await read(path, snapshot.continuation);
			text += snapshot.text;
		}
		assert.equal(snapshot.clippedLine, false);
		assert.equal(text.length, contents.length);
		assert.equal(text, contents);
	}
});

test("line, block, reversed and UTF-8 selections arrive intact over the IDE transport", { skip: !plugin }, async (t) => {
	const { workspace, lockDir, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const ide = await connectIde(t, lockDir);
	const path = join(workspace, "visual.txt");
	await writeFile(path, "abcλdef😀\nline two\n");
	await runLua("vim.cmd.edit(" + luaVal(path) + ")");
	let latest;
	ide.onNotification = (name, event) => { if (name === "selection_changed") latest = event; };
	for (const [keys, expected] of [
		["gg0V", "abcλdef😀"], ["gg0Vj", "abcλdef😀\nline two"], ["gg0<C-v>lj", "ab\nli"],
		["gg0v3l", "abcλ"], ["gg$v2h", "ef😀"], ["gg0v7l", "abcλdef😀"],
	]) {
		await runLua("vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes(" + luaVal("<Esc>" + keys) +
			",true,false,true),'xt',false); require('pi-ide.selection').update()");
		// A round trip guarantees delivery of the preceding notification.
		await ide.callTool("readEditorBuffer", { path }, 2000);
		assert.equal(latest.text, expected, keys);
		assert.equal(ide.isConnected(), true);
	}
});
