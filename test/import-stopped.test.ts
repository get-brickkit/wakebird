import { expect, it } from "bun:test";
import * as Brick from "@brickkit/core";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { createImporter } from "../src/import";
import { channels, dailyStats, maintenance, monitors, statusPages } from "../src/schema";
import { callAs } from "../src/services/uptime/call";
import type { Call } from "../src/writes";
import { describeDatabase } from "./db";
import { crudOf, dbOf, expectStatus, fakeNet, importsOf, open, type Account } from "./helpers";

const net = fakeNet({}, () => true);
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

type Stop = number | ((name: string, input: any) => boolean);
/** A database that stops for good at one write, before or after that write is done, until `mend` is called. */
async function failingAt(
    x: Awaited<ReturnType<typeof open>>,
    who: Account,
    at: Stop,
    isDone: boolean,
) {
    const caller = { user: { id: who.id }, org: { id: who.orgId, role: "owner" } };
    const real: Call = await x.app.runPromise(callAs("import", caller) as any);
    let writes = 0;
    let isDown = false;
    let hasStopped = false;
    const gone = () => {
        throw new Error("Connection terminated unexpectedly");
    };
    const write = async <A>(name: string, input: unknown, run: () => Promise<A>) => {
        if (isDown) gone();
        const place = writes++;
        const isIt = typeof at === "number" ? place === at : at(name, input);
        const isLast = isIt && !hasStopped;
        if (isLast) isDown = hasStopped = true;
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
                        write("history", rows, async () =>
                            target.insert(table).values(rows).onConflictDoNothing(),
                        ),
                }),
            });
        },
    });
    const call: Call = (name, input, newId) => write(name, input, () => real(name, input, newId));
    return { db, call, mend: () => void (isDown = false), writes: () => writes };
}

describeDatabase("an import that stops because the database fails", () => {
    it("goes on where it stopped, and has everything once, wherever that was", async () => {
        const x = await open({ maxConnections: 1 });
        const outcome = async (at: number, isDone: boolean) => {
            const who = await x.signUp();
            const mock = await failingAt(x, who, at, isDone);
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
        expect(await refused.text()).toContain("nothing has been created. Press Import now again");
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
        const report = await apply(token).finally(() =>
            x.db.execute(sql`ALTER TABLE status_pages DROP CONSTRAINT never`),
        );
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
        const { call } = await failingAt(x, ann, Infinity, false);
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

    /** Stops at a write, lets the team change something, and presses again. */
    const pressTwice = async (
        at: Stop,
        change: (
            who: Account,
            x: Awaited<ReturnType<typeof open>>,
            bytes: Uint8Array,
        ) => Promise<unknown>,
        isDone = false,
    ) => {
        const x = await open({ maxConnections: 1 });
        const who = await x.signUp();
        const mock = await failingAt(x, who, at, isDone);
        const importer = createImporter({
            db: mock.db,
            net,
            baseURL: "http://localhost:5179",
            store: Brick.Storage({ driver: Brick.memory() }),
        });
        const ctx = { call: mock.call, orgId: who.orgId };
        const bytes = file("a.example.com");
        const { token } = await importer.preview(who.orgId, { source: "uptime-kuma", bytes });
        await expect(importer.confirm(ctx, token)).rejects.toThrow("did not answer");
        mock.mend();
        await change(who, x, bytes);
        const report = await importer.confirm(ctx, token);
        const names = new Map((await x.rows(monitors)).map((m: any) => [m.id, m.name]));
        const named = (ids: string[]) => ids.map((id) => names.get(id) ?? "GONE");
        const page = (await x.rows(statusPages)).find((p: any) => p.groups.length > 0);
        return { x, report, page, lines: page && named(page.groups[0].monitorIds), named };
    };
    const removeOf = async (x: any, who: Account, table: any, resource: string, name: string) => {
        for (const row of await x.rows(table))
            if (row.name === name) await crudOf(who, resource).remove(row.id);
    };
    const GONE = "it was deleted after this import had created it";

    it("goes on without the monitors that were deleted since, and says so", async () => {
        for (const at of ["statusPage.create", "maintenance.create"]) {
            const { report, lines, x, named } = await pressTwice(
                (name) => name === at,
                (who, x) => removeOf(x, who, monitors, "monitor", "Site"),
            );
            expect(report.errors).toEqual([]);
            expect(report.created).toEqual({
                monitors: 2,
                channels: 1,
                pages: 1,
                windows: 1,
            });
            expect(report.skipped).toEqual([
                { kind: "monitor", name: "Site", reason: GONE },
                { kind: "window", name: "Repair", reason: "none of its monitors were imported" },
            ]);
            if (at === "statusPage.create") expect(lines).toEqual(["Job", "Job"]);
            expect((await x.rows(maintenance)).map((w: any) => named(w.monitorIds))).toEqual([
                ["Job"],
            ]);
        }
    });

    it("gives no address of a job that was deleted, and no page without a line", async () => {
        const { report, page } = await pressTwice(
            (name) => name === "statusPage.create",
            async (who, x) => {
                for (const name of ["Site", "Job"])
                    await removeOf(x, who, monitors, "monitor", name);
            },
        );
        expect(report.pushUrls).toEqual([]);
        expect(report.created).toEqual({ monitors: 0, channels: 1, pages: 0, windows: 0 });
        expect(report.errors).toEqual([]);
        expect(page).toBeUndefined();
    });

    it("creates the other monitors when the channel was deleted", async () => {
        const { x, report } = await pressTwice(
            (name, input) => name === "monitor.create" && input.name === "Job",
            (who, x) => removeOf(x, who, channels, "channel", "Chat"),
        );
        expect(report.errors).toEqual([]);
        expect(report.created).toMatchObject({ monitors: 3, channels: 0 });
        expect(report.skipped).toEqual([{ kind: "channel", name: "Chat", reason: GONE }]);
        expect((await x.rows(monitors)).flatMap((m: any) => m.channelIds)).toEqual([]);
    });

    it("never takes a row of somebody else for its own, however alike the names are", async () => {
        const internal = "https://internal.example.com/";
        for (const isDone of [false, true]) {
            const { x, report, page } = await pressTwice(
                (name, input) => name === "monitor.create" && input.name === "Site",
                async (who) => {
                    await who.call("/api/uptime/monitor", { name: "Site", url: internal });
                    await who.call("/api/uptime/monitor", { name: "Job", type: "push" });
                    await who.call("/api/uptime/maintenance", {
                        title: "Repair",
                        kind: "daily",
                        startTime: "02:00",
                        durationMin: 60,
                        timezone: "UTC",
                        monitorIds: [],
                    });
                },
                isDone,
            );
            expect(report.created).toEqual({ monitors: 3, channels: 1, pages: 1, windows: 2 });
            const rows = await x.rows(monitors);
            expect(rows).toHaveLength(5);
            const theirs = rows.filter((m: any) => m.url === internal).map((m: any) => m.id);
            expect(theirs).toHaveLength(1);
            expect(page.groups[0].monitorIds).toHaveLength(3);
            expect(page.groups[0].monitorIds).not.toContain(theirs[0]);
            expect(report.pushUrls).toHaveLength(2);
        }
    });

    it("makes its own page next to one with its title and address", async () => {
        const { x, report } = await pressTwice(
            (name) => name === "statusPage.create",
            (who) =>
                who.call("/api/uptime/status-page", {
                    title: "Status",
                    slug: "status",
                    groups: [],
                }),
        );
        expect(report.created.pages).toBe(1);
        expect(report.warnings.join()).toContain("the address /status/status is taken");
        const pages = await x.rows(statusPages);
        expect(pages.map((p: any) => p.groups.length).sort()).toEqual([0, 1]);
    });

    it("keeps a monitor that somebody made in between, by hand or by an import in another tab", async () => {
        const atSite: Stop = (name, input) => name === "monitor.create" && input.name === "Site";
        const changes: Parameters<typeof pressTwice>[1][] = [
            (who) =>
                who.call("/api/uptime/monitor", { name: "Site", url: "https://site.example.com/" }),
            (who, x, bytes) => importsOf(x, who).run({ source: "uptime-kuma", file: bytes }),
        ];
        for (const change of changes) {
            const { x, report } = await pressTwice(atSite, change);
            const sites = (await x.rows(monitors)).filter((m: any) => m.name === "Site");
            expect(sites).toHaveLength(1);
            expect(report.created.monitors).toBe(2);
            expect(report.skipped).toContainEqual({
                kind: "monitor",
                name: "Site",
                reason: "a monitor for the same target is already there",
            });
            expect(report.errors).toEqual([]);
        }
    });

    it("does not show a monitor that got a private name in between", async () => {
        const { lines, report } = await pressTwice(
            (name) => name === "statusPage.create",
            async (who, x) =>
                x.db
                    .update(monitors)
                    .set({ name: "PRIVATE customer" })
                    .where(eq(monitors.name, "Site")),
        );
        expect(lines).toEqual(["Job", "Job"]);
        expect(report.skipped).toMatchObject([{ kind: "line" }]);
    });

    it("lets no request choose the id of a row", async () => {
        const x = await open({ maxConnections: 1 });
        const ann = await x.signUp();
        const id = "00000000-0000-4000-8000-000000000000";
        for (const [resource, body] of [
            ["monitor", { name: "A", url: "https://a.example.com/" }],
            ["channel", { name: "A", kind: "slack", config: { url: "https://x.co/" } }],
            ["status-page", { title: "A", slug: "a", groups: [] }],
            ["maintenance", { title: "A", kind: "manual", monitorIds: [] }],
        ] as const) {
            await crudOf(ann, resource).create({ ...body, id, newId: id });
            expect((await crudOf(ann, resource).get(id)).status).toBe(404);
        }
    });

    it("names the lines that its page left out again, when it stops after the page", async () => {
        const x = await open({ maxConnections: 1 });
        const who = await x.signUp();
        await who.call("/api/uptime/monitor", {
            name: "PRIVATE",
            url: "https://site.example.com/",
        });
        const mock = await failingAt(x, who, (name) => name === "maintenance.create", false);
        const importer = createImporter({
            db: mock.db,
            net,
            baseURL: "http://localhost:5179",
            store: Brick.Storage({ driver: Brick.memory() }),
        });
        const ctx = { call: mock.call, orgId: who.orgId };
        const bytes = file("a.example.com");
        const { token } = await importer.preview(who.orgId, { source: "uptime-kuma", bytes });
        await expect(importer.confirm(ctx, token)).rejects.toThrow("did not answer");
        mock.mend();
        const { skipped } = await importer.confirm(ctx, token);
        expect(skipped.filter((s) => s.kind === "line").map((s) => s.name)).toEqual([
            "Site (Status)",
        ]);
    });

    it("creates everything once also when two run at the same time after all", async () => {
        const x = await open({ maxConnections: 2 });
        const who = await x.signUp();
        const { call } = await failingAt(x, who, Infinity, false);
        const store = Brick.Storage({ driver: Brick.memory() });
        const importer = createImporter({
            db: x.db,
            net,
            baseURL: "http://localhost:5179",
            // As if the lock had ended.
            store: {
                get: store.get,
                put: store.put,
                delete: store.delete,
                putIfAbsent: () => Effect.succeed({ stored: true }),
            },
        });
        const ctx = { call, orgId: who.orgId };
        const bytes = file("a.example.com");
        const { token } = await importer.preview(who.orgId, { source: "uptime-kuma", bytes });
        await Promise.all([importer.confirm(ctx, token), importer.confirm(ctx, token)]);
        const counts = [monitors, channels, statusPages, maintenance].map(
            async (table) => (await x.rows(table)).length,
        );
        expect(await Promise.all(counts)).toEqual([3, 1, 1, 2]);
    });
});
