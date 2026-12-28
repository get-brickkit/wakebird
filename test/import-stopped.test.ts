import { expect, it } from "bun:test";
import * as Brick from "@brickkit/core";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { ApiError } from "../src/api";
import { createImporter } from "../src/import";
import { channels, dailyStats, maintenance, monitors, statusPages } from "../src/schema";
import type { Call } from "../src/writes";
import { describeDatabase } from "./db";
import { dbOf, expectStatus, fakeNet, importsOf, open, type Account } from "./helpers";

const net = fakeNet({}, () => true);
const PATHS: Record<string, string> = {
    "channel.create": "channel",
    "monitor.create": "monitor",
    "statusPage.create": "status-page",
    "maintenance.create": "maintenance",
    setPageDomain: "set-page-domain",
};
/** Two jobs of one name, and two windows of one title: only what was made before tells them apart. */
const file = (domain: string) =>
    dbOf({
        monitor: [
            { id: 1, name: "Site", type: "http", url: "https://site.example.com/", active: 1 },
            { id: 2, name: "Job", type: "push", active: 1 },
            { id: 3, name: "Job", type: "push", active: 1 },
        ],
        notification: [
            { id: 1, name: "Chat", config: '{"type":"slack","slackwebhookURL":"https://x.co/"}' },
        ],
        monitor_notification: [{ id: 1, monitor_id: 2, notification_id: 1 }],
        status_page: [{ id: 1, slug: "status", title: "Status" }],
        status_page_cname: [{ id: 1, status_page_id: 1, domain }],
        group: [{ id: 1, name: "All", status_page_id: 1, weight: 1 }],
        monitor_group: [1, 2, 3].map((id) => ({ id, monitor_id: id, group_id: 1, weight: id })),
        maintenance: [1, 2].map((id) => ({
            id,
            title: "Repair",
            active: 1,
            strategy: "recurring-interval",
            interval_day: 1,
            start_time: "02:00",
            end_time: "03:00",
            timezone: "UTC",
        })),
        monitor_maintenance: [1, 2].map((id) => ({ id, maintenance_id: id, monitor_id: id })),
        maintenance_status_page: [1, 2].map((id) => ({
            id,
            maintenance_id: id,
            status_page_id: 1,
        })),
        heartbeat: [
            { id: 1, monitor_id: 1, status: 1, time: new Date().toISOString(), ping: 20 },
            { id: 2, monitor_id: 2, status: 1, time: new Date().toISOString(), ping: 30 },
        ],
    });

/** A database that stops for good at one write, before or after that write is done, until `mend` is called. */
function failingAt(x: Awaited<ReturnType<typeof open>>, who: Account, at: number, isDone: boolean) {
    let writes = 0;
    let isDown = false;
    const gone = () => {
        throw new Error("Connection terminated unexpectedly");
    };
    const write = async <A>(run: () => Promise<A>) => {
        if (isDown) gone();
        const isLast = writes++ === at;
        if (isLast) isDown = true;
        if (isLast && !isDone) gone();
        const answer = await run();
        return isLast ? gone() : answer;
    };
    const db = new Proxy(x.db, {
        get: (target: any, name) => {
            if (isDown) gone();
            if (name !== "insert") return target[name].bind(target);
            return (table: unknown) => ({
                values: (rows: unknown) => ({
                    onConflictDoNothing: () =>
                        write(async () => target.insert(table).values(rows).onConflictDoNothing()),
                }),
            });
        },
    });
    const call: Call = (name, input) =>
        write(async () => {
            const response = await who.raw(`/api/uptime/${PATHS[name]}`, input);
            if (response.ok) return response.json();
            throw new ApiError(response.status, "refused", await response.text());
        });
    return { db, call, mend: () => void (isDown = false), writes: () => writes };
}

describeDatabase("an import that stops because the database fails", () => {
    it("goes on where it stopped, and has everything once, wherever that was", async () => {
        const x = await open({ maxConnections: 1 });
        const outcome = async (at: number, isDone: boolean) => {
            const who = await x.signUp();
            const mock = failingAt(x, who, at, isDone);
            const importer = createImporter({
                db: mock.db,
                net,
                baseURL: "http://localhost:5179",
                store: Brick.Storage({ driver: Brick.memory() }),
            });
            const ctx = { call: mock.call, orgId: who.orgId };
            const bytes = file(`status-${at}-${isDone}.example.com`);
            const { token } = await importer.preview(who.orgId, { source: "uptime-kuma", bytes });
            let report;
            let error = "";
            try {
                report = await importer.confirm(ctx, token);
            } catch (cause) {
                error = (cause as Error).message;
                mock.mend();
                report = await importer.confirm(ctx, token);
            }
            await expect(importer.confirm(ctx, token)).rejects.toThrow("has expired");
            const of = (table: any) => x.db.select().from(table).where(eq(table.orgId, who.orgId));
            const made = await of(monitors);
            const nameOf = new Map(made.map((m: any) => [m.id, m.name]));
            const days = (await x.rows(dailyStats)).filter((d: any) => nameOf.has(d.monitorId));
            const [page] = await of(statusPages);
            const result = {
                created: report.created,
                errors: report.errors,
                skipped: report.skipped,
                domains: report.domains.length,
                pushUrls: new Set(report.pushUrls.map((p) => p.url)).size,
                monitors: made.map((m: any) => [m.name, m.channelIds.length]).sort(),
                channels: (await of(channels)).length,
                pages: (await of(statusPages)).length,
                lines: page.groups[0].monitorIds.length,
                hasDomain: page.domain !== null,
                windows: (await of(maintenance)).map((w: any) => [
                    w.title,
                    w.showOnStatusPages,
                    w.monitorIds.map((id: string) => nameOf.get(id)),
                ]),
                days: days.length,
            };
            return { result, error, writes: mock.writes() };
        };
        // The first page gets the address "status", and every later one has to move.
        await outcome(Infinity, false);
        const whole = await outcome(Infinity, false);
        expect(whole.error).toBe("");
        expect(whole.result.created).toEqual({ monitors: 3, channels: 1, pages: 1, windows: 2 });
        expect(whole.result).toMatchObject({ domains: 1, pushUrls: 2, days: 2, errors: [] });
        for (let at = 0; at < whole.writes; at++)
            for (const isDone of [false, true]) {
                const { result, error } = await outcome(at, isDone);
                expect(error).toContain("The database did not answer");
                expect({ at, isDone, ...result }).toEqual({ at, isDone, ...whole.result });
            }
    });

    it("keeps the preview when nothing could be read, and the next Import now does it", async () => {
        const x = await open({ maxConnections: 1 });
        const ann = await x.signUp();
        const { preview, apply, applyRaw } = importsOf(x, ann);
        const { token } = await preview({ source: "uptime-kuma", file: file("a.example.com") });
        await x.db.execute(sql`ALTER TABLE maintenance RENAME TO away`);
        const refused = await applyRaw(token);
        await x.db.execute(sql`ALTER TABLE away RENAME TO maintenance`);
        await expectStatus(refused.clone(), 400);
        expect(await refused.text()).toContain("Nothing has been created. Press Import now again");
        expect(await x.rows(monitors)).toEqual([]);
        const report = await apply(token);
        expect(report.created).toEqual({ monitors: 3, channels: 1, pages: 1, windows: 2 });
        expect(report.errors).toEqual([]);
    });

    it("does not run twice at the same time", async () => {
        const x = await open();
        const ann = await x.signUp();
        const { preview, applyRaw } = importsOf(x, ann);
        const { token } = await preview({ source: "uptime-kuma", file: file("a.example.com") });
        const answers = await Promise.all([applyRaw(token), applyRaw(token)]);
        expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
        expect(await x.rows(monitors)).toHaveLength(3);
    });

    it("names one thing that always fails, and brings the others", async () => {
        const x = await open({ maxConnections: 1 });
        const ann = await x.signUp();
        const { preview, apply } = importsOf(x, ann);
        const { token } = await preview({ source: "uptime-kuma", file: file("a.example.com") });
        await x.db.execute(sql`ALTER TABLE status_pages ADD CONSTRAINT never CHECK (title = '')`);
        const report = await apply(token);
        await x.db.execute(sql`ALTER TABLE status_pages DROP CONSTRAINT never`);
        expect(report.created).toEqual({ monitors: 3, channels: 1, pages: 0, windows: 2 });
        expect(report.errors).toMatchObject([{ kind: "page", name: "Status" }]);
        // The errors around the one of Postgres repeat the query and its values.
        expect(report.errors[0].error).not.toMatch(/insert into|params/i);
    });

    it("can be tried again when the preview could not be read", async () => {
        const x = await open({ maxConnections: 1 });
        const ann = await x.signUp();
        const store = Brick.Storage({ driver: Brick.memory() });
        let isAway = false;
        const importer = createImporter({
            db: x.db,
            net,
            baseURL: "http://localhost:5179",
            store: {
                put: store.put,
                putIfAbsent: store.putIfAbsent,
                delete: store.delete,
                get: (key) => (isAway ? Effect.fail(new Error("away")) : store.get(key)),
            },
        });
        const { call } = failingAt(x, ann, Infinity, false);
        const bytes = file("a.example.com");
        const { token } = await importer.preview(ann.orgId, { source: "uptime-kuma", bytes });
        isAway = true;
        await expect(importer.confirm({ call, orgId: ann.orgId }, token)).rejects.toThrow("away");
        isAway = false;
        const report = await importer.confirm({ call, orgId: ann.orgId }, token);
        expect(report.created.monitors).toBe(3);
    });

    it("creates each of two monitors that have no id in the file", async () => {
        const x = await open({ maxConnections: 1 });
        const ann = await x.signUp();
        const monitorList = ["a", "b"].map((name) => ({
            name,
            type: "http",
            url: `https://${name}.example.com/`,
        }));
        const text = JSON.stringify({ monitorList });
        const { report } = await importsOf(x, ann).run({ source: "uptime-kuma", text });
        expect(report.created.monitors).toBe(2);
    });
});
