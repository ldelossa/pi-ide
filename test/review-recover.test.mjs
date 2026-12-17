import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const exec = promisify(execFile);
const options = { skip: !plugin, timeout: 40000 };

// A second editor on the same workspace and state directory, as after a crash.
async function restart(t, env) {
	const socket = join(env.root, "nvim2.sock");
	const nvim = spawn(process.env.NVIM_BIN || "nvim", ["--headless", "-u", "NONE", "-i", "NONE", "--listen", socket,
		"--cmd", `let &runtimepath = ${JSON.stringify(resolve(plugin))} . ',' . &runtimepath`,
		"--cmd", "lua notes={};vim.notify=function(m) notes[#notes+1]=tostring(m) end",
		"+runtime plugin/pi-ide.lua", "+lua io.stdout:write('READY\\n'); io.stdout:flush()"], { cwd: env.workspace, env: env.env });
	t.after(() => { if (nvim.exitCode === null) nvim.kill(); });
	await new Promise(done => nvim.stdout.on("data", d => String(d).includes("READY") && done()));
	const remote = async lua => (await exec(process.env.NVIM_BIN || "nvim", ["--server", socket, "--remote-expr", `luaeval(${JSON.stringify(lua)})`])).stdout.trim();
	return { remote };
}

test("a review that dies mid-checkout leaves a record; the next editor offers a safe recover", options, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	const { git, first } = await reviewHistory(env.workspace);
	await git("switch", "-q", "topic");
	const range = await reviewRange(env.workspace, "main", "topic");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "crash", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	const record = JSON.parse(await readFile(join(env.root, "state", "review-checkout.json"), "utf8"));
	const entry = Object.values(record)[0];
	assert.equal(entry.ref, "refs/heads/topic");
	assert.deepEqual(entry.oids, range.commits.map(c => c.oid));
	await call("jump", 0, { index: 1 });
	assert.equal(await git("rev-parse", "HEAD"), first);
	// Crash: exit without any cleanup.
	await env.runLua("os.exit(1)").catch(() => {});
	if (env.nvim.exitCode === null && env.nvim.signalCode === null) await once(env.nvim, "exit");
	assert.equal(await git("rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "left detached on a review commit");
	const next = await restart(t, env);
	assert.equal(await next.remote("vim.wait(1000,function() return #notes>0 end)"), "true");
	assert.match(await next.remote("table.concat(notes,'\\n')"), /previous code review left .* at [0-9a-f]{8}\. Run :PiReview recover to restore topic/);
	// Unsafe states are refused without discarding anything.
	await exec("sh", ["-c", "echo scratch >> search.js"], { cwd: env.workspace });
	await next.remote("(function() vim.cmd('PiReview recover') end)()");
	assert.match(await next.remote("notes[#notes]"), /not clean/);
	await git("checkout", "--", "search.js");
	await next.remote("(function() vim.cmd('PiReview recover') end)()");
	assert.match(await next.remote("notes[#notes]"), /Restored topic from [0-9a-f]{8}/);
	assert.equal(await git("rev-parse", "--abbrev-ref", "HEAD"), "topic");
	await assert.rejects(readFile(join(env.root, "state", "review-checkout.json"), "utf8"), /ENOENT/, "the record is removed");
	await next.remote("(function() vim.cmd('PiReview recover') end)()");
	assert.match(await next.remote("notes[#notes]"), /No interrupted code review/);
});

test("a clean end removes the record, and a record for a restored repository is cleared silently", options, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "clean", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	let pos = await call("jump", 0, { index: 4 });
	await call("end", pos.revision);
	await assert.rejects(readFile(join(env.root, "state", "review-checkout.json"), "utf8"), /ENOENT/);
	assert.equal(await env.remote("(function() local n=0;local o=vim.notify;vim.notify=function() n=n+1 end;require('pi-ide.review_checkout').notice();vim.notify=o;return n end)()"), "0");
});
