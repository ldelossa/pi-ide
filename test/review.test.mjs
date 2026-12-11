import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { IdeClient } from "../client.ts";

const exec = promisify(execFile);
const plugin = process.env.PI_IDE_NVIM_DIR;
const legacy = process.env.PI_IDE_LEGACY_NVIM_DIR;
const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const nvimBin = process.env.NVIM_BIN || "nvim";
const piBin = process.env.PI_BIN || "pi-bolt";

async function setup(t, pluginDir) {
	const root = await mkdtemp(join(tmpdir(), "pi-ide-test-"));
	const workspace = join(root, "workspace");
	const agentDir = join(root, "agent");
	const lockDir = join(root, "locks");
	const socket = join(root, "nvim.sock");
	await Promise.all([mkdir(workspace), mkdir(agentDir), mkdir(lockDir)]);
	const env = { ...process.env, PI_IDE_LOCK_DIR: lockDir, PI_OFFLINE: "1" };
	delete env.NVIM;
	const nvim = spawn(nvimBin, ["--headless", "-u", "NONE", "-i", "NONE", "--listen", socket,
		"--cmd", `let &runtimepath = ${JSON.stringify(resolve(pluginDir))} . ',' . &runtimepath`,
		"+lua require('pi-ide').start(); assert(require('pi-ide').state.running); io.stdout:write('READY\\n'); io.stdout:flush()",
	], { cwd: workspace, env });
	let nvimStderr = "";
	nvim.stderr.on("data", (data) => { nvimStderr += data; });
	const remote = async (lua) => {
		const { stdout, stderr } = await exec(nvimBin, ["--server", socket, "--remote-expr", `luaeval(${JSON.stringify(lua)})`], { timeout: 5000 });
		return (stdout || stderr).trim();
	};
	const runLua = (lua) => remote(`(function() ${lua}; return 'ok' end)()`);
	let pi;
	let server;
	t.after(async () => {
		if (pi && pi.exitCode === null && pi.signalCode === null) {
			pi.kill();
			await once(pi, "exit");
		}
		if (nvim.exitCode === null && nvim.signalCode === null) {
			nvim.kill();
			await once(nvim, "exit");
		}
		if (server?.listening) {
			server.closeAllConnections();
			server.close();
		}
		await rm(root, { recursive: true, force: true });
	});
	const ready = await Promise.race([
		once(createInterface({ input: nvim.stdout }), "line").then(([line]) => line),
		once(nvim, "exit").then(() => nvimStderr),
	]);
	assert.equal(ready, "READY");

	const replies = [];
	const requests = [];
	let serverError;
	server = createServer(async (req, res) => {
		try {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks).toString());
			requests.push(body);
			const next = replies.shift();
			assert.ok(next, "Unexpected model request");
			if (next.sees) assert.ok(body.messages.some((m) => JSON.stringify(m).includes(next.sees)), `Missing context: ${next.sees}`);
			if (next.tool) assert.ok(body.tools.some(({ function: fn }) => fn?.name === next.tool));
			await next.before?.();
			const sequence = requests.length;
			const delta = next.tool ? {
				tool_calls: [{ index: 0, id: `call_${sequence}`, type: "function", function: { name: next.tool, arguments: JSON.stringify(next.args) } }],
			} : { content: next.text };
			const event = (delta, finish_reason) => `data: ${JSON.stringify({ id: `chatcmpl-${sequence}`, model: "fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end(event({ role: "assistant", ...delta }, null) + event({}, next.tool ? "tool_calls" : "stop") + "data: [DONE]\n\n");
		} catch (error) {
			serverError = error;
			res.writeHead(400);
			res.end(String(error));
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { "review-test": {
		api: "openai-completions", apiKey: "local-fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: "fixture" }],
	} } }));
	pi = spawn(piBin, ["--mode", "rpc", "--provider", "review-test", "--model", "fixture", "--agent-dir", agentDir,
		"--no-session", "--no-context-files", "--no-extensions", "--no-approve", "-e", extension,
	], { cwd: workspace, env });
	let piStderr = "";
	pi.stderr.on("data", (data) => { piStderr += data; });
	const records = [];
	const stream = createInterface({ input: pi.stdout });
	stream.on("line", (line) => {
		try { records.push(JSON.parse(line)); } catch { piStderr += line + "\n"; }
	});
	function waitFor(match, start = 0) {
		return new Promise((resolve, reject) => {
			function cleanup() {
				clearTimeout(timer);
				stream.off("line", check);
				pi.off("exit", exited);
			}
			function check() {
				const record = records.slice(start).find(match);
				if (record) { cleanup(); resolve(record); }
			}
			function exited() { cleanup(); reject(new Error(`Pi exited: ${piStderr}`)); }
			const timer = setTimeout(() => {
				cleanup();
				reject(serverError ?? new Error(`Pi timed out. stderr: ${piStderr}\nNeovim: ${nvimStderr}\n${JSON.stringify(records.slice(start)).slice(-7000)}`));
			}, 5500);
			stream.on("line", check);
			pi.once("exit", exited);
			check();
		});
	}
	let sequence = 0;
	async function prompt(message, ...scriptedResponses) {
		const start = records.length;
		const id = String(++sequence);
		replies.push(...scriptedResponses);
		pi.stdin.write(JSON.stringify({ type: "prompt", id, message }) + "\n");
		const response = await waitFor((r) => r.type === "response" && r.id === id, start);
		assert.ok(response.success, JSON.stringify(response));
		await waitFor((r) => r.type === "agent_settled", start);
		if (serverError) throw serverError;
		assert.equal(replies.length, 0, JSON.stringify(records.slice(start)));
		return records.slice(start);
	}
	const notification = (substring) => waitFor((r) => r.type === "extension_ui_request" && r.method === "notify" && r.message?.includes(substring));
	const handledDialogs = new Set();
	const takeDialog = async () => {
		const dialog = await waitFor((r) => r.type === "extension_ui_request" && r.method === "select" && !handledDialogs.has(r.id));
		handledDialogs.add(dialog.id);
		return (value) => {
			assert.ok(dialog.options.includes(value));
			pi.stdin.write(JSON.stringify({ type: "extension_ui_response", id: dialog.id, value }) + "\n");
		};
	};
	const write = (path, content) => ({ tool: "write", args: { path, content } });
	const edit = (path, oldText, newText) => ({ tool: "edit", args: { path, edits: [{ oldText, newText }] } });
	const toolResult = (records, type = "tool_execution_end") => records.find((r) => r.type === type);
	return { workspace, lockDir, remote, runLua, prompt, notification, takeDialog, write, edit, toolResult, pi };
}

const tabs = "#vim.api.nvim_list_tabpages()";
const draftBuf = "vim.api.nvim_get_current_buf()";
const draftLine = "(vim.api.nvim_buf_get_lines(0, 0, 1, false))[1]";
const ack = { text: "Finished responding while review is open." };

test("Pi and Neovim: chat, revise in place, accept, reject, and protect concurrent changes", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua, prompt, notification, write, edit, toolResult, pi } = await setup(t, plugin);
	const path = join(workspace, "review.txt");
	await writeFile(path, "original file with trailing bytes\n");
	const first = await prompt("Stage a change", write("review.txt", "agent draft without EOL"), ack);
	assert.equal(toolResult(first)?.isError, false);
	assert.match(JSON.stringify(toolResult(first)), /pending IDE review/);
	assert.equal(await readFile(path, "utf8"), "original file with trailing bytes\n");
	assert.equal(await remote(tabs), "2");
	const tab = await remote("vim.api.nvim_get_current_tabpage()");
	const buf = await remote(draftBuf);

	const chat = await prompt("Why did you change this?", { text: "An explanation before approval.", sees: "draftStart" });
	assert.match(JSON.stringify(chat), /An explanation before approval/);
	assert.equal(await remote(draftLine), "agent draft without EOL");
	const draftRead = await prompt("Read the draft", { tool: "read_ide_draft", args: { path: "review.txt" } }, ack);
	assert.equal(toolResult(draftRead)?.isError, false);
	assert.match(JSON.stringify(toolResult(draftRead)), /agent draft without EOL/);
	const revised = await prompt("Make it shorter", edit("review.txt", "agent draft without EOL", "short"), ack);
	assert.equal(toolResult(revised)?.isError, false);
	assert.equal(await remote("vim.api.nvim_get_current_tabpage()"), tab);
	assert.equal(await remote(draftBuf), buf);
	assert.equal(await remote(draftLine), "short");
	const switchToOriginal = "vim.api.nvim_set_current_tabpage(vim.api.nvim_list_tabpages()[1])";
	const switchToReview = `vim.api.nvim_set_current_tabpage(${tab})`;
	await runLua(`${switchToOriginal}; vim.cmd('edit review.txt'); vim.api.nvim_buf_set_lines(0, 0, 1, false, {'local unsaved change'}); ${switchToReview}; vim.cmd('write')`);
	assert.equal(await remote(tabs), "2");
	assert.equal(await readFile(path, "utf8"), "original file with trailing bytes\n");
	await runLua(`${switchToOriginal}; vim.cmd('edit!'); ${switchToReview}; vim.cmd('write')`);
	await notification(`Saved IDE review: ${path}`);
	assert.equal(await readFile(path, "utf8"), "short");

	await prompt("Propose another change", write("manual.txt", "draft\r\nsecond\r\n"), ack);
	await runLua("vim.api.nvim_buf_set_lines(0, 0, 1, false, {'manual tweak'})");
	const userChanges = await prompt("Does my unsaved edit make sense?", { text: "Yes, the manual tweak is visible.", sees: 'draftStart' });
	assert.match(JSON.stringify(userChanges), /manual tweak is visible/);
	const liveEdit = await prompt("Change another line without replacing my edit",
		{ ...edit("manual.txt", "second", "Pi revised this line"), sees: "manual tweak" }, ack);
	assert.equal(toolResult(liveEdit)?.isError, false);
	assert.equal(await remote(draftLine), "manual tweak");
	await runLua("vim.cmd('write')");
	await notification(`Saved IDE review: ${join(workspace, "manual.txt")}`);
	assert.equal(await readFile(join(workspace, "manual.txt"), "utf8"), "manual tweak\r\nPi revised this line\r\n");

	await prompt("Stage a file in a new folder", write("new/rejected.txt", "not on disk"), ack);
	await assert.rejects(readFile(join(workspace, "new", "rejected.txt")), { code: "ENOENT" });
	await runLua("vim.cmd('tabclose!')");
	await notification(`Review discarded: ${join(workspace, "new/rejected.txt")}`);
	await assert.rejects(readFile(join(workspace, "new", "rejected.txt")), { code: "ENOENT" });

	await prompt("Stage an edit for the conflict test", edit("review.txt", "short", "new proposal"), ack);
	await writeFile(path, "another process changed this\n");
	await runLua("vim.cmd('write')");
	await notification(`Could not save IDE review for ${path}`);
	assert.equal(await readFile(path, "utf8"), "another process changed this\n");

	await prompt("Stage a new file for the creation race", write("race.txt", "proposed"), ack);
	const racePath = join(workspace, "race.txt");
	await writeFile(racePath, "created by another process");
	await runLua("vim.cmd('write')");
	await notification(`Could not save IDE review for ${racePath}`);
	assert.equal(await readFile(racePath, "utf8"), "created by another process");

	await prompt("Stage a file before disconnecting", write("disconnect.txt", "unsaved"), ack);
	pi.kill();
	await once(pi, "exit");
	const closed = await remote("vim.wait(2500, function() return #vim.api.nvim_list_tabpages() == 1 end) and 'yes' or 'no'");
	assert.equal(closed, "yes");
	await assert.rejects(readFile(join(workspace, "disconnect.txt")), { code: "ENOENT" });
});

test("saving a dirty original retains the stale draft for a safe retry", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua, prompt, notification, write, edit, toolResult } = await setup(t, plugin);
	const path = join(workspace, "dirty-original.txt");
	const original = "original first line\noriginal second line\n";
	const saved = "my first line\noriginal second line\n";
	const draftRead = { tool: "read_ide_draft", args: { path: "dirty-original.txt" } };
	await writeFile(path, original);
	await prompt("Propose a change to the second line", edit("dirty-original.txt", "original second line", "Pi's second line"), ack);
	const tab = await remote("vim.api.nvim_get_current_tabpage()");
	const originalTab = "vim.api.nvim_set_current_tabpage(vim.api.nvim_list_tabpages()[1])";
	const reviewTab = `vim.api.nvim_set_current_tabpage(${tab})`;
	await runLua(`
		vim.api.nvim_buf_set_lines(0, 1, 2, false, {"my tweak to the proposal"});
		_G.review_warning = nil;
		vim.notify = function(message) _G.review_warning = message end;
		${originalTab}; vim.cmd('edit dirty-original.txt');
		vim.api.nvim_buf_set_lines(0, 0, 1, false, {'my first line'});
		${reviewTab}; vim.cmd('write')
	`);
	assert.match(await remote("_G.review_warning or ''"), /Save or discard unsaved changes/);
	assert.equal(await remote(tabs), "2");
	assert.equal(await readFile(path, "utf8"), original);

	const late = await prompt("Revise while I save the original and then accept the review",
		{ ...edit("dirty-original.txt", "original second line", "late change"), before: async () => {
			await runLua(`${originalTab}; vim.cmd('write'); ${reviewTab}`);
			assert.equal(await readFile(path, "utf8"), saved);
			assert.equal(await remote(tabs), "2");
			await runLua("vim.cmd('write')");
			const notice = await notification(`Could not save IDE review for ${path}`);
			assert.match(notice.message, /original file changed on disk.*draft was kept/);
		} },
		{ ...write("dirty-original.txt", "must not reopen"), sees: "save conflict; draft retained" },
		{ ...draftRead, sees: "reconcile the two and stage a new review" }, ack);
	const results = late.filter((record) => record.type === "tool_execution_end");
	assert.deepEqual(results.map((record) => record.isError), [true, true, false]);
	for (const blocked of results.slice(0, 2)) {
		assert.match(JSON.stringify(blocked.result), /original file changed on disk.*read_ide_draft.*Wait for the user/);
	}
	assert.match(JSON.stringify(results[2].result), /original first line.*my tweak to the proposal/);
	assert.equal(await remote(tabs), "1");
	assert.equal(await readFile(path, "utf8"), saved);

	const retry = await prompt("Retry against my saved changes",
		{ tool: "read", args: { path: "dirty-original.txt" }, sees: "save conflict; draft retained" },
		{ ...edit("dirty-original.txt", "original second line", "my tweak to the proposal"), sees: "my first line" }, ack);
	assert.deepEqual(retry.filter((record) => record.type === "tool_execution_end").map((record) => record.isError), [false, false]);
	assert.equal(await remote(tabs), "2");
	assert.equal(await readFile(path, "utf8"), saved);
	await runLua("vim.cmd('write')");
	await notification(`Saved IDE review: ${path}`);
	assert.equal(await readFile(path, "utf8"), "my first line\nmy tweak to the proposal\n");
	const completed = await prompt("Is there still a draft?", draftRead, ack);
	assert.equal(toolResult(completed)?.isError, true);
	assert.match(JSON.stringify(toolResult(completed)?.result), /No pending or recovered IDE draft/);
});

test("live draft conflicts ask for consent and late revisions cannot revive a finished review", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua, prompt, notification, takeDialog, write, edit, toolResult } = await setup(t, plugin);
	const path = join(workspace, "conflict.txt");
	const replaceLine = (text) => runLua(`vim.api.nvim_buf_set_lines(0, 0, 1, false, {${JSON.stringify(text)}})`);
	await prompt("Propose the first draft", write("conflict.txt", "original draft"), ack);
	const attempt = prompt("Revise the text", { ...edit("conflict.txt", "original draft", "Pi's revised text"),
		before: () => replaceLine("my first edit") }, ack);
	const first = await takeDialog();
	assert.equal(await remote(draftLine), "my first edit");
	await replaceLine("my second edit");
	first("Replace with Pi's revision");
	const second = await takeDialog();
	assert.equal(await remote(draftLine), "my second edit");
	second("Keep my edits");
	const kept = await attempt;
	assert.match(JSON.stringify(toolResult(kept)), /kept their draft unchanged/);
	assert.equal(await remote(draftLine), "my second edit");

	const rework = prompt("Try a narrower revision", { ...edit("conflict.txt", "second", "obsolete"),
		before: () => replaceLine("my third edit") }, { ...edit("conflict.txt", "third", "latest"), sees: "my third edit" }, ack);
	(await takeDialog())("Revise my latest draft instead");
	const revised = await rework;
	assert.ok(revised.some((r) => r.type === "tool_execution_end" && !r.isError));
	assert.equal(await remote(draftLine), "my latest edit");

	const replace = prompt("Replace it if approved", { ...write("conflict.txt", "approved overwrite"),
		before: () => replaceLine("my fourth edit") }, ack);
	(await takeDialog())("Replace with Pi's revision");
	assert.equal(toolResult(await replace)?.isError, false);
	assert.equal(await remote(draftLine), "approved overwrite");

	const save = prompt("Another revision, but I will save during the prompt", { ...write("conflict.txt", "late proposal"),
		before: () => replaceLine("my accepted text") }, ack);
	await takeDialog();
	await runLua("vim.cmd('write')");
	await notification(`Saved IDE review: ${path}`);
	assert.equal(toolResult(await save)?.isError, true);
	assert.equal(await remote(tabs), "1");
	assert.equal(await readFile(path, "utf8"), "my accepted text");

	await prompt("Open a new review for the same file", write("conflict.txt", "another draft"), ack);
	const discard = await prompt("Revise while I close the draft", { ...write("conflict.txt", "must not reopen"),
		before: async () => {
			await runLua("vim.cmd('tabclose!')");
			await notification(`Review discarded: ${path}`);
		} }, { ...ack, sees: "Recently discarded" });
	assert.equal(toolResult(discard)?.isError, true);
	assert.equal(await remote(tabs), "1");
	assert.equal(await readFile(path, "utf8"), "my accepted text");
});

test("updated Neovim still serves the blocking openDiff protocol", { skip: !plugin, timeout: 15000 }, async (t) => {
	const { workspace, lockDir, remote, runLua } = await setup(t, plugin);
	const [lock] = await readdir(lockDir);
	const lockfile = JSON.parse(await readFile(join(lockDir, lock), "utf8"));
	const ide = new IdeClient({ ...lockfile, port: Number.parseInt(lock, 10) });
	t.after(() => ide.close());
	await ide.connect();
	const path = join(workspace, "classic.txt");
	await writeFile(path, "old\n");
	let replied = false;
	const decision = ide.callTool("openDiff", { old_file_path: path, new_file_path: path,
		new_file_contents: "classic proposal\n", tab_name: "classic" }, 4500).then((result) => { replied = true; return result; });
	const opened = await remote("vim.wait(2000, function() return #vim.api.nvim_list_tabpages() == 2 end) and 'yes' or 'no'");
	assert.equal(opened, "yes");
	assert.equal(replied, false);
	await runLua("vim.cmd('write')");
	assert.deepEqual((await decision).content.map(({ text }) => text), ["FILE_SAVED", "classic proposal\n"]);
	assert.equal(await readFile(path, "utf8"), "old\n");
});

test("legacy Neovim: chat does not wait for openDiff and disk writes still require acceptance", { skip: !legacy, timeout: 20000 }, async (t) => {
	const { workspace, remote, runLua, prompt, notification, write } = await setup(t, legacy);
	const path = join(workspace, "legacy.txt");
	await writeFile(path, "original\n");
	await prompt("Stage a legacy review", write("legacy.txt", "revised\n"), ack);
	await prompt("Discuss that review", { text: "Here is the explanation.", sees: "draftStart" });
	assert.equal(await remote(tabs), "2");
	assert.equal(await readFile(path, "utf8"), "original\n");
	await runLua("vim.cmd('write')");
	await notification(`Saved IDE review: ${path}`);
	assert.equal(await readFile(path, "utf8"), "revised\n");
	await runLua("require('pi-ide').stop()");
	await notification("IDE disconnected");
	const records = await prompt("Write a file without an IDE", write("direct.txt", "normal write"), ack);
	assert.equal(records.find((r) => r.type === "tool_execution_end")?.isError, false);
	assert.equal(await readFile(join(workspace, "direct.txt"), "utf8"), "normal write");
});
