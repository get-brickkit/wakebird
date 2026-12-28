import * as Brick from "@brickkit/core";
import { Cron, Effect } from "effect";
import { makeClockJump } from "./clock-jump";
import { AHEAD_MS } from "./logic";

const LOOK_MS = 15_000;

/**
 * Whether a schedule waits for a time that a clock which was ahead gave it. The next time from now is the latest it can
 * have. It is worked out from a little later, for another server whose clock is ahead by seconds and that has just run it.
 */
export const isStranded = (
    schedule: Pick<Brick.ScheduleState, "cron" | "enabled" | "nextRunAt" | "running" | "timeZone">,
    now: number,
): boolean =>
    schedule.enabled &&
    !schedule.running &&
    schedule.cron !== undefined &&
    schedule.nextRunAt !== null &&
    Date.parse(schedule.nextRunAt) >
        Cron.next(
            Cron.parseUnsafe(schedule.cron, schedule.timeZone),
            new Date(now + AHEAD_MS),
        ).getTime();

/**
 * Brick stores when each schedule runs next, the sweep of due checks too. After the clock was set back it would wait for
 * that time. A run by hand makes Brick work the next one out again. Without `every`, which counts from the old clock.
 */
export const scheduleClock = (schedules: () => Brick.ScheduleControl, jump = makeClockJump()) =>
    Brick.background(
        "schedule-clock",
        Effect.gen(function* () {
            yield* Effect.sleep(LOOK_MS);
            if (!jump.isRecent()) return;
            yield* Effect.tryPromise(async () => {
                const stranded = (await schedules().list()).filter((s) =>
                    isStranded(s, Date.now()),
                );
                for (const { name } of stranded) await schedules().trigger(name);
                if (stranded.length === 0) return;
                jump.settled();
                console.warn(
                    `[uptime] The clock of this server was ahead. These waited for a time in the future and run now: ${stranded.map((s) => s.name).join(", ")}.`,
                );
            }).pipe(Effect.ignore);
        }).pipe(Effect.forever),
    );
