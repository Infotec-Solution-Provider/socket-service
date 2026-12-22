import "dotenv/config";
import { AuthClient, type SessionData } from "@in.pulse-crm/sdk";

export class AccessDenied extends Error {
	constructor(public readonly expired: boolean) { super("Sessão do operador encerrada."); }
}

class SocketAuthClient extends AuthClient {
	// The SDK normally flattens the HTTP response into a generic message.
	public override async fetchSessionData(token: string): Promise<SessionData> {
		try {
			const { data } = await this.ax.get<{ data: SessionData }>("/api/auth/session", {
				headers: { Authorization: token }, timeout: 4000,
			});
			return data.data;
		} catch (error) {
			// ApiClient wraps Axios failures and retains the response on Error.cause.
			const failure = error instanceof Error && error.cause ? error.cause : error;
			const code = (failure as { response?: { data?: { code?: string } } })?.response?.data?.code;
			if (code === "CRM_ACCESS_EXPIRED" || code === "CRM_ACCESS_REVOKED")
				throw new AccessDenied(code === "CRM_ACCESS_EXPIRED");
			throw new Error("Não foi possível conferir a sessão do operador.");
		}
	}
}

export default new SocketAuthClient(process.env["AUTH_API_URL"] || "http://localhost:8001");
