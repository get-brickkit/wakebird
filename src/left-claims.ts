import * as Brick from "@brickkit/core";
import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { SERVER_LOCATION } from "../web/shared/locations";
import type { DatabaseTls } from "./pg";

/** A server that is alive looks for work twice a second, so it is not without a session for so long. */
const ALONE_MS = 1000;
/** Postgres may need a moment to see that a killed server is gone. */
const WAIT_MS = 3000;
const LOOK_MS = 100;

/**
 * A mail that was on its way at a kill may have arrived. Its claim runs out by itself, so that only a few are mailed
 * twice, and late. Of an announcement to all subscribers, the mails and its mark are saved together, or not at all.
 */
const MAY_HAVE_ARRIVED = "mail-subscriber";

/**
 * Whether `own` is the only session on this database. Any other may belong to a server that is alive, also one of
 * another user, whose `backend_type` Postgres hides.
 */
const aloneOn = (own: number) => sql<boolean>`(pg_backend_pid() = ${own}::int and not exists (
    select 1 from pg_stat_activity
    where datname = current_database() and usename is not null and pid <> ${own}::int
      and coalesce(backend_type, 'client backend') = 'client backend'))`;
/** Only those that are due again within seconds. Kills in a row would use up the few tries of a backup. */
const heldSchedule = sql`name in ('check-due', 'location-sweep') and run_id is not null and lease_until > now()`;
/**
 * Each kill uses up one of the 8 tries of an alert, or one that crashes the server would come back forever. After this
 * many its claim runs out by itself, so that a server which is killed again and again within seconds loses no alert.
 */
const FREED_TRIES = 3;
const heldDelivery = sql`status = 'claimed' and listener <> ${MAY_HAVE_ARRIVED} and attempts <= ${FREED_TRIES}::int`;
/** Rounds in which this server still owes its own answer. The other locations go on without it. */
const heldRound = sql`exists (
    select 1 from location_checks c
    where c.monitor_id = m.id and c.round_at = m.round_at
      and c.location_id = ${SERVER_LOCATION} and c.reported_at is null)`;

/**
 * A server that is killed leaves claims on the work it had in hand, and Brick lets them run out: a minute for the checks
 * and alerts. They end here at once when no server is left that could still do the work.
 *
 * Postgres knows that: the system closes the sessions of a process that dies, and one that is only slow, or even
 * stopped, keeps them. When in doubt, such as with any other session on the database or behind a pooler, the claims stay.
 * Runs before this server opens its own sessions.
 */
export async function endLeftClaims(
    url: string,
    ssl?: DatabaseTls["ssl"],
    began = performance.now(),
): Promise<void> {
    const database = Brick.Database("uptime", { postgres: url, ssl, max: 1, tables: {} });
    const work = Effect.gen(function* () {
        const db = yield* database.Database;
        const ask = (question: SQL<boolean>) =>
            Effect.map(db.select({ yes: question }).from(sql`(select 1) one`), ([row]) => row!.yes);
        const left = ask(sql<boolean>`exists (select 1 from brick_schedules where ${heldSchedule})
            or exists (select 1 from brick_outbox where ${heldDelivery})
            or exists (select 1 from monitors m where ${heldRound})`);
        if (!(yield* left)) return;
        const [own] = yield* db
            .select({
                pid: sql<number>`pid`,
                ageMs: sql<number>`(extract(epoch from clock_timestamp() - backend_start) * 1000)::float8`,
            })
            .from(sql`pg_stat_activity`)
            .where(sql`pid = pg_backend_pid()`);
        // Older than our wish to connect: a pooler lent it to us, and may lend it to a server that is alive.
        if (!own || own.ageMs > performance.now() - began) return;
        const alone = aloneOn(own.pid);
        const end = Date.now() + WAIT_MS;
        for (let since = Date.now(); Date.now() - since < ALONE_MS;) {
            if (!(yield* ask(alone))) since = Date.now();
            if (since > end) return;
            yield* Effect.sleep(LOOK_MS);
        }
        // One statement, so that a server which starts right now keeps what it claims.
        yield* db.execute(sql`
            with alone as materialized (select ${alone} as yes),
            schedules as (
                update brick_schedules set lease_until = now() - interval '1 second'
                where ${heldSchedule} and (select yes from alone)
            ),
            deliveries as (
                update brick_outbox set claimed_at = 'epoch'
                where ${heldDelivery} and (select yes from alone)
            ),
            rounds as (
                update monitors m set round_at = null, round_deadline = null
                where ${heldRound} and (select yes from alone)
            )
            delete from location_checks using monitors m
            where location_checks.monitor_id = m.id and location_checks.round_at = m.round_at
              and ${heldRound} and (select yes from alone)`);
    });
    await Effect.runPromise(work.pipe(Effect.provide(database.layer)));
}
