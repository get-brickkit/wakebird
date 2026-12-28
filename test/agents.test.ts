import { describe, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { agentName } from "../src/agents";
import {
    member,
    oauthAccessToken,
    oauthConsent,
    oauthRefreshToken,
    verification,
} from "../src/auth-schema";
import { describeDatabase } from "./db";
import {
    allowAgent,
    askPerson,
    callMcp,
    expectStatus,
    open,
    redeemCode,
    refreshAgent,
    signInAgent,
    type Account,
    type Tokens,
} from "./helpers";

const READ = "monitors:read offline_access";
const WRITE = "monitors:read monitors:write offline_access";
type Opened = Awaited<ReturnType<typeof open>>;

const listOf = (who: Account) =>
    who.call<{ id: string; name: string | null; write: boolean; since: number }[]>(
        "/api/uptime/agents",
    );
const signOut = (who: Account, id: string) => who.raw("/api/uptime/sign-out-agent", { id });

const codes = async (x: Opened) =>
    (await x.rows(verification)).filter((v: { value: string }) =>
        v.value.startsWith('{"type":"authorization_code"'),
    );
const left = async (x: Opened) => ({
    consents: (await x.rows(oauthConsent)).length,
    refresh: (await x.rows(oauthRefreshToken)).length,
    access: (await x.rows(oauthAccessToken)).length,
    codes: (await codes(x)).length,
});
const NOTHING = { consents: 0, refresh: 0, access: 0, codes: 0 };

/** Consents and tokens carry whole seconds. */
const nextSecond = () => Bun.sleep(1_010 - (Date.now() % 1_000));

/** Stops the statements a trigger names, runs `meanwhile` once one of them waits, and lets them go on. */
async function holding(
    x: Opened,
    trigger: string,
    first: () => Promise<Response>,
    meanwhile: () => Promise<unknown>,
): Promise<Response> {
    await x.db.execute(
        sql.raw(`CREATE FUNCTION held() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_advisory_xact_lock(90); RETURN NEW; END $$`),
    );
    await x.db.execute(sql.raw(`CREATE TRIGGER held ${trigger} EXECUTE FUNCTION held()`));
    let answer: Promise<Response> | undefined;
    try {
        await x.db.transaction(async (tx: any) => {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(90)`);
            answer = first();
            const until = Date.now() + 10_000;
            const waits = sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
            for (;;) {
                const found = await tx.execute(waits);
                if ((found.rows ?? found)[0].n > 0) break;
                if (Date.now() > until) throw new Error("nothing was held back");
                await Bun.sleep(5);
            }
            await meanwhile();
        });
        return await answer!;
    } finally {
        await answer?.catch(() => {});
        await x.db.execute(sql.raw("DROP FUNCTION held() CASCADE"));
    }
}

describe("the name an agent gives itself", () => {
    it("is one short line of what can be seen", () => {
        expect(agentName("Claude Code")).toBe("Claude Code");
        expect(agentName("  two\n lines ")).toBe("two lines");
        // Turned around, or hidden, it could pass for another.
        expect(agentName("edoC\u202e\u200b!\0")).toBe("edoC!");
        expect(agentName("<b>x</b>")).toBe("<b>x</b>");
        expect(agentName("\u{1f426}".repeat(100))).toBe(`${"\u{1f426}".repeat(59)}…`);
        expect(agentName(" \u200b ")).toBeNull();
        expect(agentName("\u3164")).toBeNull();
        expect(agentName(null)).toBeNull();
    });
});

describeDatabase("signed-in agents", () => {
    it("are listed, end at once, have to ask again, and can sign in again", async () => {
        const x = await open();
        const user = await x.signUp();
        expect(await listOf(user)).toEqual([]);
        const before = Math.floor(Date.now() / 1000) * 1000;
        const { clientId, tokens } = await signInAgent(x, user, READ, "Reader");
        const other = await signInAgent(x, user, WRITE, "Writer");
        const listed = await listOf(user);
        expect(listed).toHaveLength(2);
        expect(listed.find((a) => a.id === clientId)).toMatchObject({
            name: "Reader",
            write: false,
        });
        expect(listed.find((a) => a.id === other.clientId)).toMatchObject({ write: true });
        for (const { since } of listed) expect(since).toBeGreaterThanOrEqual(before);
        await expectStatus(await callMcp(x, tokens.access_token), 200);
        // Allowed, and the agent has not used its code yet.
        const back = await askPerson(x, user, clientId, READ);
        const unused = back.searchParams.get("code")!;
        expect(unused).toBeTruthy();

        await expectStatus(await signOut(user, clientId), 200);
        await expectStatus(await callMcp(x, tokens.access_token), 401);
        await expectStatus(await refreshAgent(x, clientId, tokens.refresh_token), 400);
        await expectStatus(await redeemCode(x, clientId, unused), 400);
        expect((await listOf(user)).map((a) => a.id)).toEqual([other.clientId]);
        await expectStatus(await callMcp(x, other.tokens.access_token), 200);
        await expectStatus(await refreshAgent(x, other.clientId, other.tokens.refresh_token), 200);
        // Twice is fine: another tab may have been first.
        await expectStatus(await signOut(user, clientId), 200);

        await nextSecond();
        const asked = await askPerson(x, user, clientId, READ);
        expect(asked.pathname).toBe("/oauth/consent");
        const answer = await redeemCode(x, clientId, await allowAgent(user, asked));
        await expectStatus(answer, 200);
        const again = (await answer.json()) as Tokens;
        await expectStatus(await callMcp(x, again.access_token), 200);
        await expectStatus(await refreshAgent(x, clientId, again.refresh_token), 200);
        // What was signed out stays so.
        await expectStatus(await callMcp(x, tokens.access_token), 401);
        await expectStatus(await redeemCode(x, clientId, unused), 400);
    });

    it("belong to one person: nobody else in the team sees or ends them", async () => {
        const x = await open();
        const owner = await x.signUp();
        const admin = await x.signUp();
        const person = await x.signUp();
        for (const [who, role] of [
            [admin, "admin"],
            [person, "member"],
        ] as const) {
            await x.db.insert(member).values({
                id: `m-${role}`,
                organizationId: owner.orgId,
                userId: who.id,
                role,
                createdAt: new Date(),
            });
            const active = { organizationId: owner.orgId };
            await expectStatus(await who.raw("/api/auth/organization/set-active", active), 200);
        }
        const { clientId, tokens } = await signInAgent(x, person, READ);
        // The same app, let in by the owner too.
        const page = await askPerson(x, owner, clientId, READ);
        const theirs = await redeemCode(x, clientId, await allowAgent(owner, page));
        const { access_token } = (await theirs.json()) as Tokens;

        expect(await listOf(admin)).toEqual([]);
        // Answered as for any agent that is not theirs, and nothing ends.
        await expectStatus(await signOut(admin, clientId), 200);
        await expectStatus(await signOut(owner, clientId), 200);
        await expectStatus(await callMcp(x, access_token), 401);
        expect(await listOf(owner)).toEqual([]);
        await expectStatus(await signOut(owner, clientId), 200);

        await expectStatus(await callMcp(x, tokens.access_token), 200);
        await expectStatus(await refreshAgent(x, clientId, tokens.refresh_token), 200);
        expect((await listOf(person)).map((a) => a.id)).toEqual([clientId]);
        await expectStatus(await x.send("/api/uptime/agents", "GET"), 401);
        await expectStatus(
            await x.send("/api/uptime/sign-out-agent", "POST", { id: clientId }),
            401,
        );
    });

    it("are not API keys, which stay", async () => {
        const x = await open();
        const user = await x.signUp();
        const { key } = await user.call<{ key: string }>("/api/uptime/create-api-key", {
            name: "script",
            access: "read",
        });
        const { clientId } = await signInAgent(x, user, READ);
        expect(await listOf(user)).toHaveLength(1);
        await expectStatus(await signOut(user, clientId), 200);
        await expectStatus(await callMcp(x, key), 200);
    });

    it("may do no more than the list says, also with an older token", async () => {
        const x = await open();
        const user = await x.signUp();
        const { clientId, tokens } = await signInAgent(x, user, WRITE);
        const write = async () => {
            const answer = await x.send(
                "/mcp",
                "POST",
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: {
                        name: "create_monitors",
                        arguments: { monitors: [{ url: "https://one.test/" }] },
                    },
                },
                {
                    accept: "application/json, text/event-stream",
                    authorization: `Bearer ${tokens.access_token}`,
                },
            );
            return ((await answer.json()) as any).result.isError === true ? "refused" : "done";
        };
        expect(await write()).toBe("done");
        await x.db
            .update(oauthConsent)
            .set({ scopes: ["monitors:read", "offline_access"] })
            .where(eq(oauthConsent.clientId, clientId));
        expect((await listOf(user))[0]!.write).toBe(false);
        expect(await write()).toBe("refused");
        // Two answers at the same moment leave two consents, and the agent may do what either allows.
        const [consent] = await x.rows(oauthConsent);
        await x.db
            .insert(oauthConsent)
            .values({ ...consent, id: "second", scopes: ["monitors:read", "monitors:write"] });
        expect(await listOf(user)).toMatchObject([{ id: clientId, write: true }]);
        expect(await write()).toBe("done");
    });

    for (const [what, trigger] of [
        ["a token refresh", "BEFORE INSERT ON oauth_refresh_token FOR EACH ROW"],
        ["the exchange of a code", "BEFORE INSERT ON oauth_refresh_token FOR EACH ROW"],
        [
            "a sign-in without a question",
            `BEFORE INSERT ON verification FOR EACH ROW WHEN (NEW.value LIKE '{"type":"authorization_code"%')`,
        ],
    ] as const)
        it(`end while ${what} is under way`, async () => {
            const x = await open({ maxConnections: 6 });
            const user = await x.signUp();
            const { clientId, tokens } = await signInAgent(x, user, READ);
            const code =
                what === "the exchange of a code"
                    ? (await askPerson(x, user, clientId, READ)).searchParams.get("code")!
                    : "";
            const run = () =>
                what === "a token refresh"
                    ? refreshAgent(x, clientId, tokens.refresh_token)
                    : code
                      ? redeemCode(x, clientId, code)
                      : askPerson(x, user, clientId, READ).then(
                            () => new Response(null, { status: 302 }),
                            () => new Response(null, { status: 400 }),
                        );
            const answer = await holding(x, trigger, run, async () =>
                expectStatus(await signOut(user, clientId), 200),
            );
            await expectStatus(answer, 400);
            expect(await left(x)).toEqual(NOTHING);
        });

    it("end when a code is exchanged before the sign-out has committed", async () => {
        const x = await open({ maxConnections: 6 });
        const user = await x.signUp();
        const { clientId } = await signInAgent(x, user, READ);
        const code = (await askPerson(x, user, clientId, READ)).searchParams.get("code")!;
        let exchange: Promise<Response> | undefined;
        const out = await holding(
            x,
            // The consent and the tokens are gone by now, but only the sign-out itself sees that.
            "AFTER DELETE ON oauth_refresh_token FOR EACH STATEMENT",
            () => signOut(user, clientId),
            async () => {
                exchange = redeemCode(x, clientId, code);
                await Bun.sleep(300);
            },
        );
        await expectStatus(out, 200);
        await expectStatus(await exchange!, 400);
        expect(await left(x)).toEqual(NOTHING);
    });
});
