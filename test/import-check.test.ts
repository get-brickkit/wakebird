import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { parseImport } from "../src/import";
import { checkPlan } from "../src/import-check";
import { parseCheckmate } from "../src/import-checkmate";
import { parseGatusConfig } from "../src/import-gatus";
import { parseKumaDb } from "../src/import-kuma";
import { previewOf, type Plan } from "../src/import-plan";
import { maintenance, monitors, statusPages } from "../src/schema";
import { describeDatabase } from "./db";
import { dbOf, fakeNet, importsOf, open, type Account } from "./helpers";

type Row = Record<string, unknown>;
const net = fakeNet({}, (address) => !address.startsWith("10."));
const left = (plan: Plan) => plan.skipped.map((s) => `${s.kind}:${s.name}:${s.reason}`);
const readDb = (tables: Record<string, Row[]>) =>
    parseImport({ source: "uptime-kuma", bytes: dbOf(tables) }, net);
const site = (id: number, more: Row = {}): Row => ({
    id,
    name: `Site ${id}`,
    type: "http",
    url: `https://s${id}.example.com/`,
    active: 1,
    ...more,
});
const WINDOW: Row = {
    title: "Firewall change",
    active: 1,
    strategy: "recurring-interval",
    interval_day: 1,
    start_time: "02:00",
    end_time: "03:00",
    timezone: "Europe/Berlin",
};
const page = (id: number, slug: string, monitorId: number) => ({
    status_page: { id, slug, title: slug.toUpperCase() },
    group: { id, name: "Web", status_page_id: id, weight: 1 },
    monitor_group: { id, monitor_id: monitorId, group_id: id, weight: 1 },
});

describe("a maintenance window that was not public", () => {
    const [a, b] = [page(1, "a", 1), page(2, "b", 1)];
    const file = (shownOn: number[]) => ({
        monitor: [site(1), site(2)],
        status_page: [a.status_page, b.status_page],
        group: [a.group, b.group],
        monitor_group: [a.monitor_group, b.monitor_group],
        maintenance: [
            { ...WINDOW, id: 1 },
            { ...WINDOW, id: 2, title: "Not on a page" },
        ],
        monitor_maintenance: [
            { id: 1, maintenance_id: 1, monitor_id: 1 },
            { id: 2, maintenance_id: 2, monitor_id: 2 },
        ],
        maintenance_status_page: [
            { id: 9, maintenance_id: 99, status_page_id: 99 },
            ...shownOn.map((status_page_id, id) => ({ id, maintenance_id: 1, status_page_id })),
        ],
    });

    it("comes along as private when a page would show it that did not show it before", async () => {
        const plan = await readDb(file([1]));
        expect(plan.maintenance.map((w) => [w.title, w.showOnStatusPages])).toEqual([
            ["Firewall change", false],
            ["Not on a page", false],
        ]);
        expect(plan.skipped).toEqual([]);
    });

    it("comes along as private when no page showed it, also when none has its monitors", async () => {
        const base = file([1]);
        const [first] = base.maintenance;
        const alone = { monitor: base.monitor, monitor_maintenance: base.monitor_maintenance };
        const secret = async (tables: Record<string, Row[]>) =>
            (await readDb({ ...alone, maintenance: [first!], ...tables })).maintenance.map(
                (w) => w.showOnStatusPages,
            );
        expect(await secret({})).toEqual([false]);
        // Its page is left out, because it is not published.
        const hidden = {
            status_page: [{ ...a.status_page, published: 0 }],
            group: [a.group],
            monitor_group: [a.monitor_group],
            maintenance_status_page: [{ id: 1, maintenance_id: 1, status_page_id: 1 }],
        };
        expect(await secret(hidden)).toEqual([false]);
        // The same page, published.
        expect(await secret({ ...hidden, status_page: [a.status_page] })).toEqual([undefined]);
    });

    it("comes along as private when it has ended or is switched off", async () => {
        const base = file([]);
        const [first, second] = base.maintenance;
        const plan = await readDb({
            ...base,
            maintenance: [
                {
                    ...first,
                    strategy: "single",
                    start_date: "2020-01-01 10:00:00",
                    end_date: "2020-01-01 12:00:00",
                },
                second!,
                { ...first, id: 3, title: "Off", active: 0 },
            ],
            monitor_maintenance: [
                ...base.monitor_maintenance,
                { id: 3, maintenance_id: 3, monitor_id: 1 },
            ],
        });
        expect(plan.maintenance.map((w) => [w.title, w.active, w.showOnStatusPages])).toEqual([
            ["Firewall change", true, false],
            ["Not on a page", true, false],
            ["Off", false, false],
        ]);
        expect(plan.skipped).toEqual([]);
    });

    it("comes along as private when it begins in more than a year", async () => {
        const base = file([]);
        const [first, second] = base.maintenance;
        const year = new Date().getUTCFullYear() + 3;
        const dates = {
            strategy: "single",
            start_date: `${year}-01-01 10:00:00`,
            end_date: `${year}-01-01 12:00:00`,
        };
        const plan = await readDb({ ...base, maintenance: [{ ...first, ...dates }, second!] });
        expect(plan.maintenance[0]).toMatchObject({ kind: "once", showOnStatusPages: false });
    });

    it("comes along when every page with its monitors showed it", async () => {
        const plan = await readDb(file([1, 2]));
        expect(plan.maintenance[0]).toMatchObject({ title: "Firewall change" });
        expect(plan.maintenance[0]!.showOnStatusPages).toBeUndefined();
        expect(plan.skipped).toEqual([]);
    });
});

describe("a kuma.db copied while Uptime Kuma runs", () => {
    it("is read without its second file, and says that the newest changes may be missing", () => {
        const dir = mkdtempSync(join(tmpdir(), "kuma-wal-"));
        const db = new Database(join(dir, "kuma.db"));
        db.run("PRAGMA journal_mode = WAL");
        db.run("CREATE TABLE monitor (id, name, type, url)");
        db.run("INSERT INTO monitor VALUES (1, 'Old', 'http', 'https://old.example.com')");
        db.run("PRAGMA wal_checkpoint(TRUNCATE)");
        db.run("INSERT INTO monitor VALUES (2, 'New', 'http', 'https://new.example.com')");
        copyFileSync(join(dir, "kuma.db"), join(dir, "copy.db"));
        const plan = parseKumaDb(readFileSync(join(dir, "copy.db")));
        db.close();
        rmSync(dir, { recursive: true, force: true });
        const note =
            "If Uptime Kuma was running when you copied this, the newest changes may be missing. Stop it and copy the file again.";
        expect(plan.monitors.map((m) => m.spec.name)).toEqual(["Old"]);
        expect(plan.warnings).toContain(note);
        expect(parseKumaDb(dbOf({ monitor: [site(1)] })).warnings).not.toContain(note);
    });
});

describe("what creating would refuse", () => {
    it("is left out of the plan, with a reason", async () => {
        const long = `https://x.example.com/${"a".repeat(2048)}`;
        const codes = Array.from({ length: 30 }, (_, i) => String(200 + i));
        const once = { ...WINDOW, strategy: "single", timezone: "UTC" };
        const plan = await readDb({
            monitor: [
                site(1, { name: "Codes", accepted_statuscodes_json: JSON.stringify(codes) }),
                site(2, { name: "Long", url: long }),
                { id: 3, name: "No port", type: "port", hostname: "db.example.com" },
                { id: 4, name: "No host", type: "port", port: 5432 },
                site(5, { name: "Not a URL", url: "https://me:SECRET pw@/" }),
                site(6, { name: "Private", url: "http://10.0.0.5/" }),
                site(7),
            ],
            maintenance: [
                {
                    ...WINDOW,
                    id: 1,
                    title: "Day 45",
                    strategy: "recurring-day-of-month",
                    days_of_month: "[45]",
                },
                {
                    ...once,
                    id: 2,
                    title: "Backwards",
                    start_date: "2027-01-02 10:00:00",
                    end_date: "2027-01-01 10:00:00",
                },
                { ...WINDOW, id: 3, title: "Of nothing" },
                { ...WINDOW, id: 4, title: "Fine" },
            ],
            monitor_maintenance: [7, 7, 3, 7].map((monitor_id, i) => ({
                id: i,
                maintenance_id: i + 1,
                monitor_id,
            })),
        });
        expect(plan.monitors.map((m) => m.spec.name)).toEqual(["Site 7"]);
        expect(plan.maintenance.map((w) => w.title)).toEqual(["Fine"]);
        expect(plan.skipped.map((s) => s.name).sort()).toEqual(
            [
                "Backwards",
                "Codes",
                "Day 45",
                "Long",
                "No host",
                "No port",
                "Not a URL",
                "Of nothing",
                "Private",
            ].sort(),
        );
        expect(JSON.stringify(plan.skipped)).not.toContain("SECRET");
    });
});

describe("the preview", () => {
    it("shows no login of an address", async () => {
        const plan = await readDb({
            monitor: [site(1, { url: "https://me:SECRET@s.example.com/path?key=SECRET#SECRET" })],
        });
        const [shown] = previewOf(plan).monitors;
        expect(shown!.target).toBe("https://s.example.com/path");
    });

    it("counts entries with the same name in a warning", async () => {
        const plan = await readDb({
            monitor: [1, 2, 3].map((id) =>
                site(id, { name: id < 3 ? "API" : "Web", auth_method: "ntlm", proxy_id: 1 }),
            ),
        });
        expect(plan.warnings.join("\n")).toContain("directly: 2 × API, Web");
    });

    it("names a weekday that cannot be read", async () => {
        const plan = await readDb({
            monitor: [site(1)],
            maintenance: [
                { ...WINDOW, id: 1, strategy: "recurring-weekday", weekdays: '[1, "x", 9]' },
            ],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
        });
        expect(plan.maintenance[0]!.weekdays).toEqual([1]);
        expect(plan.warnings.join("\n")).toContain("could not be read and was left out: Firewall");
    });

    it("names every setting of a Gatus file, also of one with only suites", async () => {
        const read = (text: string) => parseImport({ source: "gatus", text }, net);
        const plan = await read(`
concurrency: 5
debug: true
disable-monitoring-lock: true
skip-invalid-config-update: true
endpoints: [{ name: a, url: "https://a.example.com" }]
`);
        expect(plan.warnings.join("\n")).toContain(
            "concurrency, debug, disable-monitoring-lock, skip-invalid-config-update",
        );
        expect(left(await read("suites: [{ name: flow }]"))).toEqual([
            "monitor:flow:suites are not supported",
        ]);
    });

    it("does not compare an answer with a value that had to be cut", async () => {
        const plan = await readDb({
            monitor: [
                site(1, { type: "keyword", keyword: "x".repeat(201), invert_keyword: 1 }),
                site(2, { type: "json-query", json_path: "a", expected_value: "x".repeat(501) }),
            ],
        });
        expect(plan.monitors.map((m) => m.spec.keyword ?? m.spec.jsonPath)).toEqual([
            undefined,
            undefined,
        ]);
        expect(plan.warnings.join("\n")).toContain("Site 1 (too long), Site 2 (too long)");
    });

    it("Gatus: reads host names without the last dot, and no status from conditions it cannot read", async () => {
        const text = `
endpoints:
  - { name: ns, url: "1.1.1.1", dns: { query-name: a.com, query-type: NS }, conditions: ["[BODY] == pat(*.iana.net.)"] }
  - { name: text, url: "https://a.example.com", conditions: "[STATUS] == 200" }
  - { name: absent, url: "https://a.example.com", conditions: ["[BODY].error != x"] }
  - { name: v6, url: "[2606:4700:4700::1111]:53", dns: { query-name: a.com, query-type: A } }
  - { name: whole, url: "\${API}" }
`;
        const plan = await parseImport({ source: "gatus", text }, net);
        const [ns, broken, , v6] = plan.monitors;
        expect(v6!.spec.dnsServer).toBe("2606:4700:4700::1111");
        expect(plan.warnings.join("\n")).toMatch(/Check these: .*absent \(\[BODY\]\.error\)/);
        expect(plan.warnings.join("\n")).toMatch(/placeholder.*: whole/);
        expect(ns!.spec.keyword).toBe(".iana.net");
        expect(broken!.spec.acceptedStatus).toBeUndefined();
    });

    it("Checkmate: names a page without monitors, and does not use an ntfy password as a token", async () => {
        const plan = parseCheckmate({
            monitors: [{ id: "1", name: "Box", type: "docker" }],
            notifications: [
                {
                    id: "n",
                    notificationName: "Push",
                    type: "ntfy",
                    topic: "ops",
                    ntfyAuthType: "basic",
                    ntfyUsername: "me",
                    accessToken: "SECRET",
                },
            ],
            statusPages: [{ companyName: "Acme", url: "acme", monitors: ["1"] }],
        });
        expect(plan.channels[0]!.config.token).toBeUndefined();
        expect(plan.warnings.join("\n")).toContain("copied: Push (user name and password)");
        expect(left(plan)).toContain("page:Acme:none of its monitors can be imported");
        expect(plan.statusPages).toEqual([]);
    });
});

describe("a file made to hold up the server", () => {
    it("is read at once: nested groups, and the same links again and again", () => {
        const count = 1000;
        const groups = Array.from({ length: count }, (_, i) => ({
            id: i + 1,
            name: `G${i}`,
            type: "group",
            active: i === 0 ? 0 : 1,
            parent: i || null,
        }));
        const started = performance.now();
        const plan = parseKumaDb(
            dbOf({
                monitor: [
                    ...groups,
                    ...Array.from({ length: count }, (_, i) => site(5000 + i, { parent: count })),
                ],
                maintenance: [{ ...WINDOW, id: 1 }],
                monitor_maintenance: Array.from({ length: 10 * count }, (_, i) => ({
                    id: i,
                    maintenance_id: 1,
                    monitor_id: (i % count) + 1,
                })),
            }),
        );
        // It took 19 seconds when each link walked through the whole file.
        expect(performance.now() - started).toBeLessThan(4000);
        expect(plan.monitors).toHaveLength(count);
        expect(plan.monitors.every((m) => m.paused)).toBe(true);
    });

    it("is read at once: a very long Gatus condition, and an alert with its own settings on every endpoint", () => {
        const endpoints = Array.from({ length: 5000 }, (_, i) => ({
            name: `e${i}`,
            url: "https://a.example.com",
            alerts: [
                { type: "slack", "provider-override": { "webhook-url": `https://x.co/${i}` } },
            ],
        }));
        const text = JSON.stringify({
            alerting: { slack: { "webhook-url": "https://x.co/" } },
            endpoints: [
                { name: "b", url: "https://b.example.com", body: "${a:-".repeat(200_000) },
                ...endpoints,
                {
                    name: "a",
                    url: "https://a.example.com",
                    conditions: [
                        `a${" ".repeat(200_000)}a`,
                        ...Array(1000).fill(`a${" ".repeat(4900)}a`),
                        ...Array(1000).fill(`[BODY] != pat(a${"*".repeat(4900)}a)`),
                    ],
                },
            ],
        });
        const started = performance.now();
        expect(parseGatusConfig(text).channels).toHaveLength(5000);
        expect(performance.now() - started).toBeLessThan(4000);
    });
});

describe("a few lines of YAML that stand for billions of values", () => {
    it("are refused", () => {
        const lines = Array.from(
            { length: 12 },
            (_, i) => `x${i + 1}: &x${i + 1} [${Array(10).fill(`*x${i}`).join(", ")}]`,
        );
        const text = ["x0: &x0 [a]", ...lines, "endpoints: [{ name: a, conditions: *x12 }]"];
        expect(() => parseGatusConfig(text.join("\n"))).toThrow(/not valid YAML/);
    });
});

describe("small things of a plan", () => {
    it("leaves a group off the page that is not public", async () => {
        const [a, b] = [page(1, "a", 1), page(1, "a", 2)];
        const plan = await readDb({
            monitor: [site(1), site(2)],
            status_page: [a.status_page],
            group: [
                { ...a.group, public: 1 },
                { ...b.group, id: 2, name: "Hidden", public: 0 },
            ],
            monitor_group: [a.monitor_group, { ...b.monitor_group, id: 2, group_id: 2 }],
        });
        expect(plan.statusPages[0]!.groups.map((g) => g.name)).toEqual(["Web"]);
        expect(plan.warnings.join("\n")).toContain("were left off the page: A (Hidden)");
    });

    it("uses the usual codes when one of several status conditions cannot be read", async () => {
        const text = `
endpoints:
  - { name: a, url: "https://a.example.com", conditions: ["[STATUS] >= 200", "[STATUS] < \${MAX}"] }
  - { name: b, url: "https://b.example.com", conditions: ["[STATUS] >= 200", "300 > [STATUS]"] }
`;
        const plan = await parseImport({ source: "gatus", text }, net);
        expect(plan.monitors.map((m) => m.spec.acceptedStatus)).toEqual([undefined, undefined]);
    });

    it("gives reasons in words for people, and rounds a time that is not whole", async () => {
        const p = page(1, "a", 1);
        const many = Array.from({ length: 101 }, (_, i) => site(i + 1));
        const plan = await readDb({
            monitor: [...many, site(200, { maxretries: 1, retry_interval: 30.5 })],
            status_page: [p.status_page],
            group: [p.group],
            monitor_group: many.map((m, i) => ({ ...p.monitor_group, id: i, monitor_id: m.id })),
        });
        expect(plan.monitors).toHaveLength(102);
        expect(left(plan)).toEqual(["page:A:one of its groups has more than 100 monitors"]);
        // One of them is refused. The window still has more than it was read for.
        const inGroup = many.map((m, i) => ({
            ...m,
            id: i + 2,
            parent: 1,
            ...(i ? {} : { url: "x" }),
        }));
        const large = await readDb({
            monitor: [{ id: 1, name: "All", type: "group", active: 1 }, ...inGroup],
            maintenance: [{ ...WINDOW, id: 1 }],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
        });
        expect(left(large)).toContain("window:Firewall change:it has more than 100 monitors");
        const monitors = inGroup.map((m) => ({ ...m, type: "ping", url: "a.example.com" }));
        const start = "2027-08-01T01:00:00Z";
        const end = "2027-08-01T03:00:00Z";
        const off = { name: "Off", active: false, start, end, monitors: monitors.map((m) => m.id) };
        const checked = await checkPlan(parseCheckmate({ monitors, maintenance: [off] }), net);
        expect(left(checked)).toEqual(["window:Off:it is switched off"]);
        const text = `endpoints: [{ name: a, url: "tcp://a.example.com:99999" }]`;
        const [reason] = left(await parseImport({ source: "gatus", text }, net));
        expect(reason).toBe("monitor:a:its port is not one that Wakebird can use");
    });
});

const kumaImports = (x: Awaited<ReturnType<typeof open>>, who: Account) => {
    const { preview, apply, run } = importsOf(x, who);
    const form = (tables: Record<string, Row[]>) => ({ source: "uptime-kuma", file: dbOf(tables) });
    return {
        preview: (tables: Record<string, Row[]>) => preview(form(tables)),
        run: (tables: Record<string, Row[]>) => run(form(tables)),
        apply,
    };
};

describeDatabase("a second import", () => {
    it("gives a window to the second monitor of one target only, so that it stays off the page of the first", async () => {
        const x = await open({ maxConnections: 1 });
        const ann = await x.signUp();
        const { run } = kumaImports(x, ann);
        const twins = [site(1), site(2, { url: "https://s1.example.com/" })];
        await run({ monitor: [site(1)] });
        const p = page(1, "a", 1);
        const { seen } = await run({
            monitor: twins,
            status_page: [p.status_page],
            group: [p.group],
            monitor_group: [p.monitor_group],
            maintenance: [{ ...WINDOW, id: 1 }],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 2 }],
        });
        expect(seen.skipped).toEqual([]);
        const second = (await x.rows(monitors)).find((m: any) => m.name === "Site 2");
        expect((await x.rows(maintenance))[0].monitorIds).toEqual([second.id]);
    });

    it("says before it runs what is there, what is new and what is made again, and publishes no window", async () => {
        const x = await open({ maxConnections: 1 });
        const ann = await x.signUp();
        const { run } = kumaImports(x, ann);
        const p = page(1, "a", 1);
        const push = { id: 5, name: "Job", type: "push", active: 1 };
        // Its channel cannot be imported. That is no news for a monitor that is kept.
        const phone = {
            notification: [{ id: 1, name: "Phone", config: '{"type":"signal"}' }],
            monitor_notification: [{ id: 1, monitor_id: 1, notification_id: 1 }],
        };
        const tables = {
            ...phone,
            monitor: [site(1), push],
            status_page: [p.status_page],
            group: [p.group],
            monitor_group: [p.monitor_group],
        };
        const first = await run(tables);
        expect(first.report.errors).toEqual([]);
        expect(first.seen.warnings.join()).not.toContain("already there");

        const { seen: preview, report } = await run({
            ...phone,
            monitor: [site(1), site(2), push],
            maintenance: [{ ...WINDOW, id: 1 }],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
        });
        expect(preview.warnings[0]).toBe(
            "1 of these monitors is already there and is kept. New: Site 2, Job. Push monitors, status pages and maintenance windows are always created again, so delete the copies you do not need.",
        );
        expect(first.seen.warnings.join()).toContain("alert nobody");
        expect(preview.warnings.join()).not.toContain("alert nobody");
        expect(preview.skipped.filter((s: any) => s.kind !== "channel")).toEqual([]);
        expect(preview.windows).toEqual([
            { title: "Firewall change", kind: "daily", showOnStatusPages: false },
        ]);
        expect(preview.warnings.join("\n")).toMatch(
            /come with Show on status pages off: .*: Firewall change/,
        );
        expect(report.created).toEqual({ monitors: 2, channels: 0, pages: 0, windows: 1 });
        expect(await x.rows(maintenance)).toMatchObject([
            { title: "Firewall change", showOnStatusPages: false },
        ]);
        expect(await x.rows(monitors)).toHaveLength(4);
        expect(await x.rows(statusPages)).toHaveLength(1);
    });

    const setUp = async () => {
        const x = await open({ maxConnections: 1 });
        const ann = await x.signUp();
        const { preview, apply } = kumaImports(x, ann);
        const add = (id: number, name: string) =>
            ann.call("/api/uptime/monitor", {
                name,
                type: "http",
                url: `https://s${id}.example.com/`,
            });
        const plan = (monitorId: string, title: string) =>
            ann.call("/api/uptime/maintenance", {
                title,
                kind: "daily",
                startTime: "02:00",
                durationMin: 60,
                timezone: "UTC",
                monitorIds: [monitorId],
            });
        return { x, ann, preview, apply, add, plan };
    };
    const threeLines = {
        monitor: [site(1), site(2), site(3)],
        status_page: [{ id: 1, slug: "a", title: "A" }],
        group: [{ id: 1, name: "Web", status_page_id: 1, weight: 1 }],
        monitor_group: [1, 2, 3].map((id) => ({ id, monitor_id: id, group_id: 1, weight: id })),
    };

    it("shows visitors no name and no window of a monitor that was there before", async () => {
        const { x, preview, apply, add, plan } = await setUp();
        await add(1, "PRIVATE customer");
        const second = await add(2, "Site 2");
        await plan(second.id, "PRIVATE repair");
        const seen = await preview(threeLines);
        expect(seen.skipped).toEqual([
            {
                kind: "line",
                name: "Site 1 (A)",
                reason: "visitors would see the name of another monitor, which is already there. Add it to the page yourself if they may",
            },
            {
                kind: "line",
                name: "Site 2 (A)",
                reason: "visitors would see maintenance of the monitor that is already there. Add it to the page yourself if they may",
            },
        ]);
        await apply(seen.token);
        const [made] = await x.rows(statusPages);
        const third = (await x.rows(monitors)).find((m: any) => m.name === "Site 3");
        expect(made.groups).toEqual([{ name: "Web", monitorIds: [third.id] }]);
    });

    it("checks again at the import what changed since the preview", async () => {
        const { x, ann, preview, apply, add } = await setUp();
        const seen = await preview({
            ...threeLines,
            maintenance: [{ ...WINDOW, id: 1 }],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
            maintenance_status_page: [{ id: 1, maintenance_id: 1, status_page_id: 1 }],
        });
        expect(seen.windows).toHaveLength(1);
        const first = await add(1, "Site 1");
        await ann.call("/api/uptime/status-page", {
            title: "Mine",
            slug: "mine",
            groups: [{ name: "All", monitorIds: [first.id] }],
        });
        const report = await apply(seen.token);
        expect(seen.windows[0].showOnStatusPages).toBe(true);
        expect(report.created.windows).toBe(1);
        expect(await x.rows(maintenance)).toMatchObject([{ showOnStatusPages: false }]);
    });

    it("links two monitors of one target each to its own, by name", async () => {
        const { x, preview, apply } = await setUp();
        const twins = [site(1), site(2, { url: "https://s1.example.com/" })];
        await apply((await preview({ monitor: twins })).token);
        const seen = await preview({ ...threeLines, monitor: twins });
        expect(seen.skipped).toEqual([]);
        await apply(seen.token);
        const ids = Object.fromEntries((await x.rows(monitors)).map((m: any) => [m.name, m.id]));
        const [made] = await x.rows(statusPages);
        expect(made.groups[0].monitorIds).toEqual([ids["Site 1"], ids["Site 2"]]);
    });

    it("does not take another page with the same address for the page of the file", async () => {
        const { ann, preview, add } = await setUp();
        const first = await add(1, "Site 1");
        await ann.call("/api/uptime/status-page", {
            title: "Another page",
            slug: "a",
            groups: [{ name: "All", monitorIds: [first.id] }],
        });
        const seen = await preview({
            ...threeLines,
            maintenance: [{ ...WINDOW, id: 1 }],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
            maintenance_status_page: [{ id: 1, maintenance_id: 1, status_page_id: 1 }],
        });
        expect(seen.windows).toMatchObject([{ showOnStatusPages: false }]);
        expect(seen.warnings.join()).not.toContain("will alert during this maintenance");
    });

    it("keeps a line of a monitor that is there and has a private window, and says when alerts will come", async () => {
        const { x, ann, preview, add } = await setUp();
        const first = await add(1, "Site 1");
        await ann.call("/api/uptime/maintenance", {
            title: "PRIVATE repair",
            kind: "manual",
            monitorIds: [first.id],
            showOnStatusPages: false,
        });
        const seen = await preview({
            ...threeLines,
            maintenance: [{ ...WINDOW, id: 1, strategy: "cron" }],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
        });
        expect(seen.skipped.map((s: any) => s.kind)).toEqual(["window"]);
        expect(seen.warnings).toContain(
            "Your monitors will alert during this maintenance. Add a window yourself, or pause the monitors for that time: Firewall change",
        );
        void x;
    });

    const shownPage = {
        ...threeLines,
        monitor: [site(1), site(2), { id: 3, name: "Job", type: "push", active: 1 }],
        maintenance: [{ ...WINDOW, id: 1 }],
        monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
        maintenance_status_page: [{ id: 1, maintenance_id: 1, status_page_id: 1 }],
    };

    it("keeps a window public when the earlier import had to give the page another address", async () => {
        const { x, ann, preview, apply } = await setUp();
        const bob = await x.signUp();
        await bob.call("/api/uptime/status-page", { title: "Bob", slug: "a", groups: [] });
        // The address "a" is taken, and so is the one that is made from the title.
        await apply((await preview(shownPage)).token);
        const mine = (await x.rows(statusPages)).filter((p: any) => p.orgId === ann.orgId);
        expect(mine).toHaveLength(1);
        expect(mine[0].slug).toMatch(/^a-[a-z0-9]{1,5}$/);
        expect((await preview(shownPage)).windows).toMatchObject([{ showOnStatusPages: true }]);

        // With another monitor on it, it can be a page that a person made.
        const other = await ann.call("/api/uptime/monitor", { name: "X", url: "https://x.co/" });
        const groups = [...mine[0].groups, { name: "More", monitorIds: [other.id] }];
        await ann.call(`/api/uptime/status-page/${mine[0].id}`, { data: { groups } }, "PATCH");
        expect((await preview(shownPage)).windows).toMatchObject([{ showOnStatusPages: false }]);
    });

    it("keeps the lines that visitors of the earlier page see already, unless it has a password", async () => {
        const { x, ann, preview, apply, plan } = await setUp();
        await apply((await preview(threeLines)).token);
        const [made] = await x.rows(monitors);
        await x.db.update(monitors).set({ name: "Renamed here" }).where(eq(monitors.id, made.id));
        await plan(made.id, "Repair that is public already");
        expect((await preview(threeLines)).skipped).toEqual([]);

        const [page] = await x.rows(statusPages);
        await ann.call("/api/uptime/set-page-password", { id: page.id, password: "secret-1" });
        expect((await preview(threeLines)).skipped).toMatchObject([{ kind: "line" }]);
    });
});
