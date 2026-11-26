import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Server, type Socket } from "socket.io";
import { createServer } from "node:http";
import { once } from "node:events";
import { io } from "socket.io-client";
import { Logger } from "@in.pulse-crm/utils";
import authService from "./auth.service";
import internalService from "./internal.service";
import socketService from "./socket.service";
import whatsappService from "./whatsapp.service";

import type Event from "../events/event";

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

test("wallet events follow current personal rooms even without a reconnect", async (t) => {
	const deliveries: unknown[] = [];
	const server = Object.assign(new EventEmitter(), {
		in: () => ({ socketsLeave: () => {} }),
		to: (rooms: unknown) => ({ emit: (_type: unknown, data: unknown) => deliveries.push({rooms, data}) })
	});
	socketService.setServer(server as unknown as Server);
	let recipients: number[] | null = [2, 3];
	t.mock.method(whatsappService.ax, "get", async (url: string) => {
		assert.equal(url, "/api/internal/whatsapp/event-recipients/fixture/chat/15");
		return { data: { data: recipients } };
	});
	const event = { room: "fixture:chat:15", type: "wpp_message", data: { message: "fixture" } } as unknown as Event;
	for (const ids of [[2, 3], [2, 4], [], null]) {
		recipients = ids;
		await socketService.emit(event);
	}
	assert.deepEqual(deliveries, [
		{rooms:["fixture:user:2","fixture:user:3"],data:event.data},
		{rooms:["fixture:user:2","fixture:user:4"],data:event.data},
		{rooms:"fixture:chat:15",data:event.data}
	]);
	const socket = new SessionSocket("fixture-token");
	socketService.joinRoom({instance:"fixture",sectorId:7,userId:2,role:"ATIVO",name:"Ana"}, "user:3", socket as unknown as Socket);
	assert.equal(socket.rooms.size, 0);
});

test("connected operators gain and lose live messages without logging in again", async (t) => {
	const http = createServer(), server = new Server(http);
	const actors = [2, 3, 4];
	let members = [2, 3];
	t.mock.method(authService, "fetchSessionData", async (token: string) =>
		({ instance:"fixture", userId:Number(token), role:"ATIVO", name:"Fixture", sectorId:1 }));
	t.mock.method(authService, "initOnlineSession", async () => {});
	t.mock.method(authService, "finishOnlineSession", async () => {});
	t.mock.method(internalService, "getInternalChatsBySession", async () => ({ chats:[], messages:[] }));
	t.mock.method(whatsappService, "getChatsBySession", async () => ({ chats:[], messages:[] }));
	t.mock.method(whatsappService.ax, "get", async (url: string) => ({ data:{data:url.startsWith("/api/internal") ? members : []} }));
	socketService.setServer(server);
	http.listen(0, "127.0.0.1");
	await once(http, "listening");
	const { port } = http.address() as { port:number };
	const clients = actors.map(id => io(`http://127.0.0.1:${port}`, {auth:{token:String(id)}, transports:["websocket"], reconnection:false}));
	try {
		const seen = clients.map(() => [] as number[]);
		clients.forEach((client,i) => client.on("wpp_message", data => seen[i]!.push(data.n)));
		await Promise.all(clients.map(client => new Promise<void>(resolve => client.once("connect", resolve))));
		for (const [i, next] of [[2, 3], [2, 4], []].entries()) {
			members = next;
			await socketService.emit({room:"fixture:chat:15",type:"wpp_message",data:{n:i}} as unknown as Event);
			const markers = clients.map(client => new Promise<void>(resolve => client.once("round-complete", resolve)));
			server.emit("round-complete");
			await Promise.all(markers);
		}
		assert.deepEqual(seen, [[0,1],[0],[1]]);
	} finally {
		clients.forEach(client => client.disconnect());
		await server.close();
	}
});
