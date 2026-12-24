import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { IdeClient } from "../client.ts";

// Stands in for an editor whose event loop and request handling can stop separately.
async function connect(t, { autoPong = true } = {}) {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong });
	await once(server, "listening");
	const editor = { ignore: () => false, seen: [] };
	server.on("connection", (socket) => socket.on("message", (data) => {
		const { id, method } = JSON.parse(data);
		editor.seen.push(method);
		editor.reply = () => socket.send(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [], content: [] } }));
		if (!editor.ignore(method)) editor.reply();
	}));
	const client = new IdeClient({ port: server.address().port, pid: process.pid, workspaceFolders: [], ideName: "Neovim", authToken: "test" });
	t.after(() => {
		client.close();
		for (const socket of server.clients) socket.terminate();
		server.close();
	});
	await client.connect();
	editor.seen.length = 0;
	return { client, editor };
}

const failure = (client) => client.callTool("openReview", {}, 50).then(() => assert.fail("expected a timeout"), (error) => error.message);

test("a timeout explains an editor that is connected but waiting for a key", async (t) => {
	const { client, editor } = await connect(t);
	editor.ignore = () => true;
	const message = await failure(client);
	assert.match(message, /^IDE request timed out: tools\/call\. Neovim is connected/);
	assert.match(message, /press Esc in Neovim/);
	assert.deepEqual(editor.seen, ["tools/call", "tools/list"], "one probe and no replay");
	editor.ignore = () => false;
	await client.callTool("openReview", {}, 1000);
});

test("a slow tool in a responsive editor is reported as a plain timeout", async (t) => {
	const { client, editor } = await connect(t);
	editor.ignore = (method) => method === "tools/call";
	assert.equal(await failure(client), "IDE request timed out: tools/call");
});

test("an editor that has stopped entirely is not blamed on a pending key", async (t) => {
	const { client, editor } = await connect(t, { autoPong: false });
	editor.ignore = () => true;
	assert.equal(await failure(client), "IDE request timed out: tools/call");
});

test("closing the connection during the probe rejects the request once", async (t) => {
	const { client, editor } = await connect(t);
	editor.ignore = (method) => {
		if (method === "tools/list") client.close();
		return true;
	};
	assert.equal(await failure(client), "IDE connection closed");
});
