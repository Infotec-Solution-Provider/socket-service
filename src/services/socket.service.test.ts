import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Server, Socket } from "socket.io";
import { Logger } from "@in.pulse-crm/utils";
import authService from "./auth.service";
import internalService from "./internal.service";
import socketService from "./socket.service";
import whatsappService from "./whatsapp.service";

class SessionSocket extends EventEmitter {
	readonly conn = { remoteAddress: "127.0.0.1" };
	readonly handshake: { auth: { token: string; instance: string; userId: number } };
	readonly rooms = new Set<string>();

	constructor(token: string) {
		super();
		this.handshake = { auth: { token, instance: "untrusted-tenant", userId: 99 } };
	}

	join(room: string) {
		this.rooms.add(room);
	}

	disconnect() {
		assert.fail("The authenticated socket should remain connected");
	}
}

test("concurrent sockets load and join wallets with their own authenticated session", async (t) => {
	const tokens = ["fake-jwt-alpha", "Bearer fake-jwt-beta"];
	const instances = new Map([[tokens[0]!, "fixture-alpha"], [tokens[1]!, "fixture-beta"]]);
	const walletIds = new Map([["fixture-alpha", 12], ["fixture-beta", 13]]);
	const requests: { instance: string; userId: string; token: string }[] = [];

	t.mock.method(authService, "fetchSessionData", async (token: string) => {
		const instance = instances.get(token);
		assert.ok(instance);
		return { instance, userId: 7, sectorId: 1, role: "ATIVO", name: "Fixture" };
	});
	t.mock.method(authService, "initOnlineSession", async () => {});
	t.mock.method(whatsappService, "getChatsBySession", async () => ({ chats: [], messages: [] }));
	t.mock.method(internalService, "getInternalChatsBySession", async () => ({ chats: [], messages: [] }));
	t.mock.method(Logger, "info", () => {});
	t.mock.method(Logger, "error", () => {});

	const previousAdapter = whatsappService.ax.defaults.adapter;
	t.after(() => {
		if (previousAdapter) whatsappService.ax.defaults.adapter = previousAdapter;
		else delete whatsappService.ax.defaults.adapter;
	});
	whatsappService.ax.defaults.adapter = async (config) => {
		const url = new URL(whatsappService.ax.getUri(config));
		assert.equal(url.pathname, "/api/wallets");
		const instance = url.searchParams.get("instance") ?? "";
		const userId = url.searchParams.get("userId") ?? "";
		const token = String(config.headers.get("Authorization") ?? "");
		requests.push({ instance, userId, token });

		const walletId = walletIds.get(instance);
		if (!walletId || instances.get(token) !== instance || userId !== "7") {
			throw new Error("Missing or mismatched wallet authorization");
		}
		return { config, status: 200, statusText: "OK", headers: {}, data: { data: [{ id: walletId }] } };
	};

	const server = new EventEmitter();
	socketService.setServer(server as unknown as Server);
	const onConnection = server.listeners("connection")[0]! as (socket: Socket) => Promise<void>;
	const sockets = tokens.map((token) => new SessionSocket(token));
	await Promise.all(sockets.map((socket) => onConnection(socket as unknown as Socket)));
	await setImmediate();

	assert.deepEqual(requests.sort((a, b) => a.instance.localeCompare(b.instance)), [
		{ instance: "fixture-alpha", userId: "7", token: tokens[0] },
		{ instance: "fixture-beta", userId: "7", token: tokens[1] },
	]);
	assert.deepEqual(sockets[0]!.rooms, new Set(["fixture-alpha:user:7", "fixture-alpha:wallet:12"]));
	assert.deepEqual(sockets[1]!.rooms, new Set(["fixture-beta:user:7", "fixture-beta:wallet:13"]));
});
