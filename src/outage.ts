import * as Brick from "@brickkit/core";
import * as PgConnection from "@effect/sql-pg/PgConnection";
import { Cause, Effect, Queue, Schema, type Redacted } from "effect";
import type { DatabaseTls } from "./pg";
import { hearAgain } from "./silence";
import { DATABASE, failureOf } from "./trouble-log";

/** Below the second after which a starting server takes one without a session for dead (`src/left-claims.ts`). */
const TRY_AGAIN_MS = 500;
const PING_MS = 10_000;
const PING_LIMIT_MS = 5_000;
const POOL_LIMIT_MS = 2_000;

/** Since when the database cannot be reached. One database for the whole process. */
let since: number | null = null;
export const isDatabaseGone = () => since !== null;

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

/**
 * Keeps one idle session, which ends the moment that Postgres does, only to know whether the database answers. Nothing
 * else depends on it: Brick's loops ask on by themselves.
 *
 * `pools` ask one question over each pool that the server works with. This session may be the only one that cannot be
 * opened, so one answer from them means that nothing is gone. No answer proves nothing: they may only be busy.
 */
export const watchDatabase = <R>(
    pools: Effect.Effect<readonly Effect.Effect<unknown, unknown>[], never, R>,
    { url, ssl }: { url: Effect.Effect<Redacted.Redacted, unknown>; ssl?: DatabaseTls["ssl"] },
    failed: (failure: ReturnType<typeof failureOf>) => void,
) => {
    const answers = () => {
        if (since === null) return;
        hearAgain(Date.now() - since);
        since = null;
    };
    const session = Effect.gen(function* () {
        const connection = yield* PgConnection.make({
            url: yield* url,
            ssl,
            connectTimeout: PING_LIMIT_MS,
            applicationName: "wakebird-watch",
        });
        const pinned = yield* connection.pin;
        const queue = yield* pinned.listen("wakebird_outage");
        const pings = Effect.forever(
            Effect.andThen(
                pinned.query("select 1", []).pipe(Effect.timeout(PING_LIMIT_MS)),
                Effect.andThen(Effect.sync(answers), Effect.sleep(PING_MS)),
            ),
        );
        // Only a new session that fails as well says something about the database.
        yield* Effect.raceFirst(Effect.forever(Queue.take(queue)), pings).pipe(Effect.ignore);
    }).pipe(Effect.scoped);
    const poolAnswers = Effect.flatMap(pools, (asks) =>
        Effect.raceAll(asks.map((ask) => Effect.timeout(ask, POOL_LIMIT_MS))),
    ).pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
    );
    return Brick.background(
        "database",
        session.pipe(
            Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
                const failure = failureOf(cause);
                return Effect.gen(function* () {
                    // An error of another kind is an answer, such as that no connection is free.
                    if (failure.key !== DATABASE || (yield* poolAnswers)) answers();
                    else {
                        since ??= Date.now();
                        failed(failure);
                    }
                    yield* Effect.sleep(TRY_AGAIN_MS);
                });
            }),
            Effect.forever,
        ),
    );
};
