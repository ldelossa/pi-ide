import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import * as net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

export type Lockfile = {
	port: number;
	pid: number;
	workspaceFolders: string[];
	ideName: string;
	authToken: string;
};

export type McpContent = { type: "text"; text: string }[];
export type McpResult = { content: McpContent };

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

export class IdeRequestError extends Error {
	readonly data: unknown;
	constructor(error: { code: number; message: string; data?: unknown }) {
		super(`${error.code}: ${error.message}`);
		this.data = error.data;
	}
}

const AUTH_HEADER = "x-pi-ide-authorization";
const PROTOCOL_VERSION = "2024-11-05";
const PROBE_TIMEOUT_MS = 250;

export function getLockDir(): string {
	return process.env.PI_IDE_LOCK_DIR ?? join(homedir(), ".pi", "ide");
}

export async function listLockfiles(): Promise<Lockfile[]> {
	const dir = getLockDir();
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	const out: Lockfile[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".lock")) continue;
		const port = Number.parseInt(entry.slice(0, -5), 10);
		if (!Number.isFinite(port)) continue;
		try {
			const data = JSON.parse(await readFile(join(dir, entry), "utf-8"));
			if (typeof data.pid !== "number" || typeof data.authToken !== "string") continue;
			out.push({
				port,
				pid: data.pid,
				workspaceFolders: Array.isArray(data.workspaceFolders) ? data.workspaceFolders : [],
				ideName: typeof data.ideName === "string" ? data.ideName : "unknown",
				authToken: data.authToken,
			});
		} catch {}
	}
	return out;
}

export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function isPortListening(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect({ port, host: "127.0.0.1" });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

export function matchesCwd(lockfile: Lockfile, cwd: string): boolean {
	const norm = (p: string) => (p.endsWith("/") ? p : `${p}/`);
	const target = norm(cwd);
	return lockfile.workspaceFolders.some((f) => {
		const folder = norm(f);
		return target === folder || target.startsWith(folder);
	});
}

export type NotificationHandler = (method: string, params: unknown) => void;

export class IdeClient {
	private ws: WebSocket | null = null;
	private closed = false;
	public readonly lockfile: Lockfile;
	public supportsReviews = false;
	public supportsDrafts = false;
	private toolNames = new Set<string>();
	private toolInputs = new Map<string, Set<string>>();
	private pending = new Map<string, Pending>();
	public onNotification: NotificationHandler = () => {};
	public onClose: () => void = () => {};

	constructor(lockfile: Lockfile) {
		this.lockfile = lockfile;
	}

	async connect(): Promise<void> {
		const ws = new WebSocket(`ws://127.0.0.1:${this.lockfile.port}/`, {
			headers: { [AUTH_HEADER]: this.lockfile.authToken },
		});
		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => resolve());
			ws.once("error", (err) => reject(err));
		});
		this.ws = ws;
		ws.on("message", (data) => this.handleMessage(data.toString()));
		ws.on("close", () => this.handleClose());
		ws.on("error", () => {});
		try {
			await this.request("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: "pi-ide", version: "0.1.0" },
			}, 3000);
			const result = await this.request("tools/list", undefined, 1500).catch(() => null) as
				| { tools?: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[] } | null;
			const tools = Array.isArray(result?.tools) ? result.tools : [];
			this.toolInputs = new Map(tools.map((tool) => [tool?.name, new Set(Object.keys(tool?.inputSchema?.properties ?? {}))]));
			const names = new Set(tools.map((tool) => tool?.name));
			this.toolNames = names;
			this.supportsReviews = names.has("openReview") && names.has("updateDiff");
			this.supportsDrafts = this.supportsReviews && names.has("getReviewDraft");
		} catch (err) {
			this.ws = null;
			try {
				ws.close();
			} catch {}
			throw err;
		}
	}

	supportsTool(name: string): boolean {
		return this.toolNames.has(name);
	}

	supportsInput(name: string, field: string): boolean {
		return this.toolInputs.get(name)?.has(field) ?? false;
	}

	isConnected(): boolean {
		return this.ws?.readyState === WebSocket.OPEN;
	}

	close(): void {
		if (this.ws) {
			this.ws.close(1000);
			this.ws = null;
		}
		this.handleClose();
	}

	request(method: string, params?: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			return Promise.reject(new Error("IDE not connected"));
		}
		const id = randomUUID();
		const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
		return new Promise((resolve, reject) => {
			// Aborting drops the local waiter only. Use this for read-only probes,
			// not as a way to cancel an editor mutation already sent over the wire.
			const abort = () => this.pending.get(id)?.reject(signal!.reason);
			const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
				void this.explainTimeout(method).then((error) => this.pending.get(id)?.reject(error));
			}, timeoutMs);
			const cleanup = () => {
				this.pending.delete(id);
				clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
			};
			this.pending.set(id, {
				resolve: (value) => { cleanup(); resolve(value); },
				reject: (error) => { cleanup(); reject(error); },
			});
			signal?.addEventListener("abort", abort, { once: true });
			this.ws!.send(payload, (err) => {
				if (!err) return;
				this.pending.get(id)?.reject(err);
			});
		});
	}

	// Neovim answers pings from its event loop even while a half-typed command
	// (such as `r`) or a prompt holds up every request. A pong without a reply to
	// a trivial request means the user has to act, not that the tool was slow.
	private async explainTimeout(method: string): Promise<Error> {
		const message = `IDE request timed out: ${method}`;
		const ws = this.ws;
		if (ws?.readyState !== WebSocket.OPEN) return new Error(message);
		let ponged = false;
		const onPong = () => { ponged = true; };
		ws.once("pong", onPong);
		ws.ping();
		// Use a signal, not timeoutMs, so that a failed probe is not probed again.
		const replied = await this.request("tools/list", undefined, undefined, AbortSignal.timeout(PROBE_TIMEOUT_MS))
			.then(() => true, () => false);
		ws.off("pong", onPong);
		if (replied || !ponged) return new Error(message);
		return new Error(`${message}. ${this.lockfile.ideName} is connected but not handling requests, usually because it is waiting for a key. `
			+ `Ask the user to press Esc in ${this.lockfile.ideName} before trying again.`);
	}

	callTool(name: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<McpResult> {
		return this.request("tools/call", { name, arguments: args }, timeoutMs, signal) as Promise<McpResult>;
	}

	private handleMessage(text: string): void {
		let msg: {
			id?: string | number;
			method?: string;
			params?: unknown;
			result?: unknown;
			error?: { code: number; message: string };
		};
		try {
			msg = JSON.parse(text);
		} catch {
			return;
		}
		// Response to a request we sent: has id and no method.
		if (msg.id !== undefined && typeof msg.method !== "string") {
			const pending = this.pending.get(String(msg.id));
			if (!pending) return;
			if (msg.error) pending.reject(new IdeRequestError(msg.error));
			else pending.resolve(msg.result);
			return;
		}
		// Notifications have no ID. The editor does not initiate requests.
		if (msg.id === undefined && typeof msg.method === "string") {
			this.onNotification(msg.method, msg.params);
		}
	}

	private handleClose(): void {
		if (this.closed) return;
		this.closed = true;
		const err = new Error("IDE connection closed");
		for (const pending of this.pending.values()) pending.reject(err);
		this.pending.clear();
		this.ws = null;
		this.onClose();
	}
}
