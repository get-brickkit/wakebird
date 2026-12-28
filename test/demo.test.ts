import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq, like } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import postgres from "postgres";
import { DEMO_EMAIL, refusal, seed } from "../scripts/demo";
import { checks, incidents, maintenance, monitors, user } from "../src/db-schema";
import { Probe, ProbeFailed } from "../src/probe";
import { statusOf } from "../web/domain";
import type { MonitorView } from "../web/shared/monitor-view";
import { DATABASE_TIMEOUT_MS, describeDatabase, migrate, TEST_DATABASE_URL } from "./db";
import { open } from "./helpers";

describe("the demo script", () => {
    it("writes to someone else's database only when told to, and only to a disposable one", () => {
        expect(refusal("uptime_kit", 0, false)).toBeNull();
        expect(refusal("uptime_kit", 1, false)).toContain("did not make");
        expect(refusal("uptime_kit", 1, true)).toContain("demo, dev or test");
        expect(refusal("uptime_kit", 0, true)).toContain("demo, dev or test");
        expect(refusal("wk_dev", 1, false)).toContain("did not make");
        for (const name of ["latest", "devices_prod", "contest", "attestation", "demolition"])
            expect(refusal(name, 0, true)).toContain("demo, dev or test");
        for (const name of ["demo", "uptime_dev", "uptime_kit_test", "test-db", "wk_dev_2"])
            expect(refusal(name, 1, true)).toBeNull();
    });
});

describeDatabase("the demo data", () => {
    // Databases of its own: the suite's may have any name, and the name is what is tested.
    const made: Promise<string>[] = [];
    let over = false;
    const at = (name: string) =>
        Object.assign(new URL(TEST_DATABASE_URL!), { pathname: `/${name}` }).href;
    const query = async (database: string, text: string) => {
        const sql = postgres(at(database), { max: 1, onnotice: () => {} });
        try {
            return await sql.unsafe(text);
        } finally {
            await sql.end();
        }
    };
    // The name holds the second it was made, so that a later run can remove what a killed one left.
    const guardName = (kind: "demo" | "prod", second = Math.floor(Date.now() / 1000)) =>
        `wakebird_guard_${second}_${randomBytes(4).toString("hex")}_${kind}`;
    // Only names that guardName makes, and only over an hour old: another database may start the same way.
    const isLeftover = (name: string) => {
        const second = /^wakebird_guard_([0-9]{10})_[0-9a-f]{8}_(demo|prod)$/.exec(name)?.[1];
        return second !== undefined && Number(second) < Date.now() / 1000 - 3600;
    };
    const removeLeftovers = async () => {
        const rows = await query("postgres", "SELECT datname FROM pg_database");
        const old = rows.map((row) => row.datname as string).filter(isLeftover);
        // Without FORCE a database in use is refused, and another run may have dropped it already.
        await Promise.all(
            old.map((name) => query("postgres", `DROP DATABASE ${name}`).catch(() => {})),
        );
    };
    beforeAll(removeLeftovers, DATABASE_TIMEOUT_MS);
    // Noted as the creation starts, so that a test that times out in the middle of one still leaves nothing behind.
    const fresh = (kind: "demo" | "prod") => {
        // A test that timed out runs on, and must not make a database after the cleanup.
        if (over) return new Promise<never>(() => {});
        const name = guardName(kind);
        const created = query("postgres", `CREATE DATABASE ${name}`).then(() => name);
        made.push(created);
        return created;
    };
    it("removes a database that a killed run left over an hour ago, and no newer one", async () => {
        const left = guardName("demo", 1_000_000_000);
        await query("postgres", `CREATE DATABASE ${left}`);
        const recent = await fresh("demo");
        await removeLeftovers();
        const names = (await query("postgres", "SELECT datname FROM pg_database")).map(
            (row) => row.datname,
        );
        expect([names.includes(left), names.includes(recent)]).toEqual([false, true]);
        // Only asked about, not made: nothing would ever remove databases with these names.
        const others = [
            "wakebird_guard_1000000000_mine_keep",
            "wakebird_guard_1000000000_0a1b2c3d_demo_keep",
            "wakebird_guard_0a1b2c3d_demo",
        ];
        expect([left, recent, ...others].map(isLeftover)).toEqual([
            true,
            false,
            false,
            false,
            false,
        ]);
    });
    // All at once: each drop waits for a checkpoint of the server, and drops that wait together share one.
    afterAll(async () => {
        over = true;
        const drop = async (created: Promise<string>) =>
            query("postgres", `DROP DATABASE ${await created} WITH (FORCE)`);
        // Every drop is waited for, also when one of the creations failed.
        const failed = (await Promise.allSettled(made.map(drop))).find(
            (r) => r.status !== "fulfilled",
        );
        if (failed) throw (failed as PromiseRejectedResult).reason;
    }, DATABASE_TIMEOUT_MS);
    const tablesIn = async (database: string) =>
        (await query(database, "SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).map(
            (row) => row.tablename,
        );
    const run = (url: string, reset = false) =>
        seed(url, { reset, baseURL: "http://localhost:5179", secret: "x".repeat(40) });

    it("signs in with the saved session, runs twice, and leaves others' data alone", async () => {
        const url = at(await fresh("demo"));
        await run(url);
        const { state } = await run(url);
        // The app's own migrator finds nothing left to do.
        await migrate(url, join(import.meta.dir, "../drizzle"));

        const app = await open({ databaseUrl: url });
        const own = () => app.db.select().from(monitors).where(like(monitors.id, "demo-%"));
        expect(await own()).toHaveLength(8);

        const cookie = state.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
        const response = await app.send("/api/uptime/overview", "GET", undefined, { cookie });
        expect(response.status).toBe(200);
        expect((await response.json()).monitors).toHaveLength(8);
        const checkout = await app.send("/api/uptime/monitor-detail?id=demo-m3", "GET", undefined, {
            cookie,
        });
        const { locations, incidents, timing } = await checkout.json();
        expect(
            locations.map((l: { name: string; status: string; last: { ok: boolean } }) => [
                l.name,
                l.status,
                l.last.ok,
            ]),
        ).toEqual([
            ["This server", "online", true],
            ["Frankfurt", "online", false],
            ["Mumbai", "online", false],
        ]);
        expect(incidents[0].reason).toStartWith(
            "Down from Frankfurt and Mumbai, up from This server",
        );
        expect(timing.waitMs).toBeGreaterThan(0);
        // The sample addresses do not exist, so a sweep must not turn them all red.
        await app.checkDue(Date.now() + 86_400_000);
        expect((await own()).filter((m: { state: string }) => m.state === "up")).toHaveLength(7);

        const someone = await app.signUp("real@example.com");
        await app.addMonitor(someone);
        const before = await app.db.select().from(monitors);
        await expect(run(url)).rejects.toThrow("did not make");
        expect(await app.db.select().from(monitors)).toHaveLength(before.length);

        await run(url, true);
        expect(await app.db.select().from(monitors)).toHaveLength(8);
        expect((await app.db.select().from(user).where(eq(user.email, DEMO_EMAIL))).length).toBe(1);
        expect(await app.db.select().from(user)).toHaveLength(1);
    });

    it("takes a Check now as a real server does, and still checks nothing by itself", async () => {
        const url = at(await fresh("demo"));
        const { state } = await run(url);
        const app = await open({ databaseUrl: url });
        const cookie = state.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
        const checkNow = async () => {
            const answer = await app.send(
                "/api/uptime/check",
                "POST",
                { id: "demo-m1" },
                {
                    cookie,
                },
            );
            expect(answer.status).toBe(200);
            await app.settle();
        };
        const website = async () => {
            const [row] = await app.db.select().from(monitors).where(eq(monitors.id, "demo-m1"));
            return row!;
        };
        const open_ = async () =>
            (
                await app.db.select().from(incidents).where(eq(incidents.monitorId, "demo-m1"))
            ).filter((i: { resolvedAt: number | null }) => i.resolvedAt === null);
        const alerts = () => app.notifier.sent.map((s) => [s.kind, s.notice.event]).sort();

        app.world.down.add("https://acme.example");
        await checkNow();
        expect((await website()).state).toBe("down");
        expect(await open_()).toHaveLength(1);
        expect(alerts()).toEqual([
            ["email", "monitor.down"],
            ["slack", "monitor.down"],
        ]);

        const recorded = (await app.rows(checks)).length;
        expect(await app.checkDue(Date.now() + 2 * 86_400_000)).toBe(0);
        expect(await app.rows(checks)).toHaveLength(recorded);

        app.world.down.clear();
        app.notifier.sent.length = 0;
        await checkNow();
        expect((await website()).state).toBe("up");
        expect(await open_()).toEqual([]);
        expect(alerts()).toEqual([
            ["email", "monitor.up"],
            ["slack", "monitor.up"],
        ]);
    });

    it("drops an older Check now that ends after a newer one, on a sample monitor too", async () => {
        const url = at(await fresh("demo"));
        const { state } = await run(url);
        const asked = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        let looks = 0;
        // The first look fails, and only after the second has passed.
        const probe = Layer.succeed(Probe, {
            http: () =>
                Effect.suspend(() => {
                    if (looks++ > 0)
                        return Effect.succeed({
                            status: 200,
                            body: "",
                            latencyMs: 5,
                            timing: null,
                        });
                    asked.resolve();
                    return Effect.andThen(
                        Effect.promise(() => released.promise),
                        Effect.fail(new ProbeFailed({ reason: "connection refused" })),
                    );
                }),
        } as any);
        const app = await open({ databaseUrl: url, probe });
        const cookie = state.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
        const checkNow = () => app.send("/api/uptime/check", "POST", { id: "demo-m1" }, { cookie });

        const older = checkNow();
        await asked.promise;
        await Bun.sleep(5);
        expect((await checkNow()).status).toBe(200);
        released.resolve();
        expect((await older).status).toBe(200);

        const [website] = await app.db.select().from(monitors).where(eq(monitors.id, "demo-m1"));
        expect(website!.state).toBe("up");
    });

    it("adds one example of each problem state, and they hold while the app runs", async () => {
        const url = at(await fresh("demo"));
        const { state } = await seed(url, {
            problems: true,
            baseURL: "http://localhost:5179",
            secret: "x".repeat(40),
        });
        // As the real one: the page is asked once a minute at most, so a second look gets the same answer.
        const answered = Date.now();
        const probe = Layer.succeed(Probe, {
            statusPage: () => Effect.succeed({ at: answered, error: "it did not answer" }),
        } as any);
        const app = await open({ databaseUrl: url, probe });
        const cookie = state.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
        const get = async (path: string) => {
            const answer = await app.send(path, "GET", undefined, { cookie });
            expect(answer.status).toBe(200);
            return answer.json();
        };
        const shown = async () => {
            const { monitors: list } = await get("/api/uptime/overview");
            const { items } = await get("/api/uptime/locations");
            return {
                monitors: Object.fromEntries(
                    list
                        .filter((m: MonitorView) => m.group === "Problems")
                        .map((m: MonitorView) => [
                            m.name,
                            m.broken.length > 0 ? "Check broke" : statusOf(m).label,
                        ]),
                ),
                locations: Object.fromEntries(
                    items.map((l: { name: string; status: string }) => [l.name, l.status]),
                ),
                refused: items.flatMap((l: { name: string; lastFailure: unknown }) =>
                    l.lastFailure ? [l.name] : [],
                ),
            };
        };
        const states = {
            monitors: {
                Intranet: "Not checked",
                Search: "Too few answers",
                Reports: "Check broke",
                Webhooks: "Retrying 1/3",
                "New service": "Waiting",
                "Old API": "Paused",
                Billing: "Maintenance",
                "Payment provider": "No answer",
                "Staging certificate": "Up",
            },
            locations: {
                "This server": "online",
                Frankfurt: "online",
                Mumbai: "online",
                Virginia: "offline",
                Sydney: "offline",
                Tokyo: "waiting",
                London: "upgrade",
            },
            refused: ["Virginia"],
        };
        expect(await shown()).toEqual(states);

        const recorded = (await app.rows(checks)).length;
        const later = Date.now() + 86_400_000;
        expect(await app.checkDue(later)).toBe(0);
        await app.sweep(later);
        await app.settle();
        expect(await app.rows(checks)).toHaveLength(recorded);
        expect(app.notifier.sent).toEqual([]);
        expect(await shown()).toEqual(states);

        // Two clicks on "Check now" get one answer of the page, and it is counted once.
        const ofProvider = async () =>
            (await app.db.select().from(checks).where(eq(checks.monitorId, "demo-x8"))).length;
        const before = await ofProvider();
        for (let i = 0; i < 2; i++) {
            const answer = await app.send(
                "/api/uptime/check",
                "POST",
                { id: "demo-x8" },
                {
                    cookie,
                },
            );
            expect(answer.status).toBe(200);
        }
        expect(await ofProvider()).toBe(before + 1);

        const channel = await get("/api/uptime/channel/demo-c2");
        expect(channel.lastFailure.reason).toContain("550 5.1.1");
        expect((await get("/api/uptime/public-status?slug=acme-problems")).overall).toBe(
            "maintenance",
        );

        // Without the option the next run takes them all away again.
        await run(url);
        expect(await app.rows(monitors)).toHaveLength(8);
        expect(await app.rows(maintenance)).toEqual([]);
    });

    it("goes by the database it is connected to, not the one in the address's path", async () => {
        const [demo, prod] = [await fresh("demo"), await fresh("prod")];
        await run(at(prod));
        await query(prod, `UPDATE "user" SET email = 'real@example.com'`);

        await expect(run(`${at(demo)}?database=${prod}`, true)).rejects.toThrow(`"${prod}"`);
        const users = await query(prod, `SELECT email FROM "user"`);
        expect(users.map((row) => row.email)).toEqual(["real@example.com"]);
        expect(await tablesIn(demo)).toEqual([]);
    });

    it("puts nothing into another app's database, with or without --reset", async () => {
        const other = await fresh("demo");
        await query(other, "CREATE TABLE invoices (id int)");
        for (const reset of [false, true])
            await expect(run(at(other), reset)).rejects.toThrow("not a Wakebird database");
        expect(await tablesIn(other)).toEqual(["invoices"]);
    });
});
