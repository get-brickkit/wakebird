import { afterAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { checks, locations, monitorAlerts, monitors, outbox, schedules } from "../src/schema";
import { makeClockJump } from "../src/clock-jump";
import { PROTOCOL } from "../src/protocol";
import { isStranded } from "../src/schedule-clock";
import { hearAgain, hearPushesFrom, hearsPushesFrom } from "../src/silence";
import { describeDatabase, prepareDatabase } from "./db";
import { open } from "./helpers";
import { BUN, freePort, run, until, untilItAnswers, type Child } from "./locations-system";

const DAY = 86_400_000;

describe("a clock that was ahead", () => {
    const MIN = 60_000;
    const clock = () => {
        const at = { wall: 1e12, steady: 0 };
        const jump = makeClockJump(
            () => at.wall,
            () => at.steady,
        );
        const pass = (ms: number, jumped = 0) => {
            at.steady += ms;
            at.wall += ms + jumped;
            return jump.isRecent();
        };
        return { jump, pass };
    };

    it("is looked for after the start, and after it was set back", () => {
        const { pass } = clock();
        expect(pass(15_000)).toBe(true);
        expect(pass(3 * MIN)).toBe(false);
        expect(pass(5000, -90 * MIN)).toBe(true);
        expect(pass(3 * MIN)).toBe(false);
        // A second or two, or forwards, leaves nothing behind.
        expect(pass(5000, -20_000)).toBe(false);
        expect(pass(5000, 90 * MIN)).toBe(false);
    });

    it("is put right at most once an hour", () => {
        const { jump, pass } = clock();
        expect(pass(5000)).toBe(true);
        jump.settled();
        expect(pass(5000)).toBe(false);
        expect(pass(5000, -90 * MIN)).toBe(false);
        expect(pass(61 * MIN)).toBe(true);
    });

    it("is looked for once an hour, for a server that wrote such times and is gone", () => {
        const { jump, pass } = clock();
        expect(pass(3 * MIN)).toBe(false);
        expect(pass(30 * MIN)).toBe(false);
        expect(pass(28 * MIN)).toBe(true);
        jump.settled();
        expect(pass(5000)).toBe(false);
        expect(pass(59 * MIN)).toBe(false);
        expect(pass(2 * MIN)).toBe(true);
    });
});

describe("a schedule after a clock that was ahead", () => {
    const now = Date.parse("2027-01-10T03:16:59Z");
    const schedule = { cron: "17 3 * * *", timeZone: "UTC", enabled: true, running: false };
    const at = (nextRunAt: string, more = {}) =>
        isStranded({ ...schedule, nextRunAt, ...more }, now);

    it("is stranded when it waits for longer than its next time", () => {
        expect(at("2027-01-12T03:17:00Z")).toBe(true);
        expect(at("2027-01-10T03:18:20Z", { cron: "*/5 * * * * *" })).toBe(true);
    });

    it("is not when another server is ahead by seconds and has just run it", () => {
        expect(at("2027-01-10T03:17:00Z")).toBe(false);
        expect(at("2027-01-11T03:17:00Z")).toBe(false);
        expect(at("2027-01-10T03:17:20Z", { cron: "*/5 * * * * *" })).toBe(false);
    });

    it("is not while it runs or when it is off", () => {
        expect(at("2027-01-12T03:17:00Z", { running: true })).toBe(false);
        expect(at("2027-01-12T03:17:00Z", { enabled: false })).toBe(false);
    });
});

describeDatabase("monitors after a clock that was ahead", () => {
    const start = async (fields: Record<string, unknown> = {}) => {
        const x = await open({ dispatch: { timer: false } });
        const a = await x.signUp();
        const { id } = await x.addMonitor(a, fields);
        const row = async () =>
            (
                await x.db.select().from(monitors).where(eq(monitors.id, id))
            )[0] as typeof monitors.$inferSelect;
        const set = (values: Partial<typeof monitors.$inferInsert>) =>
            x.db.update(monitors).set(values).where(eq(monitors.id, id));
        const count = async () =>
            (await x.db.select().from(checks).where(eq(checks.monitorId, id))).length;
        return { x, a, id, row, set, count };
    };

    it("are checked at once, and then on their usual rhythm", async () => {
        const { x, row, set, count } = await start();
        await set({ lastCheckedAt: Date.now() + 2 * DAY });
        const before = Date.now();
        expect(await x.checkDue()).toBe(1);
        expect(await count()).toBe(1);
        expect((await row()).lastCheckedAt).toBeWithin(before, Date.now() + 1);
        expect(await x.checkDue()).toBe(0);
        expect(await x.checkDue(Date.now() + 61_000)).toBe(1);
    });

    it("wait as ever when another server is ahead by seconds", async () => {
        const { x, row, set } = await start();
        const lastCheckedAt = Date.now() + 20_000;
        await set({ lastCheckedAt });
        expect(await x.checkDue()).toBe(0);
        expect((await row()).lastCheckedAt).toBe(lastCheckedAt);
    });

    it("are left alone when another server is ahead by more, except once after the start", async () => {
        const { x, set, count } = await start();
        const byOther = () => set({ lastCheckedAt: Date.now() + 90_000 });
        await byOther();
        expect(await x.checkDue()).toBe(1);
        for (let i = 0; i < 5; i++) {
            await byOther();
            expect(await x.checkDue()).toBe(0);
        }
        expect(await count()).toBe(1);
    });

    it("are not down for a push that nobody could take while the database was away", async () => {
        const { x, row, set } = await start({ type: "push", url: "", retries: 0 });
        const old = { lastCheckedAt: Date.now() - 600_000, state: "up" as const };
        await set(old);
        try {
            // A database that only restarted takes no time from a job that runs once a day.
            hearAgain(5_000);
            expect(hearsPushesFrom()).toBe(0);
            hearAgain(600_000);
            expect(await x.checkDue()).toBe(0);
            expect((await row()).state).toBe("up");
            // Its silence counts from then.
            expect(await x.checkDue(Date.now() + 75_000)).toBe(1);
            expect((await row()).state).toBe("down");
        } finally {
            hearPushesFrom(0);
        }
    });

    it("get an hour at most after an outage, so that a nightly one hides no dead nightly job", async () => {
        const HOUR = 3_600_000;
        const { x, row, set } = await start({ type: "push", url: "", intervalSec: 86_400 });
        await set({ retries: 0, state: "up" });
        /** Whether it is down so long after the outage, when its last push was so long before that. */
        const isDown = async (pushedMs: number, afterMs: number) => {
            const end = Date.now();
            await set({
                lastCheckedAt: end - pushedMs,
                state: "up",
                failures: 0,
                failingSince: null,
            });
            hearAgain(40_000, end);
            await x.checkDue(end + afterMs);
            return (await row()).state === "down";
        };
        try {
            // It fell due during the outage.
            expect(await isDown(DAY + 20_000, 0)).toBe(false);
            expect(await isDown(DAY + 20_000, HOUR - 60_000)).toBe(false);
            expect(await isDown(DAY + 20_000, HOUR + 60_000)).toBe(true);
            // It is due three hours later, and an hour after the outage is not late.
            expect(await isDown(DAY - 3 * HOUR, HOUR + 60_000)).toBe(false);
            expect(await isDown(DAY - 3 * HOUR, 3 * HOUR - 60_000)).toBe(false);
            expect(await isDown(DAY - 3 * HOUR, 3 * HOUR + 60_000)).toBe(true);
            // One with a minute gets its minute.
            await set({ intervalSec: 60 });
            expect(await isDown(90_000, 60_000)).toBe(false);
            expect(await isDown(90_000, 75_000)).toBe(true);
            // The same after a restart: `lookBack` sets the end.
            await set({
                intervalSec: 86_400,
                lastCheckedAt: Date.now() - DAY - 20_000,
                state: "up",
            });
            const at = new Date(Date.now() - 40_000);
            const slot = {
                spec: "",
                slot: at,
                nextAt: at,
                attempts: 0,
                trigger: "schedule",
                runs: [],
            };
            await x.db.insert(schedules).values({ ...slot, name: "check-due", lastSuccessAt: at });
            hearPushesFrom(0);
            expect(await x.checkDue()).toBe(0);
            await x.db.update(schedules).set({ lastSuccessAt: new Date() });
            expect(await x.checkDue(Date.now() + HOUR + 60_000)).toBe(1);
        } finally {
            hearPushesFrom(0);
        }
    });

    it("are not down for a push that nobody could take while no server ran", async () => {
        for (const [awayMs, isDue] of [
            [600_000, 0],
            [5_000, 1],
        ] as const) {
            const { x, set } = await start({ type: "push", url: "", retries: 0 });
            await set({ lastCheckedAt: Date.now() - 1_200_000 });
            const at = new Date(Date.now() - awayMs);
            await x.db.insert(schedules).values({
                name: "check-due",
                spec: "",
                slot: at,
                nextAt: at,
                attempts: 0,
                trigger: "schedule",
                runs: [],
                lastSuccessAt: at,
            });
            try {
                expect([awayMs, await x.checkDue()]).toEqual([awayMs, isDue]);
            } finally {
                hearPushesFrom(0);
            }
        }
    });

    it("are down for a push that did not come, also while the sweep of the locations keeps failing", async () => {
        const { x, row, set } = await start({ type: "push", url: "", retries: 0 });
        const old = new Date(Date.now() - 600_000);
        await set({ lastCheckedAt: old.getTime(), state: "up" });
        const slot = {
            spec: "",
            slot: old,
            nextAt: old,
            attempts: 0,
            trigger: "schedule",
            runs: [],
        };
        await x.db.insert(schedules).values([
            { ...slot, name: "location-sweep", lastSuccessAt: old },
            { ...slot, name: "check-due", lastSuccessAt: new Date() },
        ]);
        hearPushesFrom(0);
        await x.sweep();
        await x.checkDue();
        expect((await row()).state).toBe("down");
    });

    it("have no location that is offline because nobody swept", async () => {
        const { x, a } = await start();
        const place = await a.call("/api/uptime/add-location", { name: "Paris" });
        const old = new Date(Date.now() - 600_000);
        const seen = { lastSeenAt: old.getTime(), protocol: PROTOCOL };
        await x.db.update(locations).set(seen).where(eq(locations.id, place.id));
        const slot = {
            spec: "",
            slot: old,
            nextAt: old,
            attempts: 0,
            trigger: "schedule",
            runs: [],
        };
        const row = { ...slot, name: "location-sweep", lastSuccessAt: old };
        await x.db.insert(schedules).values(row);
        const told = async () => (await x.rows(outbox)).length;
        try {
            // Long after the start, and right after an outage that the watch has not seen the end of.
            hearAgain(600_000, Date.now() - 600_000);
            await x.sweep(Date.now() + 50_000);
            expect(await told()).toBe(0);
            await x.db.update(schedules).set({ lastSuccessAt: new Date() });
            await x.sweep(Date.now() + 61_000);
            expect(await told()).toBe(1);
        } finally {
            hearPushesFrom(0);
        }
    });

    it("are not down for a push that could not come yet", async () => {
        const { x, row, set, count } = await start({ type: "push", url: "" });
        await set({ lastCheckedAt: Date.now() + 2 * DAY, createdAt: Date.now() - 9 * DAY });
        expect(await x.checkDue()).toBe(0);
        expect([await count(), (await row()).state]).toEqual([0, "pending"]);
        // Its silence counts from now.
        expect(await x.checkDue(Date.now() + 75_000)).toBe(1);
    });

    it("do not hold back an alert of Alertmanager until then", async () => {
        const { x, id, a, row, set } = await start({ type: "alertmanager", url: "", retries: 0 });
        const ahead = Date.now() + 2 * DAY;
        await x.db.insert(monitorAlerts).values({
            id: "alert",
            orgId: a.orgId,
            monitorId: id,
            name: "DiskFull",
            summary: "",
            labels: {},
            matches: true,
            matchedBy: "",
            startsAt: Date.now() - 1000,
            endsAt: Date.now() - 500,
            seenAt: ahead,
        });
        await set({ lastCheckedAt: ahead, alertLastCallAt: Date.now() });
        await x.checkDue();
        expect((await row()).lastCheckedAt).toBeLessThan(Date.now() + 60_000);
        const [alert] = await x.db.select().from(monitorAlerts);
        expect(alert.seenAt).toBeLessThan(Date.now() + 60_000);
    });

    it("end an outage that began in the future without a negative time", async () => {
        const { x, set } = await start();
        const ahead = Date.now() + 2 * DAY;
        await set({ state: "down", failures: 3, failingSince: ahead, lastCheckedAt: ahead });
        await x.checkDue();
        const [up] = (await x.rows(outbox)) as { name: string; payload: any }[];
        expect([up!.name, up!.payload.durationMs]).toEqual(["uptime.monitorUp", 0]);
    });

    it("take a push again", async () => {
        const { x, row, set, count } = await start({ type: "push", url: "" });
        await set({ lastCheckedAt: Date.now() + 2 * DAY });
        await x.checkDue();
        await Bun.sleep(5);
        const pushed = await x.send(`/api/push/${(await row()).pushToken}`, "GET");
        expect(pushed.status).toBe(200);
        expect([await count(), (await row()).state]).toEqual([1, "up"]);
    });

    it("are asked from their locations again, whether a round was open or not", async () => {
        const ahead = Date.now() + 2 * DAY;
        for (const times of [
            { roundAt: ahead, roundDeadline: ahead + 20_000 },
            { roundAt: null, roundDeadline: ahead },
            { roundAt: null, undecidedAt: ahead, undecidedMs: 1 },
            { roundAt: null, lastCheckedAt: ahead },
        ]) {
            const { x, a, id, row, set, count } = await start();
            const place = await a.call("/api/uptime/add-location", { name: "Paris" });
            await a.raw(
                `/api/uptime/monitor/${id}`,
                { data: { locationIds: ["server", place.id] } },
                "PATCH",
            );
            await set({ lastCheckedAt: 1, ...times });
            expect(await x.checkDue()).toBe(1);
            expect(await count()).toBe(1);
            expect(await row()).toMatchObject({ roundAt: null, state: "up" });
        }
    });

    it("repeat the alert of an outage again", async () => {
        const { x, row, set, id } = await start({ retries: 0, resendMinutes: 10 });
        x.world.down.add?.("https://site.test/");
        const at = Date.now();
        await set({
            state: "down",
            failures: 3,
            failingSince: at - DAY,
            lastAlertAt: at + 2 * DAY,
            lastCheckedAt: at + 2 * DAY,
        });
        await x.checkDue();
        expect((await row()).lastAlertAt).toBeLessThan(at + 60_000);
        await x.db.delete(outbox);
        await x.checkDue(at + 11 * 60_000);
        const events = ((await x.rows(outbox)) as { name: string; payload: any }[]).filter(
            (e) => e.payload.monitorId === id,
        );
        expect(new Set(events.map((e) => e.name))).toEqual(new Set(["uptime.monitorReminder"]));
    });

    it("of the sample data stay as they are", async () => {
        const { x, a, id, count } = await start();
        const lastCheckedAt = Date.now() + 3650 * DAY;
        await x.db
            .update(monitors)
            .set({ id: "demo-m1", lastCheckedAt })
            .where(eq(monitors.id, id));
        expect(await x.checkDue()).toBe(0);
        await a.call("/api/uptime/check", { id: "demo-m1" });
        const [sample] = await x.db.select().from(monitors);
        expect(sample.lastCheckedAt).toBe(lastCheckedAt);
        expect(await count()).toBe(0);
        expect(await x.rows(checks)).toHaveLength(1);
    });
});

describeDatabase("a server whose clock was ahead", () => {
    const children: Child[] = [];
    afterAll(async () => {
        for (const child of children) child.process.kill("SIGKILL");
        await Promise.all(children.map((child) => child.process.exited));
    });

    it("runs its schedules again, the sweep of due checks too", async () => {
        const database = await prepareDatabase();
        const sql = postgres(database, { max: 1 });
        const port = freePort();
        const server = run(
            children,
            [...BUN, "node_modules/@brickkit/cli/dist/bin.js", "start", "src/app.ts"],
            {
                DATABASE_URL: database,
                PORT: String(port),
                BASE_URL: `http://127.0.0.1:${port}`,
                AUTH_SECRET: "x".repeat(40),
                UPTIME_EDITION: "self-hosted",
            },
        );
        try {
            await untilItAnswers(server, `http://127.0.0.1:${port}`, 60_000);
            const next = async () =>
                (await sql`select name, next_at from brick_schedules order by name`) as unknown as {
                    name: string;
                    next_at: Date;
                }[];
            await until("the schedules have their times", 20_000, async () =>
                (await next()).some((s) => s.name === "check-due"),
            );
            await sql`update brick_schedules set next_at = now() + interval '2 days'
                where run_id is null`;
            await until("every schedule has a time that it can have", 60_000, async () =>
                (await next()).every((s) => s.next_at.getTime() < Date.now() + DAY + 60_000),
            );
            await until("the server says so", 5000, async () =>
                server.log().includes("waited for a time in the future"),
            );
        } finally {
            await sql.end();
        }
    }, 120_000);
});
