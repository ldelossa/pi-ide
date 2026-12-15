import assert from "node:assert/strict";
import { test } from "node:test";
import { requireTool } from "../editor-tools.ts";
import { createToolExposure } from "../tool-exposure.ts";
import { setup, plugin, legacy, ack } from "./helpers/environment.mjs";

const editor = (...tools) => ({
	isConnected: () => true,
	supportsTool: (name) => tools.includes(name),
	supportsReviews: tools.includes("openReview") && tools.includes("updateDiff"),
});

test("partial capabilities, switches, external tools and disabled tools", () => {
	const baseline = ["read", "edit", "write", "read_ide_draft", "lsp_other_extension"];
	let active = [...baseline, "lsp_servers", "lsp_rename", "lsp_wait_ready", "start_walkthrough", "navigate_walkthrough"];
	const sync = createToolExposure({ getActiveTools: () => active, setActiveTools: (names) => { active = names; } });
	sync(null);
	assert.deepEqual(active, baseline);
	sync(editor("revealFile", "startWalkthrough", "lspRequest"));
	assert.deepEqual(active.sort(), [...baseline, "lsp_servers", "lsp_wait_ready"].sort());
	active = active.filter((name) => name !== "lsp_wait_ready");
	active.push("new_external");
	sync(editor("startWalkthrough", "navigateWalkthrough"));
	assert.deepEqual(active.sort(), [...baseline, "new_external", "start_walkthrough", "navigate_walkthrough"].sort());
	sync(editor("lspRequest", "openReview", "updateDiff"));
	assert.deepEqual(active.sort(), [...baseline, "new_external", "lsp_servers", "lsp_rename"].sort());
	assert.throws(() => requireTool(() => null, "revealFile"), /No editor is connected/);
	assert.throws(() => requireTool(() => editor("openDiff"), "revealFile"), /does not support revealFile/);
});

const names = async ({ prompt, requests }) => {
	await prompt("List available tools", ack);
	return requests.at(-1).tools.map(({ function: fn }) => fn.name);
};

function guidance(env) {
	const messages = env.requests.at(-1).messages;
	const system = JSON.stringify(messages.find((m) => m.role === "system")?.content);
	const last = messages.at(-1).content;
	const text = typeof last === "string" ? last : last.map((part) => part.text).join("\n");
	const data = text.match(/<ide_connection>\n([^\n]+)\n<\/ide_connection>/);
	return { system, connection: data ? JSON.parse(data[1]) : null };
}

function checkBase(tools) {
	for (const name of ["read", "write", "edit", "read_ide_draft"]) assert.ok(tools.includes(name), name);
	assert.ok(!tools.some((name) => name.startsWith("lsp_") || ["read_editor_buffer", "reveal_file", "start_walkthrough", "navigate_walkthrough"].includes(name)), tools.join(", "));
}

test("legacy connections do not advertise unsupported model tools", { skip: !legacy }, async (t) => {
	const env = await setup(t, legacy);
	checkBase(await names(env));
	const { connection, system } = guidance(env);
	assert.ok(connection && !connection.capabilities.includes("walkthrough"));
	assert.doesNotMatch(system, /interactive IDE walkthrough/);
});

test("model tool list follows manual connect, disconnect and reconnect", { skip: !plugin, timeout: 20000 }, async (t) => {
	const env = await setup(t, plugin, { "pi-ide": { autoconnect: false } });
	const toggle = async () => {
		const result = env.command("/ide");
		const select = await env.takeDialog();
		select(select.options[0]);
		await result;
	};
	checkBase(await names(env));
	assert.equal(guidance(env).connection, null);
	await toggle();
	const connected = await names(env);
	for (const name of ["reveal_file", "read_editor_buffer", "start_walkthrough", "navigate_walkthrough", "lsp_rename", "lsp_wait_ready"]) {
		assert.ok(connected.includes(name), name);
	}
	const { connection, system } = guidance(env);
	assert.equal(connection.editor, "Neovim");
	assert.ok(connection.capabilities.includes("walkthrough"));
	assert.equal(connection.walkthroughNotes, "chat");
	assert.match(system, /ask once whether to use the IDE or chat/);
	assert.match(system, /interactive IDE walkthrough or a written walkthrough/);
	assert.match(system, /Honor an explicit choice/);
	assert.match(system, /never replaces tool approvals/);
	await toggle();
	checkBase(await names(env));
	assert.equal(guidance(env).connection, null);
	assert.doesNotMatch(guidance(env).system, /interactive IDE walkthrough/);
	await toggle();
	assert.deepEqual((await names(env)).sort(), connected.sort());
	assert.deepEqual(guidance(env).connection, connection);
});

test("start alone cannot advertise an unusable walkthrough", { skip: !plugin }, async (t) => {
	const env = await setup(t, plugin, undefined, { piArgs: ["--tools", "read,start_walkthrough"] });
	assert.deepEqual(await names(env), ["read"]);
	assert.deepEqual(guidance(env).connection.capabilities, []);
	assert.doesNotMatch(guidance(env).system, /interactive IDE walkthrough|start_walkthrough/);
});

test("connection never expands the Pi --tools allowlist", { skip: !plugin }, async (t) => {
	const env = await setup(t, plugin, undefined, { piArgs: ["--tools", "read,reveal_file"] });
	assert.deepEqual((await names(env)).sort(), ["read", "reveal_file"]);
	assert.deepEqual(guidance(env).connection.capabilities, ["reveal_file"]);
	assert.doesNotMatch(guidance(env).system, /interactive IDE walkthrough/);
});
