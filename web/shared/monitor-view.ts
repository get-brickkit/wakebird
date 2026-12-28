import { Schema } from "effect";
import { MONITOR_TYPES } from "./monitor-types";
import { Timing } from "./timing";

/** A monitor as the API sends it and the page reads it. One schema, so a field cannot be lost on the way. */

const Num = Schema.NullOr(Schema.Number);

export const Heartbeat = Schema.Struct({
    ok: Schema.Boolean,
    latencyMs: Schema.Number,
    at: Schema.Number,
    maintenance: Schema.Boolean,
});

export const MonitorView = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    type: Schema.Literals(MONITOR_TYPES),
    target: Schema.String,
    host: Schema.String,
    port: Schema.Number,
    intervalSec: Schema.Number,
    timeoutMs: Schema.Number,
    acceptedStatus: Schema.String,
    method: Schema.String,
    headerNames: Schema.Array(Schema.String),
    body: Schema.String,
    ignoreTls: Schema.Boolean,
    followRedirects: Schema.Boolean,
    invert: Schema.Boolean,
    maxResponseMs: Schema.Number,
    jsonPath: Schema.String,
    jsonOp: Schema.String,
    jsonExpected: Schema.String,
    dnsType: Schema.String,
    dnsServer: Schema.String,
    pushToken: Schema.String,
    matchers: Schema.String,
    alertExpiryHours: Schema.Number,
    components: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    degradedIsDown: Schema.Boolean,
    alertLastCallAt: Num,
    badgeToken: Schema.String,
    retryIntervalSec: Schema.Number,
    resendMinutes: Schema.Number,
    description: Schema.String,
    tags: Schema.Array(Schema.Struct({ name: Schema.String, color: Schema.String })),
    group: Schema.String,
    keyword: Schema.String,
    keywordMode: Schema.String,
    certWarnDays: Schema.Number,
    channelIds: Schema.Array(Schema.String),
    locationIds: Schema.Array(Schema.String),
    locationRule: Schema.String,
    unchecked: Schema.Boolean,
    undecided: Schema.Boolean,
    /** Where the check itself crashed the last time, in Wakebird: no vote, and nothing about the site. */
    broken: Schema.Array(
        Schema.Struct({ id: Schema.String, name: Schema.String, at: Schema.Number }),
    ),
    paused: Schema.Boolean,
    state: Schema.String,
    failures: Schema.Number,
    retries: Schema.Number,
    maintenance: Schema.Boolean,
    /** In maintenance, and status pages do not say so. */
    privateMaintenance: Schema.Boolean,
    downSince: Num,
    last: Schema.NullOr(
        Schema.Struct({
            ok: Schema.Boolean,
            status: Num,
            latencyMs: Schema.Number,
            certDaysLeft: Num,
            certNote: Schema.NullOr(Schema.String),
            error: Schema.NullOr(Schema.String),
            at: Schema.Number,
            timing: Schema.NullOr(Timing),
        }),
    ),
    heartbeats: Schema.Array(Heartbeat),
    uptime24h: Num,
    uptime30d: Num,
    avgLatencyMs: Num,
});
export type MonitorView = typeof MonitorView.Type;

const Series = Schema.Array(
    Schema.Struct({
        t: Schema.Number,
        latencyMs: Num,
        down: Schema.Boolean,
        timing: Schema.NullOr(Timing),
    }),
);

export const Detail = Schema.Struct({
    series: Series,
    locations: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            status: Schema.String,
            series: Series,
            timing: Schema.NullOr(Timing),
            avgTimingOf: Schema.NullOr(Schema.Literals(["successful", "failed"])),
            recent: Schema.Array(Heartbeat),
            last: Schema.NullOr(
                Schema.Struct({
                    ok: Schema.Boolean,
                    latencyMs: Schema.Number,
                    error: Schema.NullOr(Schema.String),
                    at: Schema.Number,
                }),
            ),
        }),
    ),
    /** The average of each part over the last 24 hours. */
    timing: Schema.NullOr(Timing),
    avgTimingOf: Schema.NullOr(Schema.Literals(["successful", "failed"])),
    days: Schema.Array(Schema.Struct({ day: Schema.String, uptime: Num })),
    incidents: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            startedAt: Schema.Number,
            resolvedAt: Num,
            durationMs: Num,
            reason: Schema.String,
            note: Schema.String,
        }),
    ),
});
export type Detail = typeof Detail.Type;
