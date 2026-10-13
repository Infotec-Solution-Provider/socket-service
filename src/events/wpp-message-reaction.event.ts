import { SocketEventType } from "@in.pulse-crm/sdk";
import Event from "./event";

class WppMessageReactionEvent implements Event {
	constructor(
		private readonly roomName: string,
		private readonly eventData: Record<string, unknown>
	) {}

	get room() {
		return this.roomName;
	}

	get type(): SocketEventType {
		return "wpp_message_reaction" as SocketEventType;
	}

	get data() {
		return this.eventData;
	}
}

export default WppMessageReactionEvent;
