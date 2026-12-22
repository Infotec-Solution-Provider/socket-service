import type { SessionData } from "@in.pulse-crm/sdk";
import type { Socket } from "socket.io";
import authService, { AccessDenied } from "./auth.service";

type Session = SessionData & {
	impersonatorId?: number;
	accessExpiresAt?: number | null;
	canChangePassword?: boolean;
};

type Connection = { session: Session; revalidate: (notify: boolean) => Promise<void> };
const connections = new Set<Connection>();
const RECHECK_INTERVAL = 120_000;

export async function revalidateOperator(instance: string, userId: number) {
	await Promise.all(Array.from(connections)
		.filter(({ session }) => session.instance === instance &&
			(session.userId === userId || session.impersonatorId === userId))
		.map(connection => connection.revalidate(true)));
}

/** Socket.IO otherwise authenticates just once, even when a user keeps a tab open overnight. */
export function watchSession(socket: Socket, session: Session, token: string) {
	let deadline: NodeJS.Timeout | undefined;
	let sequence = 0;
	let current = session;
	const stop = () => {
		clearTimeout(deadline);
		sequence++;
		connections.delete(connection);
	};
	const emit = (expired: boolean, revoked: boolean) => {
		socket.emit("operator-access-changed", {
			accessExpiresAt: current.accessExpiresAt ?? null,
			canChangePassword: !expired && !revoked && !!current.canChangePassword,
			expired, revoked,
		});
	};
	const disconnect = (expired: boolean, revoked: boolean) => {
		stop();
		if (expired || revoked) emit(expired, revoked);
		socket.disconnect(true);
	};
	const schedule = () => {
		clearTimeout(deadline);
		const remaining = current.accessExpiresAt == null ? Infinity : current.accessExpiresAt - Date.now();
		if (remaining <= 0) return disconnect(true, false);
		// Bound the recovery window after a failed notification and avoid timer overflow for distant dates.
		deadline = setTimeout(() => {
			if (current.accessExpiresAt != null && Date.now() >= current.accessExpiresAt) disconnect(true, false);
			else void connection.revalidate(false);
		}, Math.min(remaining, RECHECK_INTERVAL)).unref();
	};
	const connection: Connection = {
		session,
		async revalidate(notify) {
			const request = ++sequence;
			try {
				const next: Session = await authService.fetchSessionData(token);
				if (request !== sequence) return;
				if (next.instance !== session.instance || next.userId !== session.userId || next.impersonatorId !== session.impersonatorId)
					return disconnect(false, true);
				const changed = current.accessExpiresAt !== next.accessExpiresAt || current.canChangePassword !== next.canChangePassword;
				current = next;
				if (notify || changed) emit(false, false);
				schedule();
			} catch (error) {
				if (request !== sequence) return;
				disconnect(error instanceof AccessDenied && error.expired, error instanceof AccessDenied && !error.expired);
			}
		},
	};
	connections.add(connection);
	socket.once("disconnect", stop);
	if (current.accessExpiresAt == null || current.accessExpiresAt > Date.now()) emit(false, false);
	schedule();
}
