import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";

export async function startModel(t) {
	const replies = [];
	const background = [];
	const requests = [];
	let serverError;
	const server = createServer(async (req, res) => {
		try {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks).toString());
			requests.push(body);
			const next = !body.tools?.length && background.length ? background.shift() : replies.shift();
			assert.ok(next, "Unexpected model request");
			if (next.sees) assert.ok(body.messages.some((m) => JSON.stringify(m).includes(next.sees)), `Missing context: ${next.sees}`);
			if (next.tool) assert.ok(body.tools.some(({ function: fn }) => fn?.name === next.tool));
			await next.before?.(res);
			if (res.destroyed) return;
			if (next.error) {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: next.error } }));
				return;
			}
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
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return { server, requests, replies, background, get error() { return serverError; } };
}
