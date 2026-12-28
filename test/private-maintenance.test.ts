import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { Mailer, type Mail } from "../src/notify";
import { monitors as monitorsTable, statusPages, statusSubscribers } from "../src/schema";
import { afterEachTest } from "./after-each";
import { describeDatabase } from "./db";
import { crudOf, open } from "./helpers";

const TITLE = "Replace the stolen firewall";
const DOMAIN = "status.acme.test";
const MINUTE = 60_000;
const dirs: string[] = [];
afterEachTest.push(async () => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describeDatabase("a maintenance window with Show on status pages off", () => {
    const setUp = async (
        window: { startsAt?: number; endsAt?: number; showOnStatusPages?: boolean } = {},
    ) => {
        const staticDir = mkdtempSync(join(tmpdir(), "private-window-"));
        dirs.push(staticDir);
        writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Wakebird</title>");
        const mails: Mail[] = [];
        const mailer = Layer.succeed(Mailer, {
            send: (mail) => Effect.sync(() => void mails.push(mail)),
        });
        const x = await open({ staticDir, mailer });
        const a = await x.signUp();
        const slack = await a.call("/api/uptime/channel", {
            name: "hook",
            kind: "webhook",
            config: { url: "https://hooks.test/s" },
        });
        const m = await x.addMonitor(a, { name: "API", retries: 0, channelIds: [slack.id] });
        const page = await a.call("/api/uptime/status-page", {
            slug: "acme",
            title: "Acme",
            emailUpdates: "all",
            groups: [{ name: "All", monitorIds: [m.id] }],
        });
        await x.db
            .update(statusPages)
            .set({ domain: DOMAIN, domainVerifiedAt: Date.now() })
            .where(eq(statusPages.id, page.id));
        await x.db.insert(statusSubscribers).values({
            id: "ann",
            orgId: a.orgId,
            pageId: page.id,
            email: "ann@example.com",
            confirmedAt: Date.now(),
            mailedAt: Date.now(),
        });
        const { token } = await a.call("/api/uptime/set-monitor-badges", {
            id: m.id,
            enabled: true,
        });

        // On a minute that nothing else has, so that a time that gets out is seen.
        const { startsAt, endsAt } = {
            startsAt: Date.UTC(new Date().getUTCFullYear() - 1, 0, 2, 3, 7),
            endsAt: Date.now() + 1000 * MINUTE,
            ...window,
        };
        const plan = () =>
            a.call("/api/uptime/maintenance", {
                title: TITLE,
                startsAt,
                endsAt,
                monitorIds: [m.id],
                showOnStatusPages: false,
                ...window,
            });
        const check = async (down: boolean) => {
            if (down) x.world.down.add("https://site.test/");
            else x.world.down.delete("https://site.test/");
            await a.call("/api/uptime/check", { id: m.id });
            await x.settle();
        };
        const get = async (path: string, host = "localhost") =>
            (await x.app.handle(new Request(`http://${host}${path}`))).text();
        const visitors = async () => {
            const { domainSlug } = JSON.parse(await get(`/api/uptime/instance?host=${DOMAIN}`));
            expect(domainSlug).toBe("acme");
            return {
                html: await get("/status/acme"),
                data: await get("/api/uptime/public-status?slug=acme"),
                feed: await get("/status/acme/rss"),
                domainHtml: await get("/", DOMAIN),
                domainData: await get(`/api/uptime/public-status?slug=${domainSlug}`, DOMAIN),
                domainFeed: await get("/rss", DOMAIN),
                badge: await get(`/badge/${token}/status.svg`),
                uptimeBadge: await get(`/badge/${token}/uptime/24h.svg`),
                timeBadge: await get(`/badge/${token}/response-time.svg`),
            };
        };
        const noTrace = (texts: Record<string, string>) => {
            for (const [name, text] of Object.entries(texts))
                for (const secret of [
                    TITLE,
                    "aintenance",
                    "rivate",
                    String(startsAt),
                    String(endsAt),
                    new Date(startsAt).toISOString().slice(0, 16),
                    new Date(startsAt).toUTCString().slice(0, 22),
                ])
                    // The list of windows is always in the data, and empty.
                    expect({
                        name,
                        secret,
                        found: text.replace('"maintenance":[]', "").includes(secret),
                    }).toEqual({ name, secret, found: false });
        };
        const seen = async () => JSON.parse((await visitors()).data);
        return { x, a, m, mails, plan, check, visitors, noTrace, seen };
    };

    type Setup = Awaited<ReturnType<typeof setUp>>;

    it("shows no trace on any public way out while the monitor fails, and alerts nobody", async () => {
        const t = await setUp();
        await t.check(false);
        await t.plan();
        await t.check(true);
        const texts = await t.visitors();
        t.noTrace(texts);
        const page = JSON.parse(texts.data);
        expect(page.groups[0].monitors[0].state).toBe("unknown");
        expect(page.overall).toBe("nodata");
        expect(page.incidents).toEqual([]);
        expect(page.maintenance).toEqual([]);
        expect(JSON.parse(texts.domainData)).toEqual(page);
        expect(texts.badge).toContain("unknown");
        expect(texts.feed).not.toContain("<item>");
        expect(texts.domainFeed).toBe(texts.feed);
        expect(t.mails).toEqual([]);
        expect(t.x.notifier.sent).toEqual([]);
    });

    it("says up while the checks succeed, and announces no window that is still to come", async () => {
        const t = await setUp();
        await t.plan();
        await t.check(false);
        expect(await t.seen()).toMatchObject({
            overall: "operational",
            groups: [{ monitors: [{ state: "up" }] }],
        });
        expect((await t.visitors()).badge).toContain("up");

        const later = await setUp({
            startsAt: Date.now() + 60 * MINUTE,
            endsAt: Date.now() + 120 * MINUTE,
        });
        await later.check(false);
        await later.plan();
        later.noTrace(await later.visitors());
    });

    it("keeps an outage that visitors knew of before the window, until a check succeeds", async () => {
        const t = await setUp();
        await t.check(false);
        await t.check(true);
        expect((await t.seen()).overall).toBe("outage");
        t.mails.length = 0;
        await t.plan();
        await t.check(true);
        const during = await t.seen();
        expect(during.groups[0].monitors[0].state).toBe("down");
        expect(during.incidents).toHaveLength(1);
        expect((await t.visitors()).feed).toContain("API is not responding");
        await t.check(false);
        expect(await t.seen()).toMatchObject({
            overall: "operational",
            incidents: [],
            groups: [{ monitors: [{ state: "up" }] }],
        });
        const cleared = await t.visitors();
        expect(cleared.feed).not.toContain("not responding");
        t.noTrace(cleared);
        expect(t.mails).toEqual([]);

        // The window is over, and the next check has not come yet.
        const [window] = (await t.a.call("/api/uptime/maintenance/query", {})).items;
        await crudOf(t.a, "maintenance").update(window.id, { endsAt: Date.now() - 1 });
        expect((await t.seen()).overall).toBe("operational");
        await t.check(true);
        expect((await t.seen()).overall).toBe("outage");
    });

    it("goes by the check in the window until the next one, whatever happened to the window", async () => {
        const state = (page: any) => page.groups[0].monitors[0].state;
        const endings = {
            deleted: (t: Setup, id: string) => crudOf(t.a, "maintenance").remove(id),
            "without the monitor": (t: Setup, id: string) =>
                crudOf(t.a, "maintenance").update(id, { monitorIds: [] }),
        };
        for (const [ending, end] of Object.entries(endings)) {
            const t = await setUp();
            await t.check(false);
            const failing = await t.plan();
            await t.check(true);
            await end(t, failing.id);
            expect([ending, state(await t.seen())]).toEqual([ending, "unknown"]);
            await t.check(true);
            expect([ending, state(await t.seen())]).toEqual([ending, "down"]);

            const over = await t.plan();
            await t.check(false);
            await end(t, over.id);
            const texts = await t.visitors();
            expect([ending, state(JSON.parse(texts.data))]).toEqual([ending, "up"]);
            expect(JSON.parse(texts.data).incidents).toEqual([]);
            expect(texts.feed).not.toContain("not responding");
        }
    });

    it("does the same after a public window, which says maintenance while it runs", async () => {
        const t = await setUp();
        await t.check(false);
        const made = await t.a.call("/api/uptime/maintenance", {
            title: "Database upgrade",
            kind: "manual",
            monitorIds: [t.m.id],
        });
        await t.check(true);
        expect(await t.seen()).toMatchObject({ overall: "maintenance" });
        await crudOf(t.a, "maintenance").update(made.id, { active: false });
        expect(await t.seen()).toMatchObject({ overall: "nodata", maintenance: [] });
    });

    it("leaves a failure outside a window to the retries, and one that follows something else to its first check", async () => {
        const t = await setUp();
        const monitors = crudOf(t.a, "monitor");
        await monitors.update(t.m.id, { retries: 2 });
        await t.check(false);
        await t.check(true);
        expect((await t.seen()).overall).toBe("operational");

        await t.plan();
        await t.check(true);
        expect((await t.seen()).overall).toBe("nodata");
        // As an edit of the matchers or of the components does.
        await t.x.db.update(monitorsTable).set({ lastCheckedAt: null });
        expect((await t.seen()).overall).not.toBe("nodata");
    });

    it("lets a public window of the same monitor speak for itself", async () => {
        const t = await setUp();
        await t.plan();
        await t.a.call("/api/uptime/maintenance", {
            title: "Database upgrade",
            kind: "manual",
            monitorIds: [t.m.id],
        });
        await t.check(true);
        const page = await t.seen();
        expect(page.groups[0].monitors[0].state).toBe("maintenance");
        expect(page.maintenance.map((w: any) => w.title)).toEqual(["Database upgrade"]);
        expect(JSON.stringify(page)).not.toContain(TITLE);
        expect((await t.a.call("/api/uptime/overview")).monitors[0]).toMatchObject({
            maintenance: true,
            privateMaintenance: false,
        });
    });

    it("tells the team everywhere, marked as private", async () => {
        const t = await setUp();
        const made = await t.plan();
        await t.check(true);
        expect(made.showOnStatusPages).toBe(false);
        expect((await t.a.call("/api/uptime/overview")).monitors[0]).toMatchObject({
            maintenance: true,
            privateMaintenance: true,
        });
        const { key } = await t.a.call("/api/uptime/create-api-key", { name: "k", access: "read" });
        const read = async (path: string) =>
            (
                await t.x.send(`/api/v1${path}`, "GET", undefined, {
                    authorization: `Bearer ${key}`,
                })
            ).json() as any;
        const tool = async (name: string, args: Record<string, unknown>) => {
            const response = await t.x.send(
                "/mcp",
                "POST",
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name, arguments: args },
                },
                {
                    accept: "application/json, text/event-stream",
                    authorization: `Bearer ${key}`,
                },
            );
            const text = await response.text();
            const json = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
            return JSON.parse(json.result.content[0].text);
        };
        expect((await read("/monitors")).monitors[0]).toMatchObject({
            maintenance: true,
            privateMaintenance: true,
        });
        const marked = { title: TITLE, showOnStatusPages: false };
        const [page] = (await read("/status-pages")).statusPages;
        expect(page.maintenance).toMatchObject([marked]);
        expect(page.overall).toBe("nodata");
        expect((await tool("get_status_page", { slug: "acme" })).maintenance).toMatchObject([
            marked,
        ]);
        const since = new Date(Date.UTC(2020, 0, 1)).toISOString();
        expect((await tool("recent_changes", { since })).changes).toContainEqual(
            expect.objectContaining({
                event: "maintenance_started",
                detail: TITLE,
                showOnStatusPages: false,
            }),
        );
    });

    it("is public unless it is switched off, and can be switched", async () => {
        const t = await setUp({ showOnStatusPages: undefined });
        const made = await t.plan();
        expect(made.showOnStatusPages).toBe(true);
        expect((await t.seen()).maintenance).toHaveLength(1);
        const windows = crudOf(t.a, "maintenance");
        await windows.update(made.id, { showOnStatusPages: false });
        expect((await t.seen()).maintenance).toEqual([]);
        await windows.update(made.id, { showOnStatusPages: true });
        expect((await t.seen()).maintenance).toHaveLength(1);
    });
});
