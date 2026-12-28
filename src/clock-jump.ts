import { AHEAD_MS } from "./logic";

/** The first sweeps after a jump find all that it left. */
const WINDOW_MS = 2 * 60_000;
const HOUR_MS = 60 * 60_000;

/**
 * Whether stored times may be in the future because the clock of this server was ahead: after its start, when nobody
 * knows, and after the clock was set back while it ran, which the monotonic clock shows. At any other time they are from
 * another server whose clock is ahead of ours, and to take them back would go on without end.
 */
export const makeClockJump = (wall = () => Date.now(), steady = () => performance.now()) => {
    let offset = wall() - steady();
    let from = steady();
    let nextAt = -Infinity;
    return {
        /** Asked on every look, or a jump is not seen. */
        isRecent: () => {
            const now = steady();
            const before = offset;
            offset = wall() - now;
            if (before - offset >= AHEAD_MS) from = Math.max(now, nextAt);
            return now >= from && now - from < WINDOW_MS;
        },
        /** What it left was put right: not again within the hour. */
        settled: () => {
            nextAt = steady() + HOUR_MS;
            from = -Infinity;
        },
    };
};
