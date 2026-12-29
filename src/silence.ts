import { eq } from "drizzle-orm";
import { schedules } from "./services/uptime/tables/schedules.table";

/**
 * Since when somebody could reach us. While the server or its database was away, a location that called and a job that
 * pushed were not heard, so their silence before that says nothing.
 */
let locationsFrom = Date.now();
let pushesFrom = 0;

/**
 * Shorter than this, nobody was away: a sweep comes every 5 seconds, on one server or another, and a restart takes
 * seconds. No push monitor has a shorter interval, and a longer one would get more time after each restart.
 */
const AWAY_MS = 30_000;

/** The database is back. A location calls every 2 seconds, so it loses nothing by any outage. */
export const hearAgain = (awayMs: number, now = Date.now()) => {
    locationsFrom = now;
    if (awayMs > AWAY_MS) pushesFrom = now;
};

/** For the tests, which share a process. */
export const hearPushesFrom = (from: number) => void (pushesFrom = from);

/**
 * Asked at the start of a sweep: whether none has ended for a while, because the database or every server was away.
 */
export const lookBack = async (db: any, sweep: "check-due" | "location-sweep") => {
    const [last]: { at: Date | null }[] = await db
        .select({ at: schedules.lastSuccessAt })
        .from(schedules)
        .where(eq(schedules.name, sweep));
    if (last?.at && Date.now() - last.at.getTime() > AWAY_MS) {
        // Each for its own: one sweep that keeps failing must not hide the silence that the other looks for.
        if (sweep === "check-due") pushesFrom = Date.now();
        else locationsFrom = Date.now();
    }
};

// A start or a return by a clock that was ahead is no later than now.
export const hearsLocationsFrom = () => (locationsFrom = Math.min(locationsFrom, Date.now()));
export const hearsPushesFrom = () => (pushesFrom = Math.min(pushesFrom, Date.now()));

const MOST_GRACE_SEC = 3600;
/**
 * Since when a job has been silent. After an outage it gets its interval again, but an hour at most: a server that is off
 * for a minute every night would never report a nightly job that is dead.
 */
export const silentSince = (m: {
    intervalSec: number;
    lastCheckedAt: number | null;
    createdAt: number;
}) =>
    Math.max(
        m.lastCheckedAt ?? m.createdAt,
        hearsPushesFrom() - Math.max(0, m.intervalSec - MOST_GRACE_SEC) * 1000,
    );
