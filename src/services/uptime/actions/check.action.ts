import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { isLocated } from "../../../../web/shared/locations";
import { monitors } from "../resources/monitor/monitors.table";
import { Actor } from "../actor";
import { Checks, Db } from "../context";
import { DATABASE_GONE, DatabaseGone, isDatabaseGone } from "../../../outage";
import { uptime } from "../uptime.service";
import { MONITOR_KINDS, type MonitorKind } from "../../../../web/shared/monitor-types";

const NOT_ON_DEMAND: Record<MonitorKind["source"], string | null> = {
    probe: null,
    page: null,
    heartbeat: "A push monitor is checked when it is pushed to",
    alerts: "An Alertmanager monitor changes when Alertmanager calls it",
};

const STOPPING = "The server is stopping, so there is no result. Try again soon.";

/** The database can go while the site is asked: then there is a result, and nobody to save it. */
const unsaved = (error: unknown) =>
    isDatabaseGone()
        ? Effect.fail(new DatabaseGone({ message: DATABASE_GONE }))
        : Effect.die(error);

export const check = uptime.action({
    name: "check",
    description: "Probe a monitor now and record the result",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({
        ok: Schema.Boolean,
        status: Schema.NullOr(Schema.Number),
        latencyMs: Schema.Number,
        error: Schema.NullOr(Schema.String),
    }),
    errors: [DatabaseGone],
    rateLimit: { per: "actor", max: 30, windowMs: 60_000 },
    execute: function* ({ input }) {
        const db = yield* Db;
        const checking = yield* Checks;
        const org = (yield* Actor).org.id;
        const [found] = yield* Effect.promise((): Promise<(typeof monitors.$inferSelect)[]> =>
            db
                .select()
                .from(monitors)
                .where(and(eq(monitors.id, input.id), eq(monitors.orgId, org))),
        );
        if (!found) return yield* new Brick.NotFound({ message: "No such monitor" });
        const refusal = NOT_ON_DEMAND[MONITOR_KINDS[found.type].source];
        if (refusal) return yield* new Brick.BadRequest({ message: refusal });
        let outcome;
        if (isLocated(found)) {
            const verdict = yield* checking.rounds.checkNow(found).pipe(Effect.catch(unsaved));
            if (verdict === "nobody")
                return yield* new Brick.BadRequest({
                    message: "Nothing can check it: every location of this monitor is offline",
                });
            if (verdict === "stopped") return yield* new Brick.BadRequest({ message: STOPPING });
            if (verdict === "undecided")
                return yield* new Brick.BadRequest({
                    message:
                        "Too few locations answered to decide. The monitor keeps its state and is asked again soon.",
                });
            if (verdict === "broken")
                return yield* new Brick.BadRequest({
                    message:
                        "The check broke at its location, so there is no result. The log of the location says why.",
                });
            if (verdict === "waiting")
                return yield* new Brick.BadRequest({
                    message:
                        "The locations have not all answered yet. The result appears on the monitor when they do.",
                });
            outcome = verdict;
        } else {
            outcome = yield* checking.checkMonitor(found).pipe(Effect.catch(unsaved));
            if (outcome === null) return yield* new Brick.BadRequest({ message: STOPPING });
        }
        return {
            ok: outcome.ok,
            status: outcome.status,
            latencyMs: outcome.latencyMs,
            error: outcome.error,
        };
    },
});
