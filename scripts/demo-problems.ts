/**
 * One example of each problem state, for `bun scripts/demo.ts --problems`. All of them hold while the app runs: every
 * monitor has a last check far ahead, so none is checked by itself, and each location is written as it is shown.
 */
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { PROTOCOL } from "../src/protocol";
import {
    channels,
    checks,
    dailyStats,
    incidents,
    locations,
    maintenance,
    monitors,
    statusPages,
} from "../src/schema";
import { SERVER_LOCATION } from "../web/shared/locations";
import { UNREADABLE } from "../web/shared/status-page";

const MINUTE = 60_000;
const DAY = 86_400_000;
const REFUSED =
    "the mail server refused the recipient (550 5.1.1, no such mailbox, or relay denied)";

/**
 * `held` is the date far ahead. It goes where a date must never be reached: the last check of a monitor, and the last
 * call of a location that must stay as it is, without anything calling in for it.
 */
export async function writeProblems(db: any, orgId: string, now: number, held: number) {
    const location = (
        id: string,
        name: string,
        values: Partial<typeof locations.$inferInsert>,
    ): typeof locations.$inferInsert => ({
        id,
        orgId,
        name,
        tokenHash: randomBytes(32).toString("hex"),
        protocol: PROTOCOL,
        createdAt: now - 30 * DAY + Number(id.slice(-1)),
        ...values,
    });
    /** Silent since `ago`: already marked as gone, so no notice goes out for it. */
    const silent = (ago: number) => ({
        lastSeenAt: now - ago,
        offlineSince: now - ago + MINUTE,
    });
    await db.insert(locations).values([
        location("demo-l3", "Virginia", {
            ...silent(6 * MINUTE),
            lastFailure: {
                at: now - 5 * MINUTE,
                reason: REFUSED,
                monitor: null,
                location: { id: "demo-l3", name: "Virginia" },
            },
        }),
        location("demo-l4", "Sydney", { ...silent(3 * DAY), channelId: "demo-c1" }),
        location("demo-l5", "Tokyo", { protocol: null }),
        location("demo-l6", "London", { protocol: PROTOCOL - 1, lastSeenAt: held }),
    ]);

    await db
        .update(channels)
        .set({
            lastFailure: {
                at: now - 4 * MINUTE,
                reason: REFUSED,
                monitor: { id: "demo-m3", name: "Checkout" },
                location: null,
            },
        })
        .where(eq(channels.id, "demo-c2"));

    interface Problem {
        id: string;
        name: string;
        values?: Partial<typeof monitors.$inferInsert>;
        /** How long ago the last check was. Null: never checked. */
        lastAgo?: number | null;
        /** The error of that check. */
        error?: string;
    }
    const problems: Problem[] = [
        {
            id: "demo-x1",
            name: "Intranet",
            values: { locationIds: ["demo-l4"] },
            lastAgo: 3 * DAY,
        },
        {
            id: "demo-x2",
            name: "Search",
            values: {
                locationIds: [SERVER_LOCATION, "demo-l1", "demo-l2"],
                undecidedAt: held,
                votes: { [SERVER_LOCATION]: null, "demo-l1": null, "demo-l2": null },
            },
        },
        {
            id: "demo-x3",
            name: "Reports",
            values: {
                locationIds: [SERVER_LOCATION, "demo-l1"],
                votes: { [SERVER_LOCATION]: null, "demo-l1": null },
                broken: { "demo-l1": now - 2 * MINUTE },
            },
        },
        {
            id: "demo-x4",
            name: "Webhooks",
            values: { retries: 3, failures: 1, failingSince: now - MINUTE },
            error: "status 502 is outside 200-399",
        },
        { id: "demo-x5", name: "New service", values: { state: "pending" }, lastAgo: null },
        { id: "demo-x6", name: "Old API", values: { paused: true } },
        { id: "demo-x7", name: "Billing", error: "status 502 is outside 200-399" },
        {
            id: "demo-x8",
            name: "Payment provider",
            values: {
                type: "statuspage",
                url: "https://status.payments.example/",
                state: "down",
                failures: 2,
                failingSince: now - 20 * MINUTE,
            },
            error: `${UNREADABLE}: it did not answer`,
        },
        {
            id: "demo-x9",
            name: "Staging certificate",
            values: { type: "cert", url: "https://staging.acme.example", ignoreTls: true },
        },
    ];

    for (const [i, { id, name, values = {}, lastAgo = 30_000, error }] of problems.entries()) {
        const type = values.type ?? "http";
        await db.insert(monitors).values({
            id,
            orgId,
            name,
            type,
            url: `https://${name.toLowerCase().replaceAll(" ", "-")}.acme.example`,
            group: "Problems",
            intervalSec: 60,
            state: "up",
            channelIds: ["demo-c1", "demo-c2"],
            createdAt: now - 30 * DAY + i,
            lastCheckedAt: held,
            ...values,
        });
        if (lastAgo === null) continue;
        await db.insert(checks).values(
            Array.from({ length: 30 }, (_, g) => {
                const failed = g === 0 && error !== undefined;
                return {
                    id: `${id}-${g}`,
                    monitorId: id,
                    ok: !failed,
                    status: type === "http" ? (failed ? 502 : 200) : null,
                    latencyMs: 80 + ((i * 37 + g * 11) % 60),
                    certDaysLeft: type === "cert" ? 61 : null,
                    certNote:
                        type === "cert" ? "the certificate is not from a known authority" : null,
                    error: failed ? error : null,
                    checkedAt: now - lastAgo - g * MINUTE,
                };
            }),
        );
        await db.insert(dailyStats).values(
            Array.from({ length: 30 }, (_, ago) => {
                const day = new Date(now - lastAgo - ago * DAY).toISOString().slice(0, 10);
                return { id: `${id}:${day}`, monitorId: id, day, total: 1440, up: 1440 };
            }),
        );
    }

    await db.insert(incidents).values({
        id: `demo-x8-${now - 20 * MINUTE}`,
        orgId,
        monitorId: "demo-x8",
        startedAt: now - 20 * MINUTE,
        reason: `${UNREADABLE}: it did not answer`,
    });
    await db.insert(maintenance).values({
        id: "demo-w1",
        orgId,
        title: "Billing database upgrade",
        startsAt: now - 10 * MINUTE,
        endsAt: now + 30 * DAY,
        monitorIds: ["demo-x7"],
    });
    await db.insert(statusPages).values({
        id: "demo-p2",
        orgId,
        slug: "acme-problems",
        title: "Acme internal status",
        groups: [{ name: "Problems", monitorIds: problems.map((p) => p.id) }],
    });
}
