import { describe, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Cause, Effect, Exit, Layer, Redacted, Scope } from "effect";
import { isDatabaseGone, watchDatabase } from "../src/outage";
import { PROTOCOL } from "../src/protocol";
import { locations } from "../src/schema";
import { hearAgain, hearPushesFrom } from "../src/silence";
import { describeDatabase, TEST_DATABASE_URL } from "./db";
import { open } from "./helpers";
import { until } from "./locations-system";
import { CHECK_BROKE, makeTroubleLog } from "../src/trouble-log";

const MIN = 60_000;
const postgres = (code: string, message: string) => ({
    _tag: "EffectDrizzleQueryError",
    message: "Failed query: update ...",
    cause: {
        _tag: "SqlError",
        reason: { _tag: "UnknownError", cause: Object.assign(new Error(message), { code }) },
    },
});
const refused = {
    _tag: "SqlError",
    reason: {
        _tag: "ConnectionError",
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    },
};

describe("the log of work in the background that fails", () => {
    const start = () => {
        const lines: string[] = [];
        const at = { now: 0, gone: false };
        const write = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
        const log = makeTroubleLog(
            () => at.gone,
            { error: write, log: write },
            () => at.now,
        );
        /** As `installTroubleLog` does it. */
        const error = (...args: unknown[]) => void (log.takes(args) || write(...args));
        const pass = (ms: number, ...args: unknown[]) => {
            for (const end = at.now + ms; at.now < end;) {
                at.now += 500;
                if (args.length > 0) error(...args);
                log.look();
            }
        };
        return { lines, at, error, pass };
    };

    it("has one line at the start, one every 10 minutes and one at the end", () => {
        const { lines, pass } = start();
        pass(25 * MIN, "[Brick events]", refused);
        expect(lines).toEqual([
            "[uptime] Cannot reach the database: connect ECONNREFUSED. Checks and alerts wait for it.",
            "[uptime] Still cannot reach the database, for 10 min now: connect ECONNREFUSED",
            "[uptime] Still cannot reach the database, for 20 min now: connect ECONNREFUSED",
        ]);
        pass(5000);
        expect(lines.slice(3)).toEqual(["[uptime] The database is back after 25 min."]);
    });

    it("says a read-only database once, though each statement fails in other words", () => {
        const { lines, pass, error } = start();
        const cannot = (what: string) =>
            postgres("25006", `cannot execute ${what} in a read-only transaction`);
        for (let i = 0; i < 20; i++) {
            error("[Brick events]", cannot("SELECT FOR UPDATE"));
            pass(500, "[Brick schedules]", cannot("UPDATE"));
        }
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("cannot execute SELECT FOR UPDATE in a read-only transaction");
        pass(2 * MIN);
        expect(lines).toHaveLength(2);
        expect(lines[1]).toContain("has not failed for a minute");
    });

    it("hides no other problem, also while one goes on", () => {
        const { lines, error } = start();
        error("[Brick events]", refused);
        error("[Brick events]", postgres("42P01", 'relation "brick_outbox" does not exist'));
        error("[Brick schedules]", postgres("42P01", 'relation "brick_schedules" does not exist'));
        error("[Brick events]", new Error("a bug"));
        const told = lines.filter((line) => line.startsWith("[uptime]"));
        expect(told.map((line) => line.split(": ")[1]!.split(".")[0])).toEqual([
            "connect ECONNREFUSED",
            'relation "brick_outbox" does not exist',
            'relation "brick_schedules" does not exist',
            "a bug",
        ]);
        // Those that are not about the connection are there as Brick wrote them, once.
        error("[Brick events]", new Error("a bug"));
        expect(lines.filter((line) => line.startsWith("[Brick "))).toHaveLength(3);
    });

    it("writes a sweep that breaks as it is, and not again for the same reason", () => {
        const { lines, error } = start();
        const sweep = (attempt: number, text: string) =>
            error("[ERROR]", `[Brick] Schedule 'check-due' failed (attempt ${attempt})`, text);
        sweep(1, "Error: a bug\n    at sweep");
        sweep(2, "Error: a bug\n    at sweep");
        sweep(1, "Error: Failed query: select 1\nparams: 1798500000001,8");
        sweep(1, "Error: Failed query: select 1\nparams: 1798500005001,8");
        sweep(1, "Error: another\n    at sweep");
        expect(lines.filter((line) => line.startsWith("[ERROR]"))).toHaveLength(3);
        expect(lines[0]).toContain("at sweep");
    });

    it("leaves alone what is no loop: an alert, a backup, a check that broke, any other text", () => {
        const { lines, error } = start();
        const others: unknown[][] = [
            ["[ERROR]", "[uptime] Alert not sent (attempt 8): connect ECONNREFUSED, for an hour"],
            [
                "[ERROR]",
                "[Brick] Listener 'notify' failed (attempt 8)",
                "SqlError: PgConnection: x",
            ],
            [
                "[ERROR]",
                "[Brick] Schedule 'backup' failed (attempt 1)",
                "SqlError: PgConnection: x",
            ],
            ["[Brick events] Listener 'notify': its retry() threw", refused],
            [CHECK_BROKE, "shop", new Error("a bug")],
            [refused],
            [],
        ];
        for (const args of others) for (let i = 0; i < 2; i++) error(...args);
        expect(lines).toHaveLength(2 * others.length);
        // Of a check that was running when the database went, the reason is said once.
        error(CHECK_BROKE, "shop", refused);
        error(CHECK_BROKE, "blog", refused);
        expect(lines).toHaveLength(2 * others.length + 1);
    });
});

describeDatabase("what the driver says", () => {
    const write = () => {
        const lines: string[] = [];
        const add = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
        return { lines, log: makeTroubleLog(() => false, { error: add, log: add }) };
    };

    it("is no lost database when a query of a sweep fails, and keeps its query", async () => {
        const x = await open({ dispatch: { timer: false } });
        const a = await x.signUp();
        const place = await a.call("/api/uptime/add-location", { name: "Paris" });
        await x.db
            .update(locations)
            .set({ lastSeenAt: Date.now() - 600_000, protocol: PROTOCOL })
            .where(eq(locations.id, place.id));
        await x.db.execute(sql`create function no_events() returns trigger language plpgsql
            as $$ begin raise exception 'no events today'; end $$`);
        await x.db.execute(sql`create trigger no_events before insert on brick_outbox
            for each row execute function no_events()`);
        try {
            hearAgain(600_000, Date.now() - 600_000);
            const exit = await Effect.runPromise(
                Effect.exit(Effect.tryPromise({ try: () => x.sweep(), catch: (error) => error })),
            );
            const text = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
            expect(text).toContain("Query failed");
            const { lines, log } = write();
            const args = ["[ERROR]", "[Brick] Schedule 'location-sweep' failed (attempt 1)", text];
            expect(log.takes(args)).toBe(true);
            expect(lines[0]).toBe(args.join(" "));
            expect(lines.join()).toContain("no events today");
            expect(lines.join()).not.toContain("Cannot reach the database");
        } finally {
            hearPushesFrom(0);
            await x.db.execute(sql`drop trigger no_events on brick_outbox`);
            await x.db.execute(sql`drop function no_events`);
        }
    });

    it.each([
        ["answers", Effect.void, false],
        ["fails", Effect.fail("refused"), true],
        ["is only busy", Effect.never, true],
    ] as const)(
        "a watch without a session asks a pool first, which %s",
        async (_, pool, isGone) => {
            // Nobody listens there.
            const url = new URL(TEST_DATABASE_URL!);
            url.port = "1";
            let asked = 0;
            let isBack = false;
            const ask = Effect.suspend((): Effect.Effect<unknown, unknown> => {
                asked++;
                return isBack ? Effect.void : pool;
            });
            const scope = Scope.makeUnsafe();
            const watch = watchDatabase(
                Effect.succeed([Effect.fail("the other pool"), ask]),
                { url: Effect.succeed(Redacted.make(url.href)) },
                () => {},
            );
            await Effect.runPromise(
                Scope.provide(Layer.build(watch as never), scope) as Effect.Effect<unknown>,
            );
            await until("it asked twice", 10_000, async () => asked > 1);
            expect(isDatabaseGone()).toBe(isGone);
            isBack = true;
            await until("nothing is gone", 5000, async () => !isDatabaseGone());
            await Effect.runPromise(Scope.close(scope, Exit.void));
        },
        20_000,
    );
});
