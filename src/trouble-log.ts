import { Cause } from "effect";
import { describeDuration } from "./notify";

const REMIND_MS = 10 * 60_000;
/** Without a failure for so long, it is over. The slowest work that is listened to comes every 5 seconds. */
const OVER_MS = 60_000;
/** For the database, which is known to answer again. */
const DATABASE_OVER_MS = 2_000;
export const DATABASE = "database";

/** What Brick writes each time one of its loops, or a sweep that comes every 5 seconds, fails. */
const LOOP = /^\[Brick (events|schedules)\]$/;
const SWEEP = /^\[Brick\] Schedule '(check-due|location-sweep)' failed \(attempt \d+\)$/;
/** Ours, for each check that was running when the database went. */
export const CHECK_BROKE = "[uptime] check of %s broke:";

/** The driver begins the error of every query with its own name, also when the database has answered. */
const AWAY = /\b(PgConnection|PgPool): (?!Query failed)|\bConnectionError: |\b57P0\d\b/;
const SQLSTATE = /^[0-9A-Z]{5}$/;

interface Failure {
    key: string;
    /** Read-only, or out of something: the reason says it all, and where it was noticed says nothing. */
    isState?: boolean;
    reason: string;
}

/** The innermost error says why. The ones around it, of the driver and of Drizzle, hold the query. */
export function failureOf(thrown: unknown): Failure {
    let error = thrown as any;
    let ofDatabase = false;
    let isConnection = false;
    for (let depth = 0; depth < 10; depth++) {
        if (Cause.isCause(error)) error = Cause.squash(error);
        ofDatabase ||= error?._tag === "SqlError";
        isConnection ||= error?._tag === "ConnectionError";
        const inner = error?.reason ?? error?.cause;
        if (!inner || typeof inner !== "object") break;
        error = inner;
    }
    if (Cause.isTimeoutError(error)) return { key: DATABASE, reason: "no answer in time" };
    const reason = String(error?.message || error?.code || error);
    const code = String(error?.code ?? "");
    if (ofDatabase && SQLSTATE.test(code) && !/^E[A-Z]+$/.test(code)) {
        // Shutting down, starting or in recovery.
        if (code.startsWith("57P")) return { key: DATABASE, reason };
        // Read-only, or out of something: each statement says it in other words.
        if (/^(25|53)/.test(code)) return { key: code, reason, isState: true };
        return { key: `${code} ${reason}`, reason };
    }
    return { key: isConnection ? DATABASE : reason, reason };
}

/**
 * Work in the background fails several times a second while something is wrong, and Brick writes 20 lines each time. This
 * says it once, then every 10 minutes, and once when it is over. Only a failure with the same reason is left out.
 */
export function makeTroubleLog(
    isDatabaseGone: () => boolean,
    write: { error: (...args: unknown[]) => void; log: (...args: unknown[]) => void },
    now = () => performance.now(),
) {
    const troubles = new Map<
        string,
        { reason: string; from: number; lastAt: number; remindAt: number }
    >();

    const failed = ({ key, reason }: Failure) => {
        const at = now();
        const known = troubles.get(key);
        if (known) {
            known.lastAt = at;
            return;
        }
        troubles.set(key, { reason, from: at, lastAt: at, remindAt: at + REMIND_MS });
        write.error(
            key === DATABASE
                ? `[uptime] Cannot reach the database: ${reason}. Checks and alerts wait for it.`
                : `[uptime] Work in the background fails: ${reason}. Checks and alerts may wait for it.`,
        );
    };

    /** The first one as it is: only there stand the query and where it broke. */
    const once = (failure: Failure, args: readonly unknown[]) => {
        if (!troubles.has(failure.key)) write.error(...args);
        failed(failure);
    };

    /** Regularly: for what is over, and what still goes on. */
    const look = () => {
        const at = now();
        for (const [key, trouble] of troubles) {
            const isDatabase = key === DATABASE;
            if (isDatabase && isDatabaseGone()) trouble.lastAt = at;
            const lasted = describeDuration(trouble.lastAt - trouble.from);
            if (at - trouble.lastAt >= (isDatabase ? DATABASE_OVER_MS : OVER_MS)) {
                troubles.delete(key);
                write.log(
                    isDatabase
                        ? `[uptime] The database is back after ${lasted}.`
                        : `[uptime] Work in the background has not failed for a minute. Before, for ${lasted}: ${trouble.reason}`,
                );
            } else if (at >= trouble.remindAt) {
                trouble.remindAt = at + REMIND_MS;
                write.error(
                    isDatabase
                        ? `[uptime] Still cannot reach the database, for ${lasted} now: ${trouble.reason}`
                        : `[uptime] Work in the background still fails, for ${lasted} now: ${trouble.reason}`,
                );
            }
        }
    };

    /** Whether this is a repeated failure that is told here. Everything else has to be written as it is. */
    const takes = (args: readonly unknown[]): boolean => {
        const [first, second] = args;
        if (typeof first !== "string") return false;
        if (LOOP.test(first) && args.length === 2) {
            const { key, reason, isState } = failureOf(second);
            if (key === DATABASE || isState) failed({ key, reason });
            else once({ key: `${first} ${key}`, reason }, args);
            return true;
        }
        // Only what the database did to a check. Any other reason is about the check.
        if (first === CHECK_BROKE) {
            const failure = failureOf(args[2]);
            if (failure.key !== DATABASE) return false;
            failed(failure);
            return true;
        }
        // Brick's logger has made a text of the error.
        if (first !== "[ERROR]" || typeof second !== "string" || !SWEEP.test(second)) return false;
        const text = String(args[2]);
        const [line = ""] = text.split("\n", 1);
        // The values of a query change each time, such as the time of day.
        const key = AWAY.test(text)
            ? DATABASE
            : `${second.replace(/\d+/, "")} ${text.replace(/^\s*params: .*$/gm, "")}`;
        if (key === DATABASE) failed({ key, reason: /cause: \w*:? ?(.*)/.exec(text)?.[1] ?? line });
        else once({ key, reason: line }, args);
        return true;
    };
    return { takes, look, failed };
}

/** Brick writes the lines of its loops to the console itself, so no logger and no hook sees them. */
export function installTroubleLog(isDatabaseGone: () => boolean) {
    const { error, log } = console;
    const troubles = makeTroubleLog(isDatabaseGone, {
        error: error.bind(console),
        log: log.bind(console),
    });
    console.error = (...args: unknown[]) => {
        if (!troubles.takes(args)) error.apply(console, args);
    };
    setInterval(troubles.look, 1000).unref();
    return troubles;
}
