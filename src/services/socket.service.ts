import Event from "../events/event";
import { Server, Socket } from "socket.io";
import authService, { AccessDenied } from "./auth.service";
import { Logger, sanitizeErrorMessage } from "@in.pulse-crm/utils";
import type { DataResponse, SessionData, SocketClientRoom, SocketServerRoom, SocketServerWalletRoom, WppWallet } from "@in.pulse-crm/sdk";
import whatsappService from "./whatsapp.service";
import internalService from "./internal.service";
import { watchSession } from "./session-access";

class SocketService {
	private server: Server | null = null;

	public async emit(event: Event) {
		Logger.info(`(event) {${event.type}} room /${event.room}/`);
		const room = `${event.room}`;

		if (!this.server) return;
		const target = /^([^:]+):(chat|wallet):([1-9]\d*)$/.exec(room);
		if (target) {
			const [, instance, kind, id] = target;
			const token = process.env["INTERNAL_SERVICE_TOKEN"];
			const { data } = await whatsappService.ax.get<{ data: number[] | null }>(
				`/api/internal/whatsapp/event-recipients/${encodeURIComponent(instance!)}/${kind}/${id}`,
				{ headers: token ? { "X-Internal-Service-Token": token } : {} }
			);
			// A wallet's audience can change while its sockets are connected.
			if (Array.isArray(data.data)) {
				if (kind === "chat") this.server.in(room).socketsLeave(room);
				if (data.data.length) this.server.to(data.data.map(userId => `${instance}:user:${userId}`)).emit(event.type, event.data);
				return;
			}
			if (kind === "wallet" || data.data !== null) throw new Error("Resposta inválida ao consultar a carteira.");
		}
		this.server.to(room).emit(event.type, event.data);
		if (event.type === "wpp_chat_transfer" && target?.[2] === "chat") this.server.in(room).socketsLeave(room);
	}

	public joinRoom(session: SessionData, room: SocketClientRoom, socket: Socket) {
		let serverRoom: SocketServerRoom;
		if (typeof room !== "string" || (room.startsWith("user:") && room !== `user:${session.userId}`)) return;

		if (["user:", "chat:", "internal-chat:"].some((prefix) => room.startsWith(prefix))) {
			serverRoom = `${session.instance}:${room}` as SocketServerRoom;
		} else {
			serverRoom = `${session.instance}:${session.sectorId}:${room}`;
		}

		const ip = socket.conn.remoteAddress;
		const isAdminRoom = ["admin", "monitor", "reports"].some((prefix) => room.startsWith(prefix));

		if (session.role !== "ADMIN" && isAdminRoom) {
			const logMsg = `(event) {join_room}: ${ip} - ${session.role} is not allowed to enter /${serverRoom}/`;
			Logger.error(logMsg);
			return;
		}

		socket.join(serverRoom);
		Logger.info(`(event) {join_room}: ${ip} entered /${serverRoom}/`);
	}

	public leaveRoom(session: SessionData, room: SocketClientRoom, socket: Socket) {
		const serverRoom = `${session.instance}:${
			room.includes("chat:") ? room : `${session.sectorId}:${room}`
		}` as SocketServerRoom;
		const ip = socket.conn.remoteAddress;
		socket.leave(serverRoom);
		Logger.info(`(event) {leave_room}: ${ip} left /${serverRoom}/`);
	}

	private async joinAllUserChatRooms(socket: Socket, token: string) {
		try {
			const { chats } = await whatsappService.getChatsBySession(false, false, token);

			for (const chat of chats) {
				if (!chat.walletId) socket.join(`${chat.instance}:chat:${chat.id}`);
			}
		} catch (err) {
			console.error(err);
		}
	}
	private async joinAllUserInternalChatRooms(socket: Socket, token: string) {
		try {
			const { chats } = await internalService.getInternalChatsBySession(token);

			for (const chat of chats) {
				socket.join(`${chat.instance}:internal-chat:${chat.id}`);
			}
		} catch (err) {
			Logger.error(`Falha ao buscar chats internos`, err as Error);
		}
	}

	private async joinAllUserWalletRooms(socket: Socket, session: SessionData, token: string) {
		const { instance, userId } = session;
		try {
			const { data: response } = await whatsappService.ax.get<DataResponse<WppWallet[]>>("/api/wallets", {
				params: { instance, userId },
				headers: { Authorization: token },
			});

			for (const wallet of response.data) {
				const walletRoom: SocketServerWalletRoom = `${instance}:wallet:${wallet.id}`;
				socket.join(walletRoom);
			}
		} catch (err) {
			const message = sanitizeErrorMessage(err) ?? "erro desconhecido";
			Logger.error(`Falha ao buscar carteiras do usuário ${userId} na instância ${instance}: ${message}`);
		}
	}

	public setServer(server: Server) {
		this.server = server;

		this.server.on("connection", async (socket) => {
			const ip = socket.conn.remoteAddress;
			Logger.info(`(event) {connection}: ${ip} connected to the socket server.`);

			const token = socket.handshake.auth["token"];

			if (!token) {
				socket.disconnect();
				Logger.info(`(event) {disconnection}: ${ip} disconnected due to missing token.`);
				return;
			}

			try {
				const session = await authService.fetchSessionData(token);
				if (socket.disconnected) return;
				watchSession(socket, session, token);
				if (socket.disconnected) return;
				await authService.initOnlineSession(token);
				if (socket.disconnected) {
					await authService.finishOnlineSession(token);
					return;
				}
				this.joinAllUserChatRooms(socket, token);
				this.joinAllUserInternalChatRooms(socket, token);
				void this.joinAllUserWalletRooms(socket, session, token);

				socket.on("disconnect", async () => {
					try {
						await authService.finishOnlineSession(token);
					} catch (error) {
						Logger.error("Failed to finish online session", error as Error);
					}
					Logger.info(`(event) {disconnection}: ${ip} disconnected from the socket server.`);
					this.leaveRoom(session, `user:${session.userId}`, socket);
				});

				this.joinRoom(session, `user:${session.userId}`, socket);

				if (session.role === "ADMIN") {
					this.joinRoom(session, "admin", socket);
				}

				socket.on("join-room", async (room: SocketClientRoom) => {
					if (typeof room !== "string") return;
					if (room.startsWith("chat:")) {
						if (!/^chat:[1-9]\d*$/.test(room)) return;
						try {
							const result = await whatsappService.ax.get<{data: boolean}>(
								`/api/whatsapp/session/chat-rooms/${room.slice(5)}`, { headers: { Authorization: token } });
							if (result.data.data !== true) return;
						} catch { return; }
					}
					this.joinRoom(session, room, socket);
				});

				socket.on("leave-room", (room: SocketClientRoom) => {
					this.leaveRoom(session, room, socket);
				});
			} catch (error) {
				if (error instanceof AccessDenied)
					socket.emit("operator-access-changed", { accessExpiresAt: null, expired: error.expired, revoked: !error.expired });
				Logger.error("(event) {connection}: " + sanitizeErrorMessage(error), error as Error);
				socket.disconnect();
			}
		});
	}
}

export default new SocketService();
