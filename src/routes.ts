import { requireMcpAuth } from "@better-auth/mcp";
import { and, eq } from "drizzle-orm";
import {
    ApiError,
    authenticateKey,
    credentialOf,
    errorResponse,
    firstOrgOf,
    readRoute,
    type Caller,
    type ReadApi,
} from "./api";
import { agentsSignIn, MCP_SCOPE, mcpResource, NO_AGENT_SIGN_IN, type Auth } from "./auth";
import { MCP_WRITE_SCOPE } from "./agents";
import { oauthConsent } from "./auth-schema";
import { mcpCallers } from "./services/uptime/actor";

/** What the person lets the agent do, or null when they signed it out since the token was made. */
const consented = async (
    db: any,
    claims: { sub?: unknown; client_id?: unknown; iat?: unknown },
): Promise<string[] | null> => {
    // Two answers at the same moment can leave two consents. The list of agents joins them too.
    const consents: { at: Date; scopes: string[] }[] = await db
        .select({ at: oauthConsent.createdAt, scopes: oauthConsent.scopes })
        .from(oauthConsent)
        .where(
            and(
                eq(oauthConsent.userId, String(claims.sub)),
                eq(oauthConsent.clientId, String(claims.client_id)),
            ),
        );
    return consents.some((c) => Math.floor(c.at.getTime() / 1000) <= Number(claims.iat))
        ? consents.flatMap((c) => c.scopes)
        : null;
};

const KEY_PREFIX = "uk_";
const refuse = (cause: unknown) => {
    if (cause instanceof ApiError)
        return errorResponse(
            cause.status,
            cause.code,
            cause.message,
            cause.status === 401 ? { "www-authenticate": 'Bearer realm="wakebird"' } : undefined,
        );
    throw cause;
};

export function createApiRoutes({
    auth,
    db,
    api,
    mcp: handleMcp,
    baseURL,
}: {
    auth: Auth;
    db: unknown;
    api: ReadApi;
    mcp: (request: Request) => Promise<Response>;
    baseURL: string;
}) {
    const MAX_BODY_BYTES = 2 * 1024 * 1024;
    const serveMcp = async (request: Request, caller: Caller): Promise<Response> => {
        const text = request.method === "POST" ? await request.text() : "";
        if (text.length > MAX_BODY_BYTES)
            return errorResponse(413, "too_large", "The request is too large");
        const forward =
            request.method === "POST"
                ? new Request(request.url, { method: "POST", headers: request.headers, body: text })
                : request;
        mcpCallers.set(forward, {
            user: { id: caller.actor, write: caller.write },
            org: { id: caller.orgId, role: "member" },
        });
        return handleMcp(forward);
    };
    const rest = async (request: Request): Promise<Response> => {
        try {
            const key = credentialOf(request);
            if (!key)
                throw new ApiError(
                    401,
                    "unauthorized",
                    "Send an API key as a bearer token or x-api-key",
                );
            return await readRoute(api, await authenticateKey(auth, key), request);
        } catch (cause) {
            return refuse(cause);
        }
    };

    const keyOnly = async () => refuse(new ApiError(401, "unauthorized", NO_AGENT_SIGN_IN));
    const withToken = !agentsSignIn(baseURL)
        ? keyOnly
        : requireMcpAuth(
              auth,
              async (request, claims) => {
                  // The token is signed and read without the database. It ends with the consent that it was made for.
                  const allowed = await consented(db, claims);
                  if (!allowed)
                      return errorResponse(401, "unauthorized", "Connect this agent again", {
                          "www-authenticate": 'Bearer realm="wakebird", error="invalid_token"',
                      });
                  const orgId =
                      typeof claims.sub === "string" ? await firstOrgOf(db, claims.sub) : null;
                  const scopes = String(claims.scope ?? "").split(" ");
                  return orgId
                      ? serveMcp(request, {
                            orgId,
                            // An older token may do more than the person allows now, and than their list of agents says.
                            write:
                                scopes.includes(MCP_WRITE_SCOPE) &&
                                allowed.includes(MCP_WRITE_SCOPE),
                            actor: String(claims.sub),
                        })
                      : errorResponse(403, "forbidden", "This account has no team");
              },
              { resource: mcpResource(baseURL), requiredScopes: [MCP_SCOPE] },
          );

    const mcp = async (request: Request): Promise<Response> => {
        const key = credentialOf(request);
        if (!key?.startsWith(KEY_PREFIX)) return withToken(request);
        try {
            return await serveMcp(request, await authenticateKey(auth, key));
        } catch (cause) {
            return refuse(cause);
        }
    };

    return { rest, mcp };
}
