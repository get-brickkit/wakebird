/** The agents a person let use their account over OAuth. One lives as long as its consent: see `claim` in sso.ts too. */
import { and, desc, eq, like, lte, min, sql } from "drizzle-orm";
import { APIError } from "better-auth/api";
import {
    oauthAccessToken,
    oauthClient,
    oauthConsent,
    oauthRefreshToken,
    verification,
} from "./auth-schema";

export const MCP_WRITE_SCOPE = "monitors:write";

/**
 * All that lets agents in. The consent goes first: whoever adds a token looks for its consent afterwards, waits for
 * this delete, and finds none (see `keepWithConsent`).
 */
export const AGENTS = [oauthConsent, oauthAccessToken, oauthRefreshToken];

const NAME_LENGTH = 60;

/** An agent names itself, so without characters that are not seen or that turn the text around them. */
export const agentName = (name: string | null): string | null => {
    const shown = [...(name ?? "").replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim()];
    if (shown.length === 0) return null;
    return shown.length > NAME_LENGTH
        ? `${shown.slice(0, NAME_LENGTH - 1).join("")}…`
        : shown.join("");
};

export interface SignedInAgent {
    id: string;
    name: string | null;
    write: boolean;
    since: number;
}

export async function agentsOf(db: any, userId: string): Promise<SignedInAgent[]> {
    const since = min(oauthConsent.createdAt);
    const rows: { id: string; name: string | null; write: boolean; since: Date }[] = await db
        .select({
            id: oauthConsent.clientId,
            name: sql<string | null>`left(${oauthClient.name}, 1000)`,
            write: sql<boolean>`bool_or(${MCP_WRITE_SCOPE} = any(${oauthConsent.scopes}))`,
            since,
        })
        .from(oauthConsent)
        .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
        .where(eq(oauthConsent.userId, userId))
        .groupBy(oauthConsent.clientId, oauthClient.name)
        .orderBy(desc(since));
    return rows.map((r) => ({ ...r, name: agentName(r.name), since: r.since.getTime() }));
}

const CODE = '{"type":"authorization_code"';
/** Text as it stands in JSON. Inside another string its quotes would be escaped, so this finds the field itself. */
const field = (name: string, value: string) =>
    sql`strpos(${verification.value}, ${`${JSON.stringify(name)}:${JSON.stringify(value)}`}) > 0`;

/** False when this person has no such agent. */
export const signOutAgent = (db: any, userId: string, clientId: string): Promise<boolean> =>
    db.transaction(async (tx: any) => {
        let ended = false;
        for (const table of AGENTS) {
            const gone = await tx
                .delete(table)
                .where(and(eq(table.userId, userId), eq(table.clientId, clientId)))
                .returning({ id: table.id });
            if (table === oauthConsent) ended = gone.length > 0;
        }
        // A sign-in that was allowed, and whose code the agent has not used yet.
        await tx
            .delete(verification)
            .where(
                and(
                    like(verification.value, `${CODE}%`),
                    field("userId", userId),
                    field("client_id", clientId),
                ),
            );
        return ended;
    });

/** Whose consent a new row of Better Auth's store needs: a token's, or that of the code a token is made from. */
const needsConsent = (model: string, data: Record<string, any>) => {
    if (model === "oauthAccessToken" || model === "oauthRefreshToken")
        return { userId: data.userId, clientId: data.clientId };
    if (model !== "verification" || !String(data.value).startsWith(CODE)) return null;
    const code = JSON.parse(data.value);
    return { userId: code.userId, clientId: code.query.client_id };
};

/**
 * Better Auth makes a token in steps, with no transaction around them. When the person signs the agent out between
 * two of them, the token would outlive that and work again after the next sign-in. So once it is stored its consent
 * must still be there, and be no newer. Either the sign-out sees the token, or this sees that the consent is gone.
 */
export async function keepWithConsent(
    db: any,
    model: string,
    data: Record<string, any>,
    remove: () => Promise<unknown>,
): Promise<void> {
    const needs = needsConsent(model, data);
    // A token without a person is the client's own. It opens nothing here.
    if (!needs?.userId) return;
    const [consent] = await db
        .select({ id: oauthConsent.id })
        .from(oauthConsent)
        .where(
            and(
                eq(oauthConsent.userId, needs.userId),
                eq(oauthConsent.clientId, needs.clientId),
                lte(oauthConsent.createdAt, data.createdAt),
            ),
        )
        .limit(1)
        .for("key share");
    if (consent) return;
    await remove();
    throw new APIError("BAD_REQUEST", {
        error: "invalid_grant",
        error_description: "This agent was signed out. Connect it again.",
    });
}
