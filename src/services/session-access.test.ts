import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import express from "express";
import { Server } from "socket.io";
import { io } from "socket.io-client";
import socketController from "../controllers/socket.controller";
import auth from "./auth.service";
import internal from "./internal.service";
import socketService from "./socket.service";
import whatsapp from "./whatsapp.service";

test("the live socket follows the signed tenant, reschedules, and closes on expiry or revocation", { timeout: 6000 }, async t => {
	const actors = [
		{ instance: "tenant", userId: 7 },
		{ instance: "other", userId: 7 },
		{ instance: "tenant", userId: 8, impersonatorId: 7 },
	];
	const previousToken = process.env["INTERNAL_SERVICE_TOKEN"];
	process.env["INTERNAL_SERVICE_TOKEN"] = "fixture";
	const app = express();
	app.use(express.json());
	app.use("/api/ws", socketController.routes);
	const http = createServer(app);
	const server = new Server(http);
	const finished: string[] = [];
	let revoked = false;
	let expiresAt: number | null = null;
	t.mock.method(auth.ax, "get", async (url: string, config: { headers: { Authorization: string } }) => {
		assert.equal(url, "/api/auth/session");
		const id = Number(config.headers.Authorization);
		if (revoked && id !== 1) {
			const cause = { response: { data: { code: "CRM_ACCESS_REVOKED" } } };
			throw id === 0 ? new Error("SDK", { cause }) : cause;
		}
		return { data: { data: { ...actors[id], sectorId: 4, role: "ATIVO", name: "Fixture", accessExpiresAt: expiresAt } } };
	});
	t.mock.method(auth, "initOnlineSession", async () => {});
	t.mock.method(auth, "finishOnlineSession", async (token: string) => { finished.push(token); });
	t.mock.method(internal, "getInternalChatsBySession", async () => ({ chats: [] }));
	t.mock.method(whatsapp, "getChatsBySession", async () => ({ chats: [] }));
	t.mock.method(whatsapp.ax, "get", async () => ({ data: { data: [] } }));
	socketService.setServer(server);
	http.listen(0, "127.0.0.1");
	await once(http, "listening");
	const url = "http://127.0.0.1:" + (http.address() as { port: number }).port;
	const clients = actors.map((_, index) => io(url, { auth: { token: String(index) }, transports: ["websocket"], reconnection: false }));
	const notify = (token: string) => fetch(url + "/api/ws/internal/operator-access", {
		method: "POST", headers: { "content-type": "application/json", "X-Internal-Service-Token": token },
		body: JSON.stringify({ instance: "tenant", userId: 7 }),
	});
	const changed = "operator-access-changed";
	type Notice = { accessExpiresAt: number | null; expired: boolean; revoked: boolean };
	const notice = (client: ReturnType<typeof io>) => new Promise<Notice>(resolve => client.once(changed, resolve));
	try {
		const initial = await Promise.all(clients.map(notice));
		assert.deepEqual(initial[0], { accessExpiresAt: null, canChangePassword: false, expired: false, revoked: false });
		assert.equal((await notify("invalid")).status, 403);
		expiresAt = Date.now() + 100_000;
		const changedDate = notice(clients[0]!);
		assert.equal((await notify("fixture")).status, 204);
		assert.equal((await changedDate).accessExpiresAt, expiresAt);
		revoked = true;
		const revokedNotice = notice(clients[0]!);
		const disconnected = [0, 2].map(index => new Promise<void>(resolve => clients[index]!.once("disconnect", () => resolve())));
		assert.equal((await notify("fixture")).status, 204);
		await Promise.all(disconnected);
		assert.equal((await revokedNotice).revoked, true);
		assert.ok(clients[1]!.connected);
		assert.deepEqual(finished.sort(), ["0", "2"]);

		const expiredNotice = new Promise<boolean>(resolve => clients[0]!.on(changed, event => {
			if (event.expired) resolve(true);
		}));
		revoked = false;
		expiresAt = Date.now() + 100;
		clients[0]!.connect();
		assert.equal(await expiredNotice, true);
	} finally {
		clients.forEach(client => client.disconnect());
		await server.close();
		if (previousToken === undefined) delete process.env["INTERNAL_SERVICE_TOKEN"];
		else process.env["INTERNAL_SERVICE_TOKEN"] = previousToken;
	}
});
