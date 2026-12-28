import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterAll, beforeAll, expect, it } from "bun:test";
import postgres from "postgres";
import { endLeftClaims } from "../src/left-claims";
import { describeDatabase, migrate, prepareDatabase, releaseDatabase } from "./db";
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

/** Docker kills after 10 seconds. */
const STOPS_IN_MS = 9_000;
/** A lease of Brick lasts 60 seconds after a kill. */
const SOON_MS = 25_000;

/** Takes connections and requests, and never answers. */
const silentSite = async () => {
    const open = new Set<Socket>();
    const site = { asked: 0, hanging: () => open.size, url: "", close: () => {} };
    const server = createServer((socket) => {
        open.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => open.delete(socket));
        socket.once("data", () => site.asked++);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    site.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    site.close = () => {
        for (const socket of open) socket.destroy();
        server.close();
    };
    return site;
};

describeDatabase("a server that stops, or is killed, during a check", () => {
    const children: Child[] = [];
    const port = freePort();
    const base = `http://127.0.0.1:${port}`;
    let database = "";
    let cookie = "";
    let silent: Awaited<ReturnType<typeof silentSite>>;
    let hook: Awaited<ReturnType<typeof silentSite>>;
    let quick: Bun.Server<undefined>;
    let broken = false;
    let quickAsked = 0;
    let server: Child;

    /** Its session is closed at once: one that stays open could be a second server. */
    const query = async (text: string): Promise<any[]> => {
        const sql = postgres(database, { max: 1 });
        try {
            return await sql.unsafe(text);
        } finally {
            await sql.end();
        }
    };
    const launch = (onPort = port) =>
        run(children, [...BUN, "node_modules/@brickkit/cli/dist/bin.js", "start", "src/app.ts"], {
            DATABASE_URL: database,
            PORT: String(onPort),
            BASE_URL: base,
            AUTH_SECRET: "x".repeat(40),
            UPTIME_EDITION: "self-hosted",
            ADMIN_EMAIL: "owner@example.com",
            ADMIN_PASSWORD: "correct horse battery",
            ...PRIVATE,
        });
    const boot = async () => {
        server = launch();
        await untilItAnswers(server, base, 90_000);
    };
    const call = async (path: string, body: unknown, method = "POST") => {
        const response = await fetch(base + path, {
            method,
            headers: { "content-type": "application/json", origin: base, cookie },
            body: JSON.stringify(body),
        });
        const json = (await response.json()) as any;
        if (!response.ok) throw new Error(`${path}: ${JSON.stringify(json)}`);
        return json;
    };
    const add = async (name: string, url: string, more: Record<string, unknown> = {}) =>
        (
            await call("/api/uptime/monitor", {
                name,
                url,
                intervalSec: 30,
                timeoutMs: 30_000,
                retries: 0,
                ...more,
            })
        ).id as string;
    const dueNow = () =>
        query("update monitors set last_checked_at = 1 where not paused and round_at is null");
    const inHand = async () => {
        const [row] = await query("select run_id from brick_schedules where name = 'check-due'");
        return row!.run_id as string | null;
    };
    const terminate = async (child: Child) => {
        const from = Date.now();
        child.process.kill("SIGTERM");
        const code = await Promise.race([child.process.exited, Bun.sleep(40_000)]);
        return { code, ms: Date.now() - from };
    };
    /** A server that runs, and two monitors whose site hangs, whichever tests ran before. */
    const given = async () => {
        if (server.process.exitCode !== null || server.process.signalCode !== null) await boot();
        const [row] = await query("select count(*)::int as n from monitors");
        if (row!.n > 0) return;
        const place = await call("/api/uptime/add-location", { name: "Frankfurt" });
        await query(`update locations set protocol = 1, last_seen_at = ${Date.now() + 600_000}
            where id = '${place.id}'`);
        await add("shop", quick.url.href);
        await add("hangs", silent.url, { paused: true });
        await add("hangs in a round", silent.url, {
            locationIds: ["server", place.id],
            paused: true,
        });
        // Both at once, so that one sweep takes them together.
        await query("update monitors set paused = false where name like 'hangs%'");
    };
    const kill = async (child: Child) => {
        child.process.kill("SIGKILL");
        await child.process.exited;
    };

    beforeAll(async () => {
        silent = await silentSite();
        hook = await silentSite();
        quick = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: () => {
                quickAsked++;
                return new Response("hello", { status: broken ? 500 : 200 });
            },
        });
        database = await prepareDatabase();
        await boot();
        const signedIn = await until("the first user", 30_000, async () => {
            const response = await fetch(`${base}/api/auth/sign-in/email`, {
                method: "POST",
                headers: { "content-type": "application/json", origin: base },
                body: JSON.stringify({
                    email: "owner@example.com",
                    password: "correct horse battery",
                }),
            });
            return response.ok && response;
        });
        cookie = signedIn.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .join("; ");
    }, LIMIT);
    afterAll(async () => {
        for (const { process: child } of children) child.kill("SIGKILL");
        await Promise.all(children.map(({ process: child }) => child.exited));
        silent?.close();
        hook?.close();
        quick?.stop(true);
    });

    it(
        "stops in seconds while sites and an alert channel hang, and counts none of it",
        async () => {
            const channel = await call("/api/uptime/channel", {
                name: "hook",
                kind: "webhook",
                config: { url: hook.url },
            });
            await given();
            await query(`update monitors set channel_ids = '["${channel.id}"]'`);
            await until("both checks to hang", 60_000, async () => silent.hanging() >= 2);
            await until("the shop to be up", 60_000, async () => {
                const [row] = await query("select state from monitors where name = 'shop'");
                return row!.state === "up";
            });
            broken = true;
            await call("/api/uptime/check", {
                id: (await query("select id from monitors where name = 'shop'"))[0]!.id,
            });
            await until("the alert to be on its way", 30_000, async () => hook.asked === 1);

            expect(silent.hanging()).toBeGreaterThanOrEqual(2);
            const { code, ms } = await terminate(server);
            expect({ code, inTime: ms < STOPS_IN_MS }).toEqual({ code: 0, inTime: true });

            expect(
                await query(`select name, state, failures, failing_since, last_checked_at, round_at
                    from monitors where name like 'hangs%' order by name`),
            ).toEqual(
                ["hangs", "hangs in a round"].map((name) => ({
                    name,
                    state: "pending",
                    failures: 0,
                    failing_since: null,
                    last_checked_at: null,
                    round_at: null,
                })),
            );
            const [left] = await query(`select
                (select count(*)::int from checks c join monitors m on m.id = c.monitor_id where m.name like 'hangs%') as checks,
                (select count(*)::int from daily_stats d join monitors m on m.id = d.monitor_id where m.name like 'hangs%') as days,
                (select count(*)::int from incidents i join monitors m on m.id = i.monitor_id where m.name like 'hangs%') as incidents,
                (select count(*)::int from location_checks) as asked,
                (select count(*)::int from notification_log) as sent,
                (select count(*)::int from brick_schedules where run_id is not null) as leases`);
            expect(left).toEqual({
                checks: 0,
                days: 0,
                incidents: 0,
                asked: 0,
                sent: 0,
                leases: 0,
            });
            // No answer came, so the alert goes out again, and this stop used up none of its tries.
            expect(
                await query("select status, attempts from brick_outbox where listener = 'notify'"),
            ).toEqual([{ status: "pending", attempts: 0 }]);

            const asked = silent.asked;
            await boot();
            await until(
                "the checks that were cut off",
                SOON_MS,
                async () => silent.asked >= asked + 2,
            );
            await until("the alert again", SOON_MS, async () => hook.asked >= 2);
        },
        LIMIT * 2,
    );

    it(
        "goes on in seconds after a kill, and leaves a mail alone that may have been sent",
        async () => {
            await given();
            await dueNow();
            await until("the checks to hang", 60_000, async () => silent.hanging() >= 2);
            await until("a claim", 30_000, async () => (await inHand()) !== null);
            await kill(server);
            expect(await inHand()).not.toBeNull();
            const claimed = (listener: string, name: string, payload: unknown) =>
                query(`insert into brick_outbox
                    (id, event_id, listener, name, payload, occurred_at, status, attempts, available_at, claimed_at)
                    values ('${listener}-1', '${listener}-1', '${listener}', '${name}', '${JSON.stringify(payload)}',
                        now(), 'claimed', 1, now(), now())`);
            await claimed("announce-subscribers", "statusPost.create", {
                row: { pageId: "gone", title: "Slow", body: "", severity: "info", resolved: false },
            });
            await claimed("mail-subscriber", "uptime.subscriberMail", {
                subscriberId: "gone",
                update: null,
            });
            await query("update monitors set last_checked_at = 1 where name = 'shop'");
            const asked = { silent: silent.asked, quick: quickAsked };

            const from = Date.now();
            await boot();
            await until("all checks to go on", SOON_MS - (Date.now() - from), async () => {
                return silent.asked >= asked.silent + 2 && quickAsked > asked.quick;
            });
            const statusOf = async (id: string) =>
                (await query(`select status from brick_outbox where id = '${id}'`))[0]!.status;
            await until(
                "the announcement",
                SOON_MS,
                async () => (await statusOf("announce-subscribers-1")) === "delivered",
            );
            expect(await statusOf("mail-subscriber-1")).toBe("claimed");
        },
        LIMIT * 2,
    );

    it(
        "takes nothing from a server that is alive and slow",
        async () => {
            await given();
            // Checks of the test before may hang for half a minute more. A stop ends them.
            await terminate(server);
            await boot();
            await dueNow();
            await until("the checks to hang", 60_000, async () => silent.hanging() >= 2);
            const run = await until("a claim", 30_000, inHand);
            const asked = silent.asked;
            // It does not get a single moment to say that it is alive.
            server.process.kill("SIGSTOP");
            const second = freePort();
            const other = launch(second);
            try {
                await untilItAnswers(other, `http://127.0.0.1:${second}`, 90_000);
                // Two looks of the scheduler, which come every 5 seconds.
                await Bun.sleep(11_000);
                expect(await inHand()).toBe(run);
                expect(silent.asked).toBe(asked);
            } finally {
                server.process.kill("SIGCONT");
                await kill(other);
            }
        },
        LIMIT * 2,
    );
});

const ask = async (database: string, text: string): Promise<any[]> => {
    const sql = postgres(database, { max: 1 });
    try {
        return await sql.unsafe(text);
    } finally {
        await sql.end();
    }
};
const leftSchedule = (name: string) => `insert into brick_schedules
    (name, spec, slot, next_at, attempts, trigger, run_id, started_at, lease_until, runs)
    values ('${name}', '', now(), now(), 1, 'schedule', 'r', now(), now() + interval '1 minute', '[]')`;

describeDatabase("the claims that a killed server left", () => {
    it("run out by themselves after a few kills, so that quick ones use up no last try", async () => {
        const database = await prepareDatabase();
        for (const attempts of [1, 3, 4, 7])
            await ask(
                database,
                `insert into brick_outbox
                    (id, event_id, listener, name, payload, occurred_at, status, attempts, available_at, claimed_at)
                    values ('${attempts}', 'e', 'notify', 'uptime.monitorDown', '{}', now(), 'claimed', ${attempts}, now(), now())`,
            );
        for (const name of ["check-due", "location-sweep", "backup"])
            await ask(database, leftSchedule(name));
        await endLeftClaims(database);
        const free = async (text: string) => (await ask(database, text)).map((row) => row.id);
        expect(
            await free(
                "select id from brick_outbox where claimed_at < now() - interval '1 hour' order by id",
            ),
        ).toEqual(["1", "3"]);
        expect(
            await free(
                "select name as id from brick_schedules where lease_until < now() order by name",
            ),
        ).toEqual(["check-due", "location-sweep"]);
    });

    it("stay while a server of another database user is connected", async () => {
        const database = await prepareDatabase();
        await ask(database, leftSchedule("check-due"));
        const role = `${new URL(database).pathname.slice(1)}_other`;
        const drop = `do $$ begin if exists (select 1 from pg_roles where rolname = '${role}') then
            drop owned by "${role}"; drop role "${role}"; end if; end $$`;
        await ask(database, drop);
        // Not a superuser, so Postgres hides from it what kind of session the other one is.
        await ask(database, `create role "${role}" login password 'other'`);
        await ask(
            database,
            `grant select, insert, update, delete on all tables in schema public to "${role}"`,
        );
        const other = new URL(database);
        other.username = role;
        other.password = "other";
        const held = async () =>
            (await ask(database, "select lease_until > now() as held from brick_schedules"))[0]!
                .held;
        try {
            const living = postgres(database, { max: 1 });
            await living`select 1`;
            await endLeftClaims(other.href);
            await living.end();
            expect(await held()).toBe(true);
            await endLeftClaims(other.href);
            expect(await held()).toBe(false);
        } finally {
            await ask(database, drop);
        }
    });

    it("stay when a pooler lends a session that a living server may use too", async () => {
        const database = await prepareDatabase();
        await ask(database, leftSchedule("check-due"));
        const held = async () =>
            (await ask(database, "select lease_until > now() as held from brick_schedules"))[0]!
                .held;
        // A session that was there before this start wanted one.
        await endLeftClaims(database, undefined, performance.now() + 60_000);
        expect(await held()).toBe(true);
        await endLeftClaims(database);
        expect(await held()).toBe(false);
    });
});

describeDatabase("a server that is asked to stop while it starts", () => {
    /** The entry by itself listens to no signal, as the executable until it serves. */
    const start = (children: Child[], database: string) =>
        run(children, [...BUN, "src/app.ts"], {
            DATABASE_URL: database,
            AUTH_SECRET: "x".repeat(40),
            UPTIME_EDITION: "self-hosted",
            UPTIME_MIGRATIONS_DIR: "drizzle",
        });
    const stop = async ({ process: child }: Child) => {
        child.kill("SIGTERM");
        return Promise.race([child.exited, Bun.sleep(5_000)]);
    };

    it("leaves at once while it looks for claims", async () => {
        const children: Child[] = [];
        const database = await prepareDatabase();
        await ask(database, leftSchedule("check-due"));
        // Somebody else is there, so it looks for three seconds.
        const other = postgres(database, { max: 1 });
        try {
            await other`select 1`;
            const child = start(children, database);
            await until("the look", 30_000, async () => child.log().includes("Migrations applied"));
            expect(await stop(child)).toBe(0);
        } finally {
            for (const { process: child } of children) child.kill("SIGKILL");
            await other.end();
        }
    });

    it("leaves in the middle of the migrations, and none of them is half applied", async () => {
        const children: Child[] = [];
        const database = await releaseDatabase();
        const all = readdirSync("drizzle").sort();
        const older = mkdtempSync(join(tmpdir(), "wakebird-migrations-"));
        for (const name of all.slice(0, -3))
            cpSync(join("drizzle", name), join(older, name), { recursive: true });
        await migrate(database, older);
        const state = async () => {
            const [row] = await ask(
                database,
                `select (select count(*)::int from drizzle.__drizzle_migrations) as done,
                    to_regclass('brick_outbox_waiting') is not null as "hasIndex"`,
            );
            return row;
        };
        const before = await state();
        const blocker = postgres(database, { max: 1 });
        try {
            // The last migration waits for this table, after the others of its transaction.
            await blocker`begin`;
            await blocker`lock table maintenance`;
            const child = start(children, database);
            await until("the migrations to wait", 30_000, async () => {
                const [row] =
                    await blocker`select count(*)::int as n from pg_locks where not granted
                    and relation = 'maintenance'::regclass`;
                return row!.n > 0;
            });
            expect(await stop(child)).toBe(0);
            await blocker`rollback`;
            await blocker.end();
            expect(await state()).toEqual(before);
            await migrate(database, "drizzle");
            expect(await state()).toEqual({ done: all.length, hasIndex: true });
        } finally {
            for (const { process: child } of children) child.kill("SIGKILL");
            await blocker.end();
            rmSync(older, { recursive: true });
        }
    });
});

describeDatabase("a check location that stops during a check", () => {
    it(
        "gives the check back, and the next one at the same place does it",
        async () => {
            const site = await silentSite();
            const children: Child[] = [];
            const calls: any[] = [];
            const job = {
                lease: crypto.randomUUID(),
                monitor: { type: "tcp", url: "", host: "", port: 0, timeoutMs: 30_000 },
            };
            const server = Bun.serve({
                port: 0,
                hostname: "127.0.0.1",
                fetch: async (request) => {
                    calls.push(await request.json());
                    const jobs =
                        calls.length === 1
                            ? [
                                  {
                                      ...job,
                                      monitor: {
                                          ...job.monitor,
                                          type: "http",
                                          url: site.url,
                                          method: "GET",
                                          headers: [],
                                          body: "",
                                          keyword: "",
                                          jsonPath: "",
                                          acceptedStatus: "200-399",
                                      },
                                  },
                              ]
                            : [];
                    return Response.json({ jobs, waitMs: 60_000 });
                },
            });
            try {
                const worker = run(children, [...BUN, "src/app.ts"], {
                    WAKEBIRD_ROLE: "worker",
                    WAKEBIRD_SERVER: `http://127.0.0.1:${server.port}`,
                    WAKEBIRD_WORKER_TOKEN: "wbw_test",
                    ...PRIVATE,
                });
                await until("the check to hang", 60_000, async () => site.asked === 1);
                const from = Date.now();
                worker.process.kill("SIGTERM");
                expect(await worker.process.exited).toBe(0);
                expect(Date.now() - from).toBeLessThan(STOPS_IN_MS);
                expect(calls.at(-1)).toMatchObject({
                    slots: 0,
                    results: [],
                    broken: [],
                    returned: [job.lease],
                });
            } finally {
                for (const { process: child } of children) child.kill("SIGKILL");
                server.stop(true);
                site.close();
            }
        },
        LIMIT,
    );
});
