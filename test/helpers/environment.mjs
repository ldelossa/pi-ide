import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { IdeClient } from "../../client.ts";
import { startModel } from "./model-fixture.mjs";

const exec = promisify(execFile);
const plugin = process.env.PI_IDE_NVIM_DIR;
const legacy = process.env.PI_IDE_LEGACY_NVIM_DIR;
const extension = fileURLToPath(new URL("../../index.ts", import.meta.url));
const nvimBin = process.env.NVIM_BIN || "nvim";
const piBin = process.env.PI_BIN || "pi-bolt";

async function setup(t, pluginDir, settings, { piArgs = [], editorOnly = false } = {}) {
	// Match canonical child-process cwd paths even when TMPDIR contains symlinked components.
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-ide-test-")));
	const workspace = join(root, "workspace");
	const agentDir = join(root, "agent");
	const lockDir = join(root, "locks");
	const socket = join(root, "nvim.sock");
	await Promise.all([mkdir(workspace), mkdir(agentDir), mkdir(lockDir)]);
	// Review and walkthrough prefetching are on by default; most tests script
	// exact model calls, so both are off unless a test opts in.
	const ide = { reviewPrefetch: false, walkthroughPrefetch: 0, ...(settings?.["pi-ide"] ?? {}) };
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ ...(settings ?? {}), "pi-ide": ide }));
	const env = { ...process.env, PI_IDE_LOCK_DIR: lockDir, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_IDE_STATE_DIR: join(root, "state") };
	delete env.NVIM;
	const nvim = spawn(nvimBin, ["--headless", "-u", "NONE", "-i", "NONE", "--listen", socket,
		"--cmd", `let &runtimepath = ${JSON.stringify(resolve(pluginDir))} . ',' . &runtimepath`,
		"+runtime plugin/pi-ide.lua",
		"+lua require('pi-ide').start(); assert(require('pi-ide').state.running); io.stdout:write('READY\\n'); io.stdout:flush()",
	], { cwd: workspace, env });
	let nvimStderr = "";
	nvim.stderr.on("data", (data) => { nvimStderr += data; });
	const remote = async (lua) => {
		const { stdout, stderr } = await exec(nvimBin, ["--server", socket, "--remote-expr", `luaeval(${JSON.stringify(lua)})`], { timeout: 10000 });
		return (stdout || stderr).trim();
	};
	const runLua = (lua) => remote(`(function() ${lua}; return 'ok' end)()`);
	let pi;
	t.after(async () => {
		if (pi && pi.exitCode === null && pi.signalCode === null) {
			pi.kill();
			await once(pi, "exit");
		}
		if (nvim.exitCode === null && nvim.signalCode === null) {
			nvim.kill();
			await once(nvim, "exit");
		}
		await rm(root, { recursive: true, force: true });
	});
	const ready = await Promise.race([
		once(createInterface({ input: nvim.stdout }), "line").then(([line]) => line),
		once(nvim, "exit").then(() => nvimStderr),
	]);
	assert.equal(ready, "READY");

	if (editorOnly) return { workspace, lockDir, remote, runLua, root, socket, env, nvim };
	const model = await startModel(t);
	const { server, requests, replies } = model;
	await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { "review-test": {
		api: "openai-completions", apiKey: "local-fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: "fixture" }],
	} } }));
	pi = spawn(piBin, ["--mode", "rpc", "--provider", "review-test", "--model", "fixture", "--agent-dir", agentDir,
		"--no-session", "--no-context-files", "--no-extensions", "--no-approve", "-e", extension,
		...piArgs,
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
				reject(model.error ?? new Error(`Pi timed out. stderr: ${piStderr}\nNeovim: ${nvimStderr}\n${JSON.stringify(records.slice(start)).slice(-7000)}`));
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
		if (model.error) throw model.error;
		assert.equal(replies.length, 0, JSON.stringify(records.slice(start)));
		return records.slice(start);
	}
	const notification = (substring) => waitFor((r) => r.type === "extension_ui_request" && r.method === "notify" && r.message?.includes(substring));
	const status = (pattern) => waitFor((r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusKey === "pi-ide.position" && pattern.test(r.statusText ?? ""));
	const statuses = () => records.filter((r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusKey === "pi-ide.position").map((r) => r.statusText);
	const handledDialogs = new Set();
	const takeDialog = async (method = "select") => {
		const dialog = await waitFor((r) => r.type === "extension_ui_request" && r.method === method && !handledDialogs.has(r.id));
		handledDialogs.add(dialog.id);
		const answer = (value) => {
			if (method === "select") assert.ok(dialog.options.includes(value));
			pi.stdin.write(JSON.stringify({ type: "extension_ui_response", id: dialog.id, ...(method === "confirm" ? { confirmed: value } : { value }) }) + "\n");
		};
		answer.options = dialog.options;
		answer.message = dialog.message;
		return answer;
	};
	const write = (path, content) => ({ tool: "write", args: { path, content } });
	const edit = (path, oldText, newText) => ({ tool: "edit", args: { path, edits: [{ oldText, newText }] } });
	const toolResult = (records, type = "tool_execution_end") => records.find((r) => r.type === type);
	async function command(message) {
		const id = String(++sequence);
		pi.stdin.write(JSON.stringify({ type: "prompt", id, message }) + "\n");
		const response = await waitFor((r) => r.type === "response" && r.id === id);
		assert.ok(response.success, JSON.stringify(response));
	}
	async function messages() {
		const id = String(++sequence);
		pi.stdin.write(JSON.stringify({ type: "get_messages", id }) + "\n");
		const response = await waitFor((r) => r.type === "response" && r.id === id);
		assert.equal(response.success, true);
		return response.data.messages;
	}
	async function neovimTurn(lua, reply = ack, ...following) {
		let start = records.length;
		replies.push(reply, ...following);
		await runLua(lua);
		for (let i = 0; i <= following.length; i++) {
			const settled = await waitFor((r) => r.type === "agent_settled", start);
			start = records.indexOf(settled, start) + 1;
		}
		if (model.error) throw model.error;
	}
	return { workspace, lockDir, remote, runLua, prompt, notification, status, statuses, takeDialog, write, edit, toolResult, messages, pi, requests, command, neovimTurn, background: model.background };
}

const tabs = "#vim.api.nvim_list_tabpages()";
const draftBuf = "vim.api.nvim_get_current_buf()";
const draftLine = "(vim.api.nvim_buf_get_lines(0, 0, 1, false))[1]";
const ack = { text: "Finished responding while review is open." };
const invoke = (tool, args) => ({ tool, args });

// Serialize a plain JS value (string/number/boolean/array/object) as a Lua literal.
const luaVal = (value) => {
	if (value === null || value === undefined) return "vim.NIL";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") return String(value);
	if (typeof value === "string") return JSON.stringify(value);
	if (Array.isArray(value)) return `{ ${value.map(luaVal).join(", ")} }`;
	if (typeof value === "object") return `{ ${Object.entries(value).map(([k, v]) => `[${JSON.stringify(k)}] = ${luaVal(v)}`).join(", ")} }`;
	throw new Error(`Cannot serialize ${value}`);
};

const which = async (binary) => { try { return (await exec("which", [binary])).stdout.trim(); } catch { return null; } };

async function connectIde(t, lockDir) {
	const [lock] = await readdir(lockDir);
	const lockfile = JSON.parse(await readFile(join(lockDir, lock), "utf8"));
	const ide = new IdeClient({ ...lockfile, port: Number.parseInt(lock, 10) });
	t.after(() => ide.close());
	await ide.connect();
	return ide;
}

export { setup, plugin, legacy, tabs, draftBuf, draftLine, ack, invoke, luaVal, which, connectIde };
