import * as Brick from "@brickkit/core";
import * as PgConnection from "@effect/sql-pg/PgConnection";
import { Cause, Effect, Queue, Schema, type Redacted } from "effect";
import { describeDuration } from "./notify";
import type { DatabaseTls } from "./pg";

const PING_MS = 10_000;
const PING_LIMIT_MS = 5_000;
/** Below the second after which a starting server takes one without a session for dead (`src/left-claims.ts`). */
const TRY_AGAIN_MS = 500;
const REMIND_MS = 10 * 60_000;
const TOO_MANY_CONNECTIONS = "53300";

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

/** The driver's error without its query. It names the address, and never the password. */
const reasonOf = (cause: Cause.Cause<unknown>) => {
    const error = Cause.squash(cause) as any;
    const own = error?.reason?.cause ?? error;
    return { code: String(own?.code ?? ""), text: String(own?.message || own?.code || own) };
};

/**
 * Keeps one idle session, which ends the moment that Postgres does. While there is none, Brick's own work is stopped: it
 * looks into the database four times a second, and writes a long error into the log each time.
 */
export const watchDatabase = (
    events: () => Brick.AppEvents,
    { url, ssl }: { url: Effect.Effect<Redacted.Redacted, unknown>; ssl?: DatabaseTls["ssl"] },
) => {
    let remindAt = 0;
    let told = false;
    let paused: Promise<unknown> | undefined;

    const lost = () => {
        since ??= Date.now();
        paused ??= events()
            .stop()
            .catch(() => {});
    };
    const tell = (reason: string) => {
        const now = performance.now();
        if (told && now < remindAt) return;
        console.error(
            told
                ? `[uptime] Still cannot reach the database, for ${describeDuration(Date.now() - since!)} now: ${reason}`
                : `[uptime] Cannot reach the database: ${reason}. Checks, alerts and the API wait until it is back.`,
        );
        told = true;
        remindAt = now + REMIND_MS;
    };
    const back = async () => {
        if (since === null) return;
        if (told)
            console.log(
                `[uptime] The database is back after ${describeDuration(Date.now() - since)}. Checks and alerts go on.`,
            );
        since = null;
        told = false;
        // Brick does not start again before it has stopped.
        await paused;
        // Lost again meanwhile: the next return starts it.
        if (since !== null) return;
        paused = undefined;
        await events().start();
    };

    const session = Effect.gen(function* () {
        const connection = yield* PgConnection.make({
            url: yield* url,
            ssl,
            connectTimeout: PING_LIMIT_MS,
        });
        const ping = connection.query("select 1", []).pipe(Effect.timeout(PING_LIMIT_MS));
        yield* ping;
        const closes = yield* connection.pin;
        const queue = yield* closes.listen("wakebird_outage");
        yield* Effect.forkScoped(Effect.promise(back));
        const pings = Effect.forever(
            Effect.andThen(
                Effect.sleep(PING_MS),
                closes.query("select 1", []).pipe(Effect.timeout(PING_LIMIT_MS)),
            ),
        );
        yield* Effect.raceFirst(Effect.forever(Queue.take(queue)), pings);
    }).pipe(Effect.scoped);

    return Brick.background(
        "database",
        session.pipe(
            Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
                const { code, text } = reasonOf(cause);
                // It answers. Whoever has a connection goes on, unless all of ours are gone too.
                if (code === TOO_MANY_CONNECTIONS) {
                    if (since !== null) tell(text);
                    return Effect.sleep(TRY_AGAIN_MS);
                }
                // The first try after a session that ended comes at once: only that one may have been closed.
                const isFirst = since === null;
                lost();
                if (isFirst) return Effect.void;
                tell(text);
                return Effect.sleep(TRY_AGAIN_MS);
            }),
            Effect.forever,
        ),
    );
};
