import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import * as Brick from "@brickkit/core";
import { and, eq, lte, min } from "drizzle-orm";
import { ConfigProvider, Effect, Layer } from "effect";
import "../_brick/services.gen";
import { appLayer, type MonitorAppOptions } from "../src/app-layer";
import { symmetricEncrypt } from "better-auth/crypto";
import { clientIp } from "../src/client-ip";
import { jwks, member } from "../src/auth-schema";
import { outbox } from "../src/schema";
import { mountEndpoints } from "../src/endpoints";
import { Notifier, NotifyFailed, type Notice } from "../src/notify";
import { makePace } from "../src/pace";
import { Probe, ProbeFailed } from "../src/probe";
import type { Timing } from "../web/shared/timing";
import { Auth, Checks, Db } from "../src/services/uptime/context";
import { uptime } from "../src/services/uptime/uptime.service";
import type { Net } from "../src/ssrf";
import { afterEachTest } from "./after-each";
import { prepareDatabase } from "./db";

const ORIGIN = "http://localhost:5179";

export interface World {
    down: Set<string>;
    status: number;
    body: string;
    certDays: number;
    certNote: string;
    latencyMs: number;
    timing: Timing | null;
    records: string[];
    lastHttp?: unknown;
}
export const world = (): World => ({
    down: new Set(),
    status: 200,
    body: "",
    certDays: 90,
    certNote: "",
    latencyMs: 12,
    timing: null,
    records: ["93.184.216.34"],
});

export const fakeProbe = (w: World) =>
    Layer.succeed(Probe, {
        http: (target) =>
            (w.lastHttp = target) && w.down.has(target.url)
                ? Effect.fail(new ProbeFailed({ reason: "connection refused" }))
                : Effect.succeed({
                      status: w.status,
                      body: w.body,
                      latencyMs: w.latencyMs,
                      timing: w.timing,
                  }),
        tcp: ({ host, port }) =>
            w.down.has(`${host}:${port}`)
                ? Effect.fail(new ProbeFailed({ reason: "connection refused" }))
                : Effect.succeed({ latencyMs: w.latencyMs }),
        ping: ({ host }) =>
            w.down.has(host)
                ? Effect.fail(new ProbeFailed({ reason: "no reply to ping" }))
                : Effect.succeed({ latencyMs: w.latencyMs }),
        dns: ({ host }) =>
            w.down.has(host)
                ? Effect.fail(new ProbeFailed({ reason: "ENOTFOUND" }))
                : Effect.succeed({ records: w.records, latencyMs: w.latencyMs }),
        websocket: ({ url }) =>
            w.down.has(url)
                ? Effect.fail(new ProbeFailed({ reason: "no upgrade" }))
                : Effect.succeed({ latencyMs: w.latencyMs }),
        statusPage: ({ now = Date.now() }) =>
            Effect.succeed({ at: now, error: "no status page here" }),
        cert: ({ host }) =>
            w.down.has(host)
                ? Effect.fail(new ProbeFailed({ reason: "handshake failed" }))
                : Effect.succeed({
                      daysLeft: w.certDays,
                      startsAt: null,
                      note: w.certNote,
                      latencyMs: w.latencyMs,
                  }),
    });

export const fakeNet = (
    hosts: Record<string, string[]>,
    allowed: (address: string) => boolean,
): Net & { lookups: string[] } => {
    const lookups: string[] = [];
    return {
        lookups,
        resolve: async (host) => {
            lookups.push(host);
            const found = hosts[host];
            if (!found) throw new Error(`${host} did not resolve`);
            return found;
        },
        allowed,
    };
};

export interface Sent {
    kind: string;
    target: string;
    config: Record<string, string>;
    notice: Notice;
}
export const fakeNotifier = () => {
    const sent: Sent[] = [];
    const failing = new Set<string>();
    const hanging = new Set<string>();
    const layer = Layer.succeed(Notifier, {
        send: (channel, notice) => {
            const target = channel.config.url ?? channel.config.email ?? channel.config.urls ?? "";
            if (hanging.has(target)) return Effect.never;
            return failing.has(target)
                ? Effect.fail(new NotifyFailed({ reason: "boom" }))
                : Effect.sync(() => void sent.push({ ...channel, target, notice }));
        },
    });
    return { sent, failing, hanging, layer };
};

const opened: Brick.App[] = [];
afterEachTest.push(async () => {
    for (const app of opened.splice(0)) await app.stop();
});

export interface Account {
    email: string;
    id: string;
    orgId: string;
    cookie: string;
    call: <T = any>(path: string, body?: unknown, method?: string) => Promise<T>;
    raw: (path: string, body?: unknown, method?: string) => Promise<Response>;
}

export async function open(
    options: Partial<MonitorAppOptions> & {
        dispatch?: Brick.DispatchOptions;
        staticDir?: string;
        clientIp?: Brick.ClientIp;
        /** A database the test made, used as it is. */
        databaseUrl?: string;
        /** How far the clock of the channels is ahead of the real one at the start. */
        ahead?: number;
    } = {},
) {
    const databaseUrl = options.databaseUrl ?? (await prepareDatabase());
    const w = world();
    const notifier = fakeNotifier();
    let ahead = options.ahead ?? 0;
    const pace = makePace(() => Date.now() + ahead);
    const { dispatch, staticDir, clientIp: given, databaseUrl: _, ...layerOptions } = options;
    const app = Brick.App({
        services: [uptime],
        storage: Brick.Storage({ driver: Brick.memory() }),
        // `app.handle` has no socket, so this names the peer: a proxy on a private address, as in front of a real server.
        clientIp: given ?? (({ request, peer }) => clientIp({ request, peer: peer ?? "10.0.0.1" })),
        layer: Layer.provideMerge(
            appLayer({
                maxConnections: 2,
                authSecret: "x".repeat(40),
                baseURL: ORIGIN,
                probe: fakeProbe(w),
                notifier: notifier.layer,
                net: fakeNet({}, () => true),
                pace,
                ...layerOptions,
            }),
            ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord({ DATABASE_URL: databaseUrl }), {
                asPrimary: true,
            }),
        ),
        events: { dispatch: dispatch ?? { timer: false, maxBackoffMs: 1 } },
        requestLogging: false,
        docs: false,
    });
    mountEndpoints(app, { staticDir });
    // Event delivery and schedules stay off: a test drives them with `settle` and `checkDue`.
    await app.start();
    const { auth, db, checks } = await app.runPromise(
        Effect.all({ auth: Auth, db: Db, checks: Checks }),
    );
    const made = {
        app,
        auth,
        db,
        checkDue: (now?: number) => app.runPromise(checks.checkDue(now)),
        sweep: (now?: number) => app.runPromise(checks.rounds.sweep(now)),
        pruneLocations: (now?: number) => app.runPromise(checks.rounds.prune(now)),
    };
    const origin = layerOptions.baseURL ?? ORIGIN;
    const send = (path: string, method: string, body?: unknown, headers: HeadersInit = {}) =>
        made.app.handle(
            new Request(`http://localhost${path}`, {
                method,
                headers: { "content-type": "application/json", origin, ...headers },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
        );
    let n = 0;
    let ip = Math.floor(Math.random() * 60_000);
    const signUp = async (email = `user${++n}@example.com`): Promise<Account> => {
        const response = await send(
            "/api/auth/sign-up/email",
            "POST",
            { email, password: "correct horse battery", name: email.split("@")[0] },
            { "x-forwarded-for": `10.${++ip >> 8}.${ip & 255}.9` },
        );
        if (response.status !== 200)
            throw new Error(`sign-up answered ${response.status}: ${await response.text()}`);
        return account(email, response);
    };
    const signIn = async (email: string, password: string): Promise<Account> => {
        const response = await send(
            "/api/auth/sign-in/email",
            "POST",
            { email, password },
            { "x-forwarded-for": `10.${++ip >> 8}.${ip & 255}.9` },
        );
        if (response.status !== 200)
            throw new Error(`sign-in answered ${response.status}: ${await response.text()}`);
        return account(email, response);
    };
    const account = async (email: string, response: Response): Promise<Account> => {
        const cookie = response.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .join("; ");
        const { user } = (await response.json()) as { user: { id: string } };
        const raw = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
            send(path, method, body, { cookie });
        const call = async (path: string, body?: unknown, method?: string) => {
            const verb = method ?? (body === undefined ? "GET" : "POST");
            const response = await raw(path, body, verb);
            if (response.status !== 200)
                throw new Error(
                    `${verb} ${path} answered ${response.status}: ${await response.text()}`,
                );
            return response.json() as any;
        };
        const [own] = await made.db.select().from(member).where(eq(member.userId, user.id));
        return { email, id: user.id, orgId: own?.organizationId ?? "", cookie, call, raw };
    };
    const addMonitor = (account: Account, fields: Record<string, unknown> = {}) =>
        account.call<{ id: string }>("/api/uptime/monitor", {
            name: "site",
            url: "https://site.test/",
            ...fields,
        });
    /** Time passes for the pace of the channels, and all that waits is due. */
    const later = async (ms: number) => {
        ahead += ms;
        await made.db
            .update(outbox)
            .set({ availableAt: new Date() })
            .where(eq(outbox.status, "pending"));
        await made.app.events!.drain();
    };
    /** Time passes until the first of the alerts that wait is due, and no longer. */
    const next = async () => {
        const pending = eq(outbox.status, "pending");
        const [{ at }] = await made.db
            .select({ at: min(outbox.availableAt) })
            .from(outbox)
            .where(pending);
        if (at === null) return;
        ahead = Math.max(ahead, at.getTime() - Date.now());
        await made.db
            .update(outbox)
            .set({ availableAt: new Date() })
            // Postgres keeps microseconds, and a Date does not.
            .where(and(pending, lte(outbox.availableAt, new Date(at.getTime() + 1))));
        await made.app.events!.drain();
    };
    const settle = async () => {
        // A channel that fails is given up after an hour, and each of these is a minute of it.
        for (let round = 0; round < 1000; round++) {
            await later(round === 0 ? 0 : 60_000);
            const counts = await made.app.events!.counts();
            if (!counts.pending && !counts.claimed) {
                ahead = 0;
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, 3));
        }
        throw new Error("deliveries did not settle");
    };
    const rows = (table: unknown) => made.db.select().from(table);
    const result = {
        ...made,
        world: w,
        notifier,
        send,
        signUp,
        signIn,
        addMonitor,
        later,
        next,
        settle,
        rows,
    };
    opened.push(app);
    return result;
}

/** Signing keys that no secret of the tests opens, each newer than the keys already there. */
export const hideKeys = async (db: any, count: number) => {
    const privateKey = JSON.stringify(await symmetricEncrypt({ key: "z".repeat(40), data: "{}" }));
    if (count > 0)
        await db.insert(jwks).values(
            Array.from({ length: count }, (_, i) => ({
                id: `hidden-${i}`,
                publicKey: "{}",
                privateKey,
                createdAt: new Date(),
                alg: "EdDSA",
            })),
        );
};

export const expectStatus = async (response: Response, status: number) => {
    const text = await response.clone().text();
    expect({
        status: response.status,
        text: response.status === status ? "" : text,
    }).toEqual({ status, text: "" });
};

/**
 * Asks again when the app stopped a regex for taking too long: on a busy machine its Worker can need the whole limit
 * only to start. An answer that stays slow is returned as it is.
 */
export const unhurried = async <T>(ask: () => Promise<T>, slow: (answer: T) => boolean) => {
    let answer = await ask();
    for (let i = 0; i < 20 && slow(answer); i++) answer = await ask();
    return answer;
};

export const crudOf = (account: Account, resource: string) => ({
    create: (body: unknown) => account.raw(`/api/uptime/${resource}`, body),
    list: async (where?: unknown) =>
        (
            (await (
                await account.raw(`/api/uptime/${resource}/query`, where ? { where } : {})
            ).json()) as { items: any[] }
        ).items,
    get: (id: string) => account.raw(`/api/uptime/${resource}/${id}`),
    update: (id: string, data: unknown) =>
        account.raw(`/api/uptime/${resource}/${id}`, { data }, "PATCH"),
    remove: (id: string) => account.raw(`/api/uptime/${resource}/${id}`, undefined, "DELETE"),
});

/** A `kuma.db` with these rows. The names of the tables and columns are Uptime Kuma's own. */
export function dbOf(tables: Record<string, Record<string, unknown>[]>): Uint8Array {
    const db = new Database(":memory:");
    for (const [table, rows] of Object.entries(tables)) {
        const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
        db.run(`CREATE TABLE "${table}" (${columns.map((c) => `"${c}"`).join(", ")})`);
        const insert = db.prepare(
            `INSERT INTO "${table}" VALUES (${columns.map(() => "?").join(", ")})`,
        );
        for (const r of rows) insert.run(...columns.map((c) => (r[c] ?? null) as never));
    }
    const bytes = db.serialize();
    db.close();
    return bytes;
}

/** What the import page sends: the text or the file of another tool, or the login of a running Checkmate. */
export type ImportForm = { source: string; file?: Uint8Array | string } & Record<
    string,
    string | Uint8Array | undefined
>;
/** The two steps of an import, as a person does them. */
export const importsOf = (x: Opened, who: Account) => {
    const upload = (fields: ImportForm) => {
        const form = new FormData();
        for (const [name, value] of Object.entries(fields))
            if (name === "file") form.append(name, new File([value as BlobPart], "kuma.db"));
            else if (value !== undefined) form.append(name, value as string);
        return x.app.handle(
            new Request("http://localhost/api/uptime/import-preview", {
                method: "POST",
                headers: { cookie: who.cookie, origin: ORIGIN },
                body: form,
            }),
        );
    };
    const preview = async (fields: ImportForm) => {
        const response = await upload(fields);
        await expectStatus(response, 200);
        return (await response.json()) as any;
    };
    const applyRaw = (token: string) => who.raw("/api/uptime/import-apply", { token });
    const apply = async (token: string) => {
        const response = await applyRaw(token);
        await expectStatus(response, 200);
        return (await response.json()) as any;
    };
    const run = async (fields: ImportForm) => {
        const seen = await preview(fields);
        return { seen, report: await apply(seen.token) };
    };
    return { upload, preview, apply, applyRaw, run };
};

const AGENT = {
    redirect: "http://localhost:33418/callback",
    resource: "http://localhost:5179/mcp",
    verifier: "v".repeat(64),
};
type Opened = Awaited<ReturnType<typeof open>>;
export interface Tokens {
    access_token: string;
    refresh_token: string;
}

let agents = 0;
/** An agent that registers itself, as one on a laptop does. */
export async function registerAgent(x: Opened, scope: string, name = "Test agent") {
    const registered = await x.send(
        "/api/auth/oauth2/register",
        "POST",
        {
            client_name: name,
            redirect_uris: [AGENT.redirect],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
            scope,
        },
        { "x-forwarded-for": `198.51.${++agents >> 8}.${agents & 255}` },
    );
    await expectStatus(registered, 201);
    return ((await registered.json()) as { client_id: string }).client_id;
}

/** Sends a signed-in person's browser to the authorize address: to the consent page, or back to the agent. */
export async function askPerson(x: Opened, user: Account, clientId: string, scope: string) {
    const query = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: AGENT.redirect,
        scope,
        code_challenge: new Bun.CryptoHasher("sha256").update(AGENT.verifier).digest("base64url"),
        code_challenge_method: "S256",
        resource: AGENT.resource,
        state: "s",
    });
    const asked = await user.raw(`/api/auth/oauth2/authorize?${query}`);
    await expectStatus(asked, 302);
    return new URL(asked.headers.get("location")!, "http://localhost:5179");
}

/** The person presses Allow. Answers with the code for the agent. */
export async function allowAgent(user: Account, consentPage: URL): Promise<string> {
    const allowed = await user.call<{ url: string }>("/api/auth/oauth2/consent", {
        accept: true,
        oauth_query: consentPage.search.slice(1),
    });
    return new URL(allowed.url).searchParams.get("code")!;
}

const askTokens = (x: Opened, body: Record<string, string>) =>
    x.app.handle(
        new Request("http://localhost/api/auth/oauth2/token", {
            method: "POST",
            headers: {
                "content-type": "application/x-www-form-urlencoded",
                origin: "http://localhost:5179",
            },
            body: new URLSearchParams({ ...body, resource: AGENT.resource }),
        }),
    );
export const redeemCode = (x: Opened, clientId: string, code: string) =>
    askTokens(x, {
        grant_type: "authorization_code",
        code,
        redirect_uri: AGENT.redirect,
        client_id: clientId,
        code_verifier: AGENT.verifier,
    });
export const refreshAgent = (x: Opened, clientId: string, token: string) =>
    askTokens(x, { grant_type: "refresh_token", refresh_token: token, client_id: clientId });

export async function signInAgent(x: Opened, user: Account, scope: string, name?: string) {
    const clientId = await registerAgent(x, scope, name);
    const code = await allowAgent(user, await askPerson(x, user, clientId, scope));
    const answer = await redeemCode(x, clientId, code);
    await expectStatus(answer, 200);
    return { clientId, tokens: (await answer.json()) as Tokens };
}

export const callMcp = (x: Opened, token: string) =>
    x.send(
        "/mcp",
        "POST",
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    );
