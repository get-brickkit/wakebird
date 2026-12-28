import * as Brick from "@brickkit/core";
import * as PgConnection from "@effect/sql-pg/PgConnection";
import { Cause, Deferred, Effect, Queue, Schema, type Redacted } from "effect";
import { describeDuration } from "./notify";
import type { DatabaseTls } from "./pg";
import { hearAgain } from "./silence";

/** Below the second after which a starting server takes one without a session for dead (`src/left-claims.ts`). */
const TRY_AGAIN_MS = 500;
const REMIND_MS = 10 * 60_000;
/** Of each of the two pools (`max` in uptime.service.ts, `maxConnections` in app-layer.ts). */
const POOL_SIZE = 10;

/** Since when the database cannot be reached. One database for the whole process. */
let since: number | null = null;
export const isDatabaseGone = () => since !== null;
let goes = Deferred.makeUnsafe<void>();
/** Ends when the database goes: a check cannot be saved then, and one that hangs would hold up the return. */
export const databaseGoes = Effect.suspend(() => Deferred.await(goes));

export const DATABASE_GONE =
    "This server cannot reach its database right now. It goes on by itself when the database is back.";

export class DatabaseGone extends Schema.TaggedError<DatabaseGone>()(
    "SERVICE_UNAVAILABLE",
    { message: Schema.String },
    { httpApiStatus: 503 },
) {}

/** For every reader of our errors: Brick's client, Better Auth's, the REST API's and an agent. */
export const databaseGone = () =>
    Response.json(
        {
            name: "ActionExecutionError",
            code: "SERVICE_UNAVAILABLE",
            message: DATABASE_GONE,
            status: 503,
            error: { code: "database_unavailable", message: DATABASE_GONE },
        },
        { status: 503, headers: { "retry-after": "5", "cache-control": "no-store" } },
    );

/** What cannot be answered without the database. The page itself and `/_health` can. */
const NEEDS_DATABASE =
    /^\/(api|badge|subscription|_domains|\.well-known)\/|^\/(mcp|rss)$|^\/status\/[^/]+\/rss$/;

/** Answers before anything is asked of the database, because each question would fail and log why. */
export const refuseWhileGone = Brick.Plugin({
    name: "wakebird-outage",
    app: ({ middleware }) =>
        middleware(({ request }) =>
            Effect.sync(() =>
                isDatabaseGone() && NEEDS_DATABASE.test(new URL(request.url).pathname)
                    ? databaseGone()
                    : undefined,
            ),
        ),
});

/** The driver's error without its query. It names the address, and never the password. */
const reasonOf = (cause: Cause.Cause<unknown>) => {
    // Drizzle and the driver each wrap the error of the one below.
    let error = Cause.squash(cause) as any;
    if (Cause.isTimeoutError(error)) return "no answer in time";
    for (;;) {
        const inner = error?.reason ?? error?.cause;
        if (!inner) return String(error?.message || error?.code || error);
        error = Cause.isCause(inner) ? Cause.squash(inner) : inner;
    }
};

export interface Watched {
    url: Effect.Effect<Redacted.Redacted, unknown>;
    ssl?: DatabaseTls["ssl"];
    events: () => Pick<Brick.AppEvents, "start" | "stop">;
    /** For how long nothing may answer, though a new connection works. */
    giveUpMs?: number;
    pingMs?: number;
    pingLimitMs?: number;
    exit?: () => void;
}

/**
 * Keeps one idle session, which ends the moment that Postgres does. While the database is away, Brick's own work is
 * stopped: it looks into the database four times a second, and writes a long error into the log each time.
 *
 * `pools` ask one question over each pool that the server works with.
 */
export const watchDatabase = <R>(
    pools: Effect.Effect<readonly Effect.Effect<unknown, unknown>[], never, R>,
    {
        url,
        ssl,
        events,
        giveUpMs = 60_000,
        pingMs = 10_000,
        pingLimitMs = 5_000,
        exit = () => process.exit(1),
    }: Watched,
) => {
    let remindAt = 0;
    let told = false;
    let wentAt = 0;
    let paused: Promise<unknown> | undefined;

    const lost = () => {
        if (since === null && !told) wentAt = Date.now();
        since ??= Date.now();
        Deferred.doneUnsafe(goes, Effect.void);
        paused ??= events()
            .stop()
            .catch(() => {});
    };
    const tell = (reason: string) => {
        const now = performance.now();
        if (told && now < remindAt) return;
        console.error(
            told
                ? `[uptime] Still cannot reach the database, for ${describeDuration(Date.now() - wentAt)} now: ${reason}`
                : `[uptime] Cannot reach the database: ${reason}. Checks, alerts and the API wait until it is back.`,
        );
        told = true;
        remindAt = now + REMIND_MS;
    };
    const giveUp = Effect.suspend(() => {
        console.error(
            `[uptime] A new connection to the database works, but the ones from before have not answered for ${describeDuration(giveUpMs)}. The server ends now, so that it is started again.`,
        );
        exit();
        return Effect.never;
    });

    const work = Effect.gen(function* () {
        const asks = yield* pools;
        const inTime = (ask: Effect.Effect<unknown, unknown>) => Effect.timeout(ask, pingLimitMs);
        const answers = Effect.all(asks.map(inTime), { concurrency: "unbounded", discard: true });
        /** A question for each connection there can be. One that died in silence fails its own, and the pool drops it. */
        const renewed = Effect.all(
            asks.flatMap((ask) => Array.from({ length: POOL_SIZE }, () => inTime(ask))),
            { concurrency: "unbounded", discard: true, mode: "result" },
        ).pipe(Effect.andThen(answers));

        const back = Effect.gen(function* () {
            if (paused === undefined) return;
            for (;;) {
                const cause = yield* renewed.pipe(
                    Effect.as(null),
                    Effect.catchCause((failed) => Effect.succeed(failed)),
                );
                if (cause === null) break;
                tell(reasonOf(cause));
                yield* Effect.sleep(TRY_AGAIN_MS);
            }
            if (since !== null) hearAgain();
            since = null;
            goes = Deferred.makeUnsafe<void>();
            // Brick does not start again before all it had in hand has ended.
            const stopped = paused;
            yield* Effect.promise(() => stopped).pipe(
                Effect.timeoutOrElse({ duration: giveUpMs, orElse: () => giveUp }),
            );
            paused = undefined;
            yield* Effect.promise(() => events().start());
            if (told)
                console.log(
                    `[uptime] The database is back after ${describeDuration(Date.now() - wentAt)}. Checks and alerts go on.`,
                );
            told = false;
        });

        let answeredAt = performance.now();
        /** An error is an answer too: the connection is not dead. */
        const askPools = Effect.gen(function* () {
            yield* Effect.sleep(pingMs);
            const isSilent = yield* answers.pipe(
                Effect.as(false),
                Effect.catch((error) => Effect.succeed(Cause.isTimeoutError(error))),
            );
            if (!isSilent) answeredAt = performance.now();
            else if (performance.now() - answeredAt >= giveUpMs) yield* giveUp;
        });

        const session = Effect.gen(function* () {
            const connection = yield* PgConnection.make({
                url: yield* url,
                ssl,
                connectTimeout: pingLimitMs,
            });
            const pinned = yield* connection.pin;
            const queue = yield* pinned.listen("wakebird_outage");
            const pings = Effect.forever(
                Effect.andThen(
                    pinned.query("select 1", []).pipe(Effect.timeout(pingLimitMs)),
                    Effect.sleep(pingMs),
                ),
            );
            answeredAt = performance.now();
            yield* Effect.forkScoped(Effect.andThen(back, Effect.forever(askPools)));
            yield* Effect.raceFirst(Effect.forever(Queue.take(queue)), pings);
        }).pipe(Effect.scoped);

        const gone = (cause: Cause.Cause<unknown>) =>
            Effect.suspend(() => {
                if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
                lost();
                tell(reasonOf(cause));
                return Effect.void;
            });
        yield* session.pipe(
            Effect.catchCause((cause) =>
                // A session that falls silent is not alone: work that is under way may wait on another one for ever.
                Cause.hasInterruptsOnly(cause) || Cause.isTimeoutError(Cause.squash(cause))
                    ? gone(cause)
                    : // Maybe only this one was closed, or Postgres has no slot left for it.
                      answers.pipe(Effect.andThen(back), Effect.catchCause(gone)),
            ),
            Effect.andThen(Effect.sleep(TRY_AGAIN_MS)),
            Effect.forever,
        );
    });

    return Brick.background("database", work);
};
