import { Request, Response, Router } from "express";
import EventFactory from "../events/event.factory";
import socket from "../services/socket.service";
import { sanitizeErrorMessage } from "@in.pulse-crm/utils";
import { ZodError } from "zod";
import { timingSafeEqual } from "node:crypto";
import { revalidateOperator } from "../services/session-access";

function internalRequest(req: Request): boolean {
	const token = process.env["INTERNAL_SERVICE_TOKEN"]?.trim();
	if (!token) {
		return ["::1", "127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "")
			&& ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname)
			&& !["forwarded", "x-forwarded-for", "x-real-ip", "origin"].some(key => key in req.headers);
	}
	const expected = Buffer.from(token);
	const value = Buffer.from(req.get("X-Internal-Service-Token") ?? "");
	return value.length === expected.length && timingSafeEqual(value, expected);
}

class SocketController {
	constructor(private readonly router: Router) {
		this.router.post("/emit/:room/:type", this.emitEvent);
		this.router.post("/internal/operator-access", async (req, res) => {
			if (!internalRequest(req)) return void res.sendStatus(403);
			const { instance, userId } = req.body ?? {};
			if (typeof instance !== "string" || !instance || !Number.isSafeInteger(userId) || userId <= 0)
				return void res.sendStatus(400);
			await revalidateOperator(instance, userId);
			res.sendStatus(204);
		});
	}

	public get routes() {
		return this.router;
	}

	private async emitEvent(req: Request, res: Response) {
		try {
			const { room, type } = req.params;

			const event = EventFactory.createEvent(type, room, req.body);

			if (event instanceof Error) {
				console.error("Error creating event:", event);
				res.status(400).json({
					message: sanitizeErrorMessage(event),
					cause: event
				});
				return;
			}

			await socket.emit(event);

			res.status(200).json({
				message: "Event emitted successfully"
			});
		} catch (error) {
			console.error(error);

			if (error instanceof ZodError) {
				res.status(400).json({
					message: "Validation error",
					cause: error.issues
				});
				return;
			}

			res.status(500).json({
				message: "Failed to emit event",
				cause: error
			});
		}
	}
}

export default new SocketController(Router());
