import { AHEAD_MS } from "./logic";

/** The first sweeps after a jump find all that it left. */
const WINDOW_MS = 2 * 60_000;
const HOUR_MS = 60 * 60_000;

/**
 * Whether to look for stored times that are in the future because a clock was ahead: after the start, after the clock of
 * this server was set back, which the monotonic clock shows, and once an hour, for a server that is gone. Not at any
 * other time: another server whose clock is ahead of ours writes them again and again.
 */
export const makeClockJump = (wall = () => Date.now(), steady = () => performance.now()) => {
    let offset = wall() - steady();
    let from = steady();
    let until = from + WINDOW_MS;
    let settledAt = -Infinity;
    return {
        /** Asked on every look, or a jump is not seen. */
        isRecent: () => {
            const now = steady();
            const before = offset;
            offset = wall() - now;
            if (before - offset >= AHEAD_MS || now >= from + HOUR_MS) {
                // What was put right is not touched again within the hour.
                from = Math.max(now, settledAt + HOUR_MS);
                until = from + WINDOW_MS;
            }
            return now >= from && now < until;
        },
        settled: () => {
            settledAt = steady();
            until = settledAt;
        },
    };
};
