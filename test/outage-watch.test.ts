import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { describe, expect, it } from "bun:test";
import { Effect, Exit, Layer, Redacted, Scope } from "effect";
import { makeClockJump } from "../src/clock-jump";
import { databaseGoes, isDatabaseGone, watchDatabase } from "../src/outage";
import { openDatabase } from "../src/pg";
import { describeDatabase, TEST_DATABASE_URL } from "./db";
import { until } from "./locations-system";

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
});

describeDatabase("the watch over the database", () => {
    /** `deaf`: the connections that are open stay so, and nothing comes through them any more. New ones work. */
    const line = async () => {
        const pairs: [Socket, Socket][] = [];
        const target = new URL(TEST_DATABASE_URL!);
        const server = createServer((from) => {
            const to = connect(Number(target.port) || 5432, target.hostname);
            pairs.push([from, to]);
            for (const [a, b] of [
                [from, to],
                [to, from],
            ] as const) {
                a.on("error", () => {});
                a.on("close", () => b.destroy());
            }
            from.pipe(to).pipe(from);
        });
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const url = new URL(TEST_DATABASE_URL!);
        url.hostname = "127.0.0.1";
        url.port = String((server.address() as AddressInfo).port);
        return {
            pairs,
            url: Redacted.make(url.href),
            deaf: () => {
                for (const pair of pairs)
                    for (const socket of pair) {
                        socket.unpipe();
                        socket.removeAllListeners("data");
                        socket.resume();
                    }
            },
            close: () => {
                for (const pair of pairs) for (const socket of pair) socket.destroy();
                server.close();
            },
        };
    };
    const watched = async (stop: () => Promise<void>, giveUpMs = 20_000) => {
        const wire = await line();
        const calls: string[] = [];
        const scope = Scope.makeUnsafe();
        const db = await Effect.runPromise(
            Scope.provide(openDatabase(wire.url, 4), scope) as Effect.Effect<any, any>,
        );
        const layer = watchDatabase(Effect.succeed([db.ping]), {
            url: Effect.succeed(wire.url),
            events: () => ({
                stop: async () => {
                    calls.push("stop");
                    await stop();
                    calls.push("stopped");
                },
                start: async () => void calls.push("start"),
            }),
            giveUpMs,
            pingMs: 300,
            pingLimitMs: 500,
            exit: () => void calls.push("exit"),
        });
        await Effect.runPromise(
            Scope.provide(Layer.build(layer as never), scope) as Effect.Effect<unknown>,
        );
        await until("the watch has its session", 5000, async () => wire.pairs.length > 0);
        await Bun.sleep(300);
        return {
            wire,
            db,
            calls,
            end: async () => {
                wire.close();
                await Effect.runPromise(Scope.close(scope, Exit.void));
            },
        };
    };

    it("stops nothing when only its own session ends", async () => {
        const w = await watched(async () => {});
        await w.db.execute("select 1");
        w.wire.pairs[0]![0].destroy();
        await until("it has a new session", 5000, async () => w.wire.pairs.length > 2);
        await Bun.sleep(300);
        expect([w.calls, isDatabaseGone()]).toEqual([[], false]);
        await w.end();
    }, 20_000);

    it("replaces connections that died in silence, and goes on when they answer", async () => {
        const w = await watched(async () => {});
        await Promise.all(Array.from({ length: 4 }, () => w.db.execute("select pg_sleep(0.05)")));
        w.wire.deaf();
        await until("the work goes on", 45_000, async () => w.calls.includes("start"));
        expect(w.calls).toEqual(["stop", "stopped", "start"]);
        const from = performance.now();
        await Promise.all(Array.from({ length: 4 }, () => w.db.execute("select 1")));
        expect(performance.now() - from).toBeLessThan(2000);
        await w.end();
    }, 60_000);

    it("cuts off a check that hangs when the database goes, so that it does not hold up the return", async () => {
        const hangs = Effect.runPromise(databaseGoes);
        const w = await watched(() => hangs);
        w.wire.deaf();
        await until("the work goes on", 45_000, async () => w.calls.includes("start"));
        expect(w.calls).toEqual(["stop", "stopped", "start"]);
        await w.end();
    }, 60_000);

    it("goes on when its pool answers, though its own session gets no slot", async () => {
        const wire = await line();
        const calls: string[] = [];
        let isUp = true;
        const scope = Scope.makeUnsafe();
        const layer = watchDatabase(
            Effect.succeed([
                Effect.suspend(() => (isUp ? Effect.void : Effect.fail(new Error("away")))),
            ]),
            {
                url: Effect.succeed(wire.url),
                events: () => ({
                    stop: async () => void calls.push("stop"),
                    start: async () => void calls.push("start"),
                }),
            },
        );
        await Effect.runPromise(
            Scope.provide(Layer.build(layer as never), scope) as Effect.Effect<unknown>,
        );
        await until("the watch has its session", 5000, async () => wire.pairs.length > 0);
        await Bun.sleep(300);
        isUp = false;
        wire.close();
        await until("it is lost", 5000, async () => isDatabaseGone());
        isUp = true;
        await until("the work goes on", 5000, async () => calls.includes("start"));
        expect([calls, isDatabaseGone()]).toEqual([["stop", "start"], false]);
        await Effect.runPromise(Scope.close(scope, Exit.void));
    }, 20_000);

    it("ends the server when only its pool is silent, and new connections work", async () => {
        const wire = await line();
        const calls: string[] = [];
        const scope = Scope.makeUnsafe();
        const layer = watchDatabase(Effect.succeed([Effect.never]), {
            url: Effect.succeed(wire.url),
            events: () => ({ stop: async () => {}, start: async () => {} }),
            giveUpMs: 1500,
            pingMs: 300,
            pingLimitMs: 300,
            exit: () => void calls.push("exit"),
        });
        await Effect.runPromise(
            Scope.provide(Layer.build(layer as never), scope) as Effect.Effect<unknown>,
        );
        await until("it gives up", 10_000, async () => calls.length > 0);
        await Effect.runPromise(Scope.close(scope, Exit.void));
        wire.close();
    }, 20_000);

    it("ends the server when work from before never ends", async () => {
        const w = await watched(() => new Promise(() => {}), 1000);
        w.wire.deaf();
        await until("it gives up", 45_000, async () => w.calls.includes("exit"));
        expect(w.calls).toEqual(["stop", "exit"]);
        await w.end();
    }, 60_000);
});
