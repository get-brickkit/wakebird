import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Option } from "effect";
import { init, refreshEvery } from "../web/app";
import { Message, OUTAGE, SESSION, type Model } from "../web/model";
import { screenOf, update } from "../web/update";
import { DATABASE_GONE } from "../src/outage";
import { describeDatabase, prepareDatabase } from "./db";
import {
    BUN,
    freePort,
    LIMIT,
    PRIVATE,
    run,
    until,
    untilItAnswers,
    type Child,
} from "./locations-system";

const instance = { edition: "self-hosted" } as NonNullable<Model["instance"]>;

describe("the page while the server cannot reach its database", () => {
    const at = (pathname: string) =>
        init({
            protocol: "https:",
            host: "x",
            port: Option.none(),
            pathname,
            search: Option.none(),
            hash: Option.none(),
        }).model;
    const fails = (model: ReturnType<typeof at>, scope: string) =>
        update(
            model,
            Message.FailedRequest({
                scope,
                error: DATABASE_GONE,
                unauthorized: false,
                outage: true,
            }),
        ).model;
    const asks = (result: ReturnType<typeof update>) =>
        (result.commands ?? []).map((command) => (command as { name: string }).name);

    it("waits when it is opened then, and does not show the sign-in form", () => {
        const model = ["session", "instance"].reduce(fails, at("/notifications"));
        expect(model.session).toBe(SESSION.Loading);
        expect(screenOf(model)).toBe("loading");
        expect(model.errors[OUTAGE]).toBe(DATABASE_GONE);
        expect(refreshEvery(model)).toBeGreaterThan(0);
        expect(asks(update(model, Message.Ticked({ now: 1 })))).toEqual([
            "LoadSession",
            "LoadInstance",
        ]);
        // Until both have answered.
        const out = update(model, Message.LoadedSession({ user: null })).model;
        expect(asks(update(out, Message.Ticked({ now: 1 })))).toEqual(["LoadInstance"]);
        const done = update({ ...out, instance }, Message.Ticked({ now: 1 }));
        expect(asks(done)).toEqual([]);
        expect(done.model.errors[OUTAGE]).toBeUndefined();
    });

    it("waits on when another failure comes in between, such as a proxy's 502", () => {
        const model = update(
            fails(at("/"), "session"),
            Message.FailedRequest({ scope: "session", error: "Bad Gateway", unauthorized: false }),
        ).model;
        expect(model.session).toBe(SESSION.Loading);
        const way = update(
            fails(at("/signin"), "instance"),
            Message.FailedRequest({ scope: "instance", error: "Bad Gateway", unauthorized: false }),
        ).model;
        expect(screenOf(way)).toBe("loading");
    });

    it("checks a setup link again", () => {
        const model = ["session", "instance", "form:setup"].reduce(fails, at("/setup"));
        expect(model.errors["form:setup"]).toBeUndefined();
        expect(asks(update(model, Message.Ticked({ now: 1 })))).toContain("CheckSetupLink");
    });

    it("keeps a signed-in person where they are, and loads all again when it is over", () => {
        const user = { id: "u", email: "a@example.com", name: "A" };
        const model = fails(
            update(at("/notifications"), Message.LoadedSession({ user })).model,
            "overview",
        );
        expect([model.session, screenOf(model)]).toEqual([SESSION.SignedIn, "Notifications"]);
        const over = update(model, Message.LoadedMonitors({ monitors: [] }));
        expect(over.model.errors[OUTAGE]).toBeUndefined();
        expect(asks(over)).toContain("LoadAdmin");
        const noTeam = update(
            model,
            Message.FailedRequest({ scope: "overview", error: "No team", unauthorized: false }),
        ).model;
        expect(noTeam.errors[OUTAGE]).toBeUndefined();
    });
});

const query = async <A>(ask: (sql: postgres.Sql) => Promise<A>): Promise<A> => {
    const sql = postgres(process.env.TEST_DATABASE_URL!, { max: 1 });
    try {
        return await ask(sql);
    } finally {
        await sql.end();
    }
};

/** A sweep that the database left in the middle keeps its lease for a minute, and the next one comes after that. */
const SWEEPS_MS = 90_000;

describeDatabase("a server whose database goes away", () => {
    const children: Child[] = [];
    const port = freePort();
    const base = `http://127.0.0.1:${port}`;
    const open = new Set<Socket>();
    let isUp = true;
    let isRecovering = false;
    let isWatchRefused = false;
    let stored = 0;
    /** Takes a backup and never says so. */
    const store = Bun.serve({
        port: 0,
        idleTimeout: 0,
        fetch: () => {
            stored++;
            return new Promise<Response>(() => {});
        },
    });
    let server: Child;
    let cookie = "";
    const line = createServer((from) => {
        if (!isUp) return void from.destroy();
        if (isRecovering) {
            const said =
                "SFATAL\0VFATAL\0C57P03\0Mthe database system is not yet accepting connections\0\0";
            const size = Buffer.alloc(4);
            size.writeInt32BE(said.length + 4);
            const answer = Buffer.concat([Buffer.from("E"), size, Buffer.from(said)]);
            from.on("error", () => {});
            return void from.once("data", () => from.end(answer));
        }
        const { hostname, port: to } = new URL(process.env.TEST_DATABASE_URL!);
        const there = connect(Number(to) || 5432, hostname);
        for (const [socket, other] of [
            [from, there],
            [there, from],
        ] as const) {
            open.add(socket);
            socket.on("error", () => {});
            socket.on("close", () => {
                open.delete(socket);
                other.destroy();
            });
        }
        there.pipe(from);
        // The first message of a session has its name.
        from.once("data", (first) => {
            if (isWatchRefused && first.includes("wakebird-watch")) return void from.destroy();
            there.write(first);
            from.pipe(there);
        });
    });
    const cut = () => {
        isUp = false;
        for (const socket of open) socket.destroy();
    };
    const ask = (path: string, headers: Record<string, string> = {}, body?: unknown) =>
        fetch(base + path, {
            method: body === undefined ? "GET" : "POST",
            headers: { origin: base, "content-type": "application/json", ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    const signIn = (headers: Record<string, string> = {}, password = "correct horse battery") =>
        ask("/api/auth/sign-in/email", headers, { email: "owner@example.com", password });

    beforeAll(async () => {
        const database = new URL(await prepareDatabase());
        await new Promise<void>((done) => line.listen(0, "127.0.0.1", done));
        database.hostname = "127.0.0.1";
        database.port = String((line.address() as AddressInfo).port);
        server = run(
            children,
            [...BUN, "node_modules/@brickkit/cli/dist/bin.js", "start", "src/app.ts"],
            {
                DATABASE_URL: database.href,
                NODE_ENV: "production",
                PORT: String(port),
                BASE_URL: base,
                AUTH_SECRET: "x".repeat(40),
                UPTIME_EDITION: "self-hosted",
                ADMIN_EMAIL: "owner@example.com",
                ADMIN_PASSWORD: "correct horse battery",
                ...PRIVATE,
                // Shorter than this server is old when a location is looked for, and longer than that takes.
                WAKEBIRD_OFFLINE_AFTER_SEC: "15",
                BACKUP_S3_BUCKET: "b",
                BACKUP_S3_ACCESS_KEY_ID: "k",
                BACKUP_S3_SECRET_ACCESS_KEY: "s",
                BACKUP_S3_ENDPOINT: store.url.origin,
            },
        );
        await untilItAnswers(server, base, 90_000);
        const signedIn = await signIn();
        expect(signedIn.status).toBe(200);
        cookie = signedIn.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .join("; ");
    }, LIMIT);
    afterAll(async () => {
        for (const child of children) child.process.kill("SIGKILL");
        await Promise.all(children.map((child) => child.process.exited));
        for (const socket of open) socket.destroy();
        line.close();
        await store.stop(true);
    });

    it(
        "says so once, answers 503 meanwhile, and goes on with everybody signed in",
        async () => {
            const overview = () => ask("/api/uptime/overview", { cookie });
            expect((await overview()).status).toBe(200);
            const before = server.log().length;
            const said = () => server.log().slice(before).trim().split("\n");
            cut();
            await until("the server notices", 10_000, async () =>
                said().some((l) => l.includes("Cannot reach the database")),
            );
            for (const path of [
                "/api/uptime/overview",
                "/api/uptime/instance?host=x",
                "/api/auth/get-session",
                "/api/v1/monitors",
                "/api/push/aaaaaaaaaaaaaaaaaaaaaa",
            ]) {
                const answer = await ask(path, { cookie, "x-api-key": "uk_abc" });
                expect([path, answer.status]).toEqual([path, 503]);
                expect((await answer.json()).message).toBe(DATABASE_GONE);
            }
            expect((await ask("/_health")).status).toBe(200);
            // Brick looks into the database four times a second, so this would be eight long errors.
            await Bun.sleep(2000);
            expect(said()).toHaveLength(1);
            isUp = true;
            await until("it is back", 10_000, async () => (await overview()).status === 200);
            await until("the log says so", 5000, async () =>
                server.log().includes("The database is back after"),
            );
            expect(server.log()).not.toContain("Failed query");
        },
        LIMIT,
    );

    it(
        "answers 503 when the database goes during Check now",
        async () => {
            const site = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
            try {
                const { id } = await (
                    await ask(
                        "/api/uptime/monitor",
                        { cookie },
                        {
                            name: "slow",
                            url: site.url.href,
                            timeoutMs: 2000,
                            paused: true,
                        },
                    )
                ).json();
                const checking = ask("/api/uptime/check", { cookie }, { id });
                await Bun.sleep(700);
                cut();
                expect((await checking).status).toBe(503);
            } finally {
                isUp = true;
                await site.stop(true);
            }
            await until("it is back", 10_000, async () => {
                const answer = await ask("/api/uptime/overview", { cookie });
                return answer.status === 200;
            });
        },
        LIMIT,
    );

    it(
        "reports no location offline that could not call meanwhile",
        async () => {
            const place = await (
                await ask("/api/uptime/add-location", { cookie }, { name: "Paris" })
            ).json();
            const status = async () =>
                (await (await ask("/api/uptime/locations", { cookie })).json()).items.find(
                    (l: any) => l.id === place.id,
                ).status;
            const sql = postgres(process.env.TEST_DATABASE_URL!, { max: 1 });
            try {
                cut();
                await until(
                    "the server notices",
                    10_000,
                    async () => (await signIn()).status === 503,
                );
                // As after an outage of ten minutes.
                await sql`update locations set last_seen_at = ${Date.now() - 600_000}, protocol = 1
                where id = ${place.id}`;
                isUp = true;
                await until("it is back", 10_000, async () => {
                    const answer = await ask("/api/uptime/overview", { cookie });
                    return answer.status === 200;
                });
                // Two sweeps and more.
                await Bun.sleep(11_000);
                expect(await status()).toBe("online");
                const told =
                    await sql`select 1 from brick_outbox where name = 'uptime.locationOffline'`;
                expect(told).toHaveLength(0);
            } finally {
                isUp = true;
                await sql`delete from locations where id = ${place.id}`;
                await sql.end();
            }
        },
        LIMIT,
    );

    it(
        "does its work again after that",
        async () => {
            const made = await ask(
                "/api/uptime/monitor",
                { cookie },
                {
                    name: "job",
                    url: base,
                    type: "http",
                },
            );
            expect(made.status).toBe(200);
            const { id } = await made.json();
            await until("the monitor is checked", SWEEPS_MS, async () => {
                const { monitors } = await (await ask("/api/uptime/overview", { cookie })).json();
                return monitors.find((m: any) => m.id === id)?.lastCheckedAt !== null;
            });
        },
        LIMIT,
    );

    /** The monitor "job" is made due, and has to be checked. */
    const isChecked = async () => {
        await query((sql) => sql`update monitors set last_checked_at = 1 where name = 'job'`);
        await until("the monitor is checked", SWEEPS_MS, () =>
            query(async (sql) => {
                const [row] =
                    await sql`select last_checked_at as at from monitors where name = 'job'`;
                return Number(row!.at) > 1;
            }),
        );
    };
    const renew = () => {
        for (const socket of open) socket.destroy();
    };
    const readOnly = (value: "on" | "off") =>
        query(async (sql) => {
            await sql`set default_transaction_read_only = off`;
            const [db] = await sql`select current_database() as name`;
            await sql.unsafe(
                `alter database "${db!.name}" set default_transaction_read_only = ${value}`,
            );
        });

    it.each([
        ["in recovery", "not yet accepting connections"],
        ["read-only", "in a read-only transaction"],
    ])(
        "writes one line about a database that is %s",
        async (how, why) => {
            const from = server.log().length;
            try {
                if (how === "read-only") await readOnly("on");
                else isRecovering = true;
                renew();
                await Bun.sleep(6000);
                const said = server.log().slice(from).trim().split("\n");
                expect(said.filter((line) => line.includes(why)).length).toBeLessThan(2);
                // Closing the connections for this test has a line too, and one that they are back.
                expect(said.length).toBeLessThan(4);
            } finally {
                isRecovering = false;
                if (how === "read-only") await readOnly("off");
                renew();
            }
            await isChecked();
        },
        LIMIT,
    );

    it(
        "answers on when only the watch cannot open a session",
        async () => {
            const from = server.log().length;
            try {
                isWatchRefused = true;
                const ended = await query(
                    (sql) => sql`select pg_terminate_backend(pid) from pg_stat_activity
                    where datname = current_database() and application_name = 'wakebird-watch'`,
                );
                expect(ended).toHaveLength(1);
                for (let i = 0; i < 20; i++) {
                    expect((await ask("/api/uptime/overview", { cookie })).status).toBe(200);
                    await Bun.sleep(250);
                }
                expect(server.log().slice(from)).not.toContain("Cannot reach the database");
            } finally {
                isWatchRefused = false;
            }
        },
        LIMIT,
    );

    it(
        "writes what fails in a loop of Brick once, with its query",
        async () => {
            const from = server.log().length;
            const rename = (now: string, then: string) =>
                query((sql) =>
                    sql.unsafe(`alter table brick_outbox rename column ${now} to ${then}`),
                );
            try {
                await rename("last_error", "last_errors");
                await Bun.sleep(4000);
            } finally {
                await rename("last_errors", "last_error");
            }
            const said = server.log().slice(from);
            expect(said.match(/\[Brick events\]/g)).toHaveLength(1);
            expect(said).toContain('from \\"brick_outbox\\"');
            expect(said).not.toContain("Cannot reach the database");
            await isChecked();
        },
        LIMIT,
    );

    it(
        "waits for a table that is locked, with a dashboard open",
        async () => {
            const from = server.log().length;
            const locked = query((sql) =>
                sql.begin(async (tx) => {
                    await tx`lock table monitors in access exclusive mode`;
                    await tx`select pg_sleep(12)`;
                }),
            );
            await Bun.sleep(200);
            // Bun ends a request that is silent for 10 seconds.
            const overview = () => ask("/api/uptime/overview", { cookie }).catch(() => null);
            const asked = Array.from({ length: 12 }, overview);
            await locked;
            await Promise.all(asked);
            expect((await overview())?.status).toBe(200);
            expect(server.log().slice(from)).not.toContain("Cannot reach the database");
            await isChecked();
        },
        LIMIT,
    );

    it.skipIf(!Bun.which("pg_dump"))(
        "checks on after a blink of the database while a backup is slow",
        async () => {
            await query(
                (sql) => sql`update brick_schedules set next_at = now() where name = 'backup'`,
            );
            await until("the backup is on its way", SWEEPS_MS, async () => stored > 0);
            cut();
            await Bun.sleep(2000);
            isUp = true;
            await isChecked();
            const [backup] = await query(
                (sql) => sql`select run_id from brick_schedules where name = 'backup'`,
            );
            expect(backup!.run_id).not.toBeNull();
            expect(server.process.exitCode).toBeNull();
        },
        LIMIT,
    );

    it(
        "has no line for each check that was running when the database went",
        async () => {
            let asked = 0;
            // Holds every check until all are running, however long the sweep takes to come.
            const answer = Promise.withResolvers<void>();
            const site = Bun.serve({
                port: 0,
                idleTimeout: 0,
                fetch: async () => {
                    asked++;
                    await answer.promise;
                    return new Response("ok");
                },
            });
            const names = ["one", "two", "three"];
            try {
                for (const name of names)
                    await ask(
                        "/api/uptime/monitor",
                        { cookie },
                        {
                            name,
                            url: site.url.href,
                            timeoutMs: 60_000,
                            paused: true,
                        },
                    );
                // One statement, so that one sweep takes them together.
                await query(
                    (sql) => sql`update monitors set paused = false where name in ${sql(names)}`,
                );
                await until("all are asked", SWEEPS_MS, async () => asked === 3);
                const from = server.log().length;
                cut();
                await until("the server notices", 10_000, async () =>
                    server.log().slice(from).includes("Cannot reach the database"),
                );
                answer.resolve();
                // They are answered now, and cannot be saved.
                await Bun.sleep(3000);
                expect(server.log().slice(from).trim().split("\n")).toHaveLength(1);
            } finally {
                answer.resolve();
                isUp = true;
                await query((sql) => sql`delete from monitors where name in ${sql(names)}`);
                await site.stop(true);
            }
            await until("it is back", 20_000, async () => {
                const overview = await ask("/api/uptime/overview", { cookie });
                return overview.status === 200;
            });
        },
        LIMIT,
    );

    it("does not warn about the visitor's address, and limits sign-in by it", async () => {
        expect(server.log()).not.toContain("client IP");
        const statuses: number[] = [];
        for (let i = 0; i < 12; i++)
            statuses.push(
                (await signIn({ "x-wakebird-visitor": `8.8.8.${i}` }, "wrong password")).status,
            );
        expect(statuses.at(-1)).toBe(429);
        expect(server.log()).not.toContain("client IP");
    });

    it(
        "stops within 9 seconds while the database hangs",
        async () => {
            for (const socket of open) {
                socket.unpipe();
                socket.pause();
            }
            const from = Date.now();
            server.process.kill("SIGTERM");
            await server.process.exited;
            expect(Date.now() - from).toBeLessThan(9_000);
        },
        LIMIT,
    );
});
