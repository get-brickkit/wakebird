import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { parseImport } from "../src/import";
import { parseGatusConfig } from "../src/import-gatus";
import { jsonQueryError } from "../src/logic";
import { maintenance, monitors, statusPages } from "../src/schema";
import { matchMonitors } from "../src/same-monitor";
import { describeDatabase } from "./db";
import { dbOf, fakeNet, importsOf, open, type ImportForm, unhurried } from "./helpers";

type Row = Record<string, unknown>;
type File = ImportForm;

const HOST = "example.com";
const PAGE = "https://example.com/";
const yaml = (endpoints: Row[], more: Row = {}) => ({
    source: "gatus",
    text: JSON.stringify({ endpoints, ...more }),
});
const kuma = (monitor: Row[], more: Record<string, Row[]> = {}) => ({
    source: "uptime-kuma",
    file: dbOf({ monitor: monitor.map((m) => ({ active: 1, ...m })), ...more }),
});
const dns = (id: number, name: string, type: string): Row => ({
    id,
    name,
    type: "dns",
    hostname: HOST,
    dns_resolve_type: type,
    dns_resolve_server: "1.1.1.1",
});
const page = (id: number, name: string, more: Row = {}): Row => ({
    id,
    name,
    type: "http",
    url: PAGE,
    ...more,
});
const keyword = (id: number, name: string, word: string) =>
    page(id, name, { type: "keyword", keyword: word });

/** The same five monitors for each tool: A and MX of one host, and three checks of one page. All are in one window. */
const NAMES = ["A", "Again", "MX", "Plain", "Word"];
const WINDOW = { title: "Repair", start_time: "02:00", end_time: "03:00", timezone: "UTC" };
const FIVE: Record<string, () => File> = {
    "Uptime Kuma database": () =>
        kuma(
            [
                dns(1, "A", "A"),
                dns(2, "MX", "MX"),
                page(3, "Plain"),
                keyword(4, "Word", "hello"),
                page(5, "Again"),
            ],
            {
                maintenance: [
                    {
                        ...WINDOW,
                        id: 1,
                        active: 1,
                        strategy: "recurring-interval",
                        interval_day: 1,
                    },
                ],
                monitor_maintenance: [1, 2, 3, 4, 5].map((id) => ({
                    id,
                    maintenance_id: 1,
                    monitor_id: id,
                })),
            },
        ),
    "Uptime Kuma backup": () => ({
        source: "uptime-kuma",
        text: JSON.stringify({
            monitorList: [
                { id: 1, name: "A", type: "dns", hostname: HOST, dns_resolve_type: "A" },
                { id: 2, name: "MX", type: "dns", hostname: HOST, dns_resolve_type: "MX" },
                { id: 3, name: "Plain", type: "http", url: PAGE },
                { id: 4, name: "Word", type: "keyword", keyword: "hello", url: PAGE },
                { id: 5, name: "Again", type: "http", url: PAGE },
            ],
        }),
    }),
    Gatus: () => {
        const record = (type: string) => ({
            name: type,
            url: "1.1.1.1",
            dns: { "query-name": HOST, "query-type": type },
        });
        return yaml(
            [
                record("A"),
                record("MX"),
                { name: "Plain", url: PAGE },
                { name: "Word", url: PAGE, conditions: ["[BODY] == pat(*hello*)"] },
                { name: "Again", url: PAGE },
            ],
            { maintenance: { start: "02:00", duration: "1h" } },
        );
    },
    Checkmate: () => ({
        source: "checkmate",
        text: JSON.stringify([
            { id: "1", name: "A", type: "dns", url: HOST, dnsRecordType: "A" },
            { id: "2", name: "MX", type: "dns", url: HOST, dnsRecordType: "MX" },
            { id: "3", name: "Plain", type: "http", url: PAGE },
            {
                id: "4",
                name: "Word",
                type: "http",
                url: PAGE,
                useAdvancedMatching: true,
                matchMethod: "include",
                expectedValue: "hello",
            },
            { id: "5", name: "Again", type: "http", url: PAGE },
        ]),
    }),
};

/** Three monitors with the names that every team uses, in the group of one team. */
const TEAMS: Record<string, (group: string, port: number) => File> = {
    "Uptime Kuma database": (group, port) => kuma(kumaTeam(group, port)),
    "Uptime Kuma backup": (group, port) => ({
        source: "uptime-kuma",
        text: JSON.stringify({ monitorList: kumaTeam(group, port) }),
    }),
    Gatus: (group, port) =>
        yaml([
            { name: "health", group, url: `${PAGE}${group}/health` },
            { name: "ready", group, url: `${PAGE}${group}/ready` },
            { name: "db", group, url: `tcp://${HOST}:${port}` },
        ]),
    Checkmate: (group, port) => ({
        source: "checkmate",
        text: JSON.stringify([
            { id: "1", name: "health", group, type: "http", url: `${PAGE}${group}/health` },
            { id: "2", name: "ready", group, type: "http", url: `${PAGE}${group}/ready` },
            { id: "3", name: "db", group, type: "port", url: HOST, port },
        ]),
    }),
};
const kumaTeam = (group: string, port: number): Row[] => [
    { id: 1, name: group, type: "group", active: 1 },
    page(2, "health", { url: `${PAGE}${group}/health`, parent: 1 }),
    page(3, "ready", { url: `${PAGE}${group}/ready`, parent: 1 }),
    { id: 4, name: "db", type: "port", hostname: HOST, port, parent: 1 },
];

const setUp = async () => {
    const x = await open({ maxConnections: 1 });
    const ann = await x.signUp();
    const run = async (file: File) => {
        const { seen, report } = await importsOf(x, ann).run(file);
        expect(report.errors).toEqual([]);
        return { seen, report, said: seen.warnings.join("\n") as string };
    };
    const rows = async (): Promise<any[]> => x.rows(monitors);
    const names = async () => (await rows()).map((m) => m.name).sort();
    const edit = async (name: string, data: Row) =>
        x.db.update(monitors).set(data).where(eq(monitors.name, name));
    return { x, run, rows, names, edit };
};
const NEW = "New, though a monitor that is already there looks like it";
const KEPT = "Already there with other settings";

describeDatabase("a second import", () => {
    for (const [tool, file] of Object.entries(FIVE)) {
        it(`${tool}: creates nothing new, and links a window to each of its own monitors`, async () => {
            const { x, run, rows, names } = await setUp();
            const first = await run(file());
            expect(first.report.created.monitors).toBe(5);
            const { report, said } = await run(file());
            expect(report.created.monitors).toBe(0);
            expect(await names()).toEqual(NAMES);
            expect(said).not.toContain(KEPT);
            expect(said).not.toContain(NEW);
            const all = (await rows()).map((m) => m.id).sort();
            for (const w of await x.rows(maintenance))
                expect([...w.monitorIds].sort()).toEqual(all);
        });
    }

    it("creates the MX record and the keyword check that an earlier file did not have", async () => {
        const { run, names, rows } = await setUp();
        await run(kuma([dns(1, "A", "A"), page(3, "Plain")]));
        const { report, said } = await run(
            kuma([dns(1, "A", "A"), dns(2, "MX", "MX"), page(3, "Plain"), keyword(4, "Word", "x")]),
        );
        expect(report.created.monitors).toBe(2);
        expect(said).toContain(
            "2 of these monitors are already there and are kept. New: MX, Word.",
        );
        expect(await names()).toEqual(["A", "MX", "Plain", "Word"]);
        expect((await rows()).find((m) => m.name === "MX").dnsType).toBe("MX");
    });

    it("creates them too when the file has only those, and names the one that looks like it", async () => {
        const { run, names } = await setUp();
        await run(kuma([dns(1, "A", "A"), page(3, "Plain")]));
        const { said } = await run(kuma([dns(2, "MX", "MX"), keyword(4, "Word", "x")]));
        expect(await names()).toEqual(["A", "MX", "Plain", "Word"]);
        expect(said).toMatch(new RegExp(`${NEW}.*: MX \\(like A\\), Word \\(like Plain\\)`));
    });

    it("creates the second of two equal checks that an old import had taken for one", async () => {
        const { x, run, rows } = await setUp();
        await run(kuma([page(1, "One")]));
        const link = [1, 2].map((id) => ({ id, maintenance_id: 1, monitor_id: id }));
        await run(
            kuma([page(1, "One"), page(2, "Two")], {
                maintenance: [
                    {
                        ...WINDOW,
                        id: 1,
                        active: 1,
                        strategy: "recurring-interval",
                        interval_day: 1,
                    },
                ],
                monitor_maintenance: link,
            }),
        );
        const ids = (await rows()).map((m) => m.id).sort();
        expect(ids).toHaveLength(2);
        const [made] = await x.rows(maintenance);
        expect([...made.monitorIds].sort()).toEqual(ids);
    });

    const edits: [string, Row, string | null][] = [
        ["its name", { name: "Mine" }, null],
        ["its interval and its channels", { intervalSec: 300, retries: 7, channelIds: [] }, null],
        ["its keyword", { keyword: "bye" }, "Word (keyword)"],
        ["its keyword away", { keyword: "" }, "Word (keyword)"],
        [
            "its codes and its headers",
            { acceptedStatus: "200", headers: [{ name: "a", value: "SECRET" }] },
            "Word (headers, accepted status codes)",
        ],
        [
            "how its name and its address are written",
            { name: " word ", url: "HTTPS://Example.com:443" },
            null,
        ],
    ];
    for (const [what, data, named] of edits)
        it(`creates nothing new after a person changed ${what}`, async () => {
            const { run, rows, edit } = await setUp();
            const file = () => kuma([page(3, "Plain"), keyword(4, "Word", "hello")]);
            await run(file());
            await edit("Word", data);
            const before = await rows();
            const { report, said, seen } = await run(file());
            expect(report.created.monitors).toBe(0);
            expect(await rows()).toEqual(before);
            if (named === null) expect(said).not.toContain(KEPT);
            else {
                expect(said).toContain(KEPT);
                expect(said).toContain(`: ${named}`);
                expect(report.warnings).toEqual(seen.warnings);
                expect(JSON.stringify(report)).not.toContain("SECRET");
            }
        });

    const moves: [string, Row, string][] = [
        ["its path", { url: "https://example.com/health" }, "Word (like Word)"],
        ["its scheme", { url: "http://example.com/" }, "Word (like Word)"],
        [
            "its name in capitals and its path",
            { name: "WORD", url: "https://example.com/a" },
            "Word (like WORD)",
        ],
        ["its name and its keyword", { name: "Mine", keyword: "bye" }, "Word (like Mine)"],
        ["its method", { method: "HEAD" }, "Word (like Word)"],
        ["its request body", { body: "{}" }, "Word (like Word)"],
    ];
    for (const [what, data, named] of moves)
        it(`creates one copy, by name and only once, after a person changed ${what}`, async () => {
            const { run, rows, edit } = await setUp();
            // Nothing else of the file is there, so nothing else can lead to the warning.
            const file = () => kuma([keyword(4, "Word", "hello")]);
            await run(file());
            await edit("Word", data);
            const [mine] = await rows();
            const second = await run(file());
            expect(second.report.created.monitors).toBe(1);
            expect(second.said).toContain("None of these monitors is already there");
            expect(second.said).toMatch(
                new RegExp(`${NEW}.*: ${named.replace(/[()]/g, "\\$&")}$`, "m"),
            );
            expect(await rows()).toContainEqual(mine);
            const third = await run(file());
            expect(third.report.created.monitors).toBe(0);
            expect(third.said).not.toContain(NEW);
            expect(await rows()).toHaveLength(2);
        });

    it("keeps another path apart: a slash at its end, and capitals", async () => {
        const { run, rows } = await setUp();
        const paths = ["a", "a/", "A"];
        for (const path of paths) {
            const url = `https://example.com/${path}`;
            const { report } = await run(kuma([page(1, "Page", { url })]));
            expect(report.created.monitors).toBe(1);
        }
        expect(await rows()).toHaveLength(paths.length);
    });

    it("creates an MX record with the name of the A record that is there", async () => {
        const { run, rows } = await setUp();
        await run(kuma([dns(1, "example.com", "A")]));
        const { said } = await run(kuma([dns(1, "example.com", "MX")]));
        expect((await rows()).map((m) => m.dnsType).sort()).toEqual(["A", "MX"]);
        expect(said).toContain(": example.com (like example.com)");
    });

    it("puts a window and a page of the file on the copy, and not on the monitor with another address", async () => {
        const { run, x, rows } = await setUp();
        const internal = "https://example.com/internal";
        await run(kuma([page(1, "API", { url: internal })]));
        await run(
            kuma([page(1, "API")], {
                maintenance: [
                    {
                        ...WINDOW,
                        id: 1,
                        active: 1,
                        strategy: "recurring-interval",
                        interval_day: 1,
                    },
                ],
                monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
                maintenance_status_page: [{ id: 1, maintenance_id: 1, status_page_id: 1 }],
                status_page: [{ id: 1, slug: "a", title: "Public" }],
                group: [{ id: 1, name: "Web", status_page_id: 1, weight: 1 }],
                monitor_group: [{ id: 1, monitor_id: 1, group_id: 1, weight: 1 }],
            }),
        );
        const copy = (await rows()).find((m) => m.url !== internal);
        expect(await x.rows(maintenance)).toMatchObject([{ monitorIds: [copy.id] }]);
        expect(await x.rows(statusPages)).toMatchObject([{ groups: [{ monitorIds: [copy.id] }] }]);
    });

    it("names the window that it puts on a monitor with another keyword", async () => {
        for (const [tool, file] of Object.entries(FIVE)) {
            const { run, edit, x } = await setUp();
            await run(file());
            await edit("Word", { keyword: "bye" });
            const { said } = await run(file());
            const title = (await x.rows(maintenance))[0]?.title;
            expect(title === undefined).toBe(/backup|Checkmate/.test(tool));
            expect(said).toContain(`: Word (keyword${title ? `; maintenance: ${title}` : ""})`);
            expect(said.includes("holds back its alerts while it runs")).toBe(title !== undefined);
        }
    });

    for (const [tool, file] of Object.entries(TEAMS)) {
        it(`${tool}: creates the monitors of another group with the same names, and names both with their group`, async () => {
            const { run, rows } = await setUp();
            await run(file("orders", 5432));
            const { report, said, seen } = await run(file("payments", 5433));
            expect(report.created.monitors).toBe(3);
            expect(said).toContain("None of these monitors is already there");
            expect(said).toContain("New: payments/health, payments/ready, payments/db.");
            expect(said).toContain(
                ": payments/health (like orders/health), payments/ready (like orders/ready), payments/db (like orders/db)",
            );
            expect(report.warnings).toEqual(seen.warnings);
            expect(await rows()).toHaveLength(6);
            const again = await run(file("payments", 5433));
            expect(again.report.created.monitors).toBe(0);
            expect(again.said).toContain("3 of these monitors are already there and are kept.");
            expect(again.said).not.toContain(NEW);
            expect(again.report.skipped.map((s: any) => s.name)).toContain("payments/health");
        });

        it(`${tool}: keeps monitors whose name and address are only written in another way`, async () => {
            const { run, rows, edit } = await setUp();
            await run(file("orders", 5432));
            await edit("health", { name: "Health ", url: "https://EXAMPLE.com:443/orders/health" });
            await edit("db", { host: "Example.COM" });
            const { report } = await run(file("orders", 5432));
            expect(report.created.monitors).toBe(0);
            expect(await rows()).toHaveLength(3);
        });
    }

    it("creates nothing new over what 0.2.3 made of a Gatus file, and says what is not as in the file", async () => {
        const { run, rows, edit } = await setUp();
        const file = yaml([{ name: "Certificate", url: "tls://example.com:443" }]);
        await run(file);
        expect((await rows())[0].certWarnDays).toBe(0);
        await edit("Certificate", { certWarnDays: 14 });
        const { report, said } = await run(file);
        expect(report.created.monitors).toBe(0);
        expect(said).toContain(": Certificate (days before the certificate expires)");
    });

    it("creates no copy of a certificate monitor that the update made accept any certificate", async () => {
        const { run, rows, edit } = await setUp();
        const file = yaml([
            { name: "Strict", url: "tls://example.com:443" },
            { name: "Loose", url: "tls://example.com:443", client: { insecure: true } },
            {
                name: "Web",
                url: "https://example.org",
                conditions: ["[CERTIFICATE_EXPIRATION] > 240h"],
            },
        ]);
        await run(file);
        const accepts = async () =>
            Object.fromEntries((await rows()).map((m: any) => [m.name, m.ignoreTls]));
        expect(await accepts()).toEqual({
            Strict: false,
            Loose: true,
            Web: false,
            "Web certificate": false,
        });
        await edit("Strict", { ignoreTls: true, name: "Renamed" });
        await edit("Web certificate", { ignoreTls: true });
        const { report, said } = await run(file);
        expect(report.created.monitors).toBe(0);
        expect(await rows()).toHaveLength(4);
        expect(said).toContain("Web certificate (accepting any certificate)");
    });
});

describe("Gatus: what was said wrong without a word", () => {
    const read = (endpoint: Row) => parseGatusConfig(yaml([endpoint]).text);
    const EXACT = /only looks for the value.*: a$/m;
    const record = (condition: string) =>
        read({
            name: "a",
            url: "1.1.1.1",
            dns: { "query-name": HOST, "query-type": "A" },
            conditions: [condition],
        }).warnings.join("\n");

    it("says that an exact DNS value is only looked for", () => {
        expect(record("[BODY] == 1.1.1.1")).toMatch(EXACT);
        expect(record("[BODY] == pat(*1.1.1.1*)")).not.toMatch(EXACT);
    });

    it("keeps the stricter of two limits, in any order", () => {
        const spec = (conditions: string[]) =>
            read({ name: "a", url: "https://example.com", conditions }).monitors.map((m) => [
                m.spec.maxResponseMs,
                m.spec.certWarnDays,
            ]);
        const limits = ["[RESPONSE_TIME] < 100", "[RESPONSE_TIME] < 900"];
        expect(spec(limits)).toEqual([[100, undefined]]);
        expect(spec(limits.toReversed())).toEqual([[100, undefined]]);
        const days = ["[CERTIFICATE_EXPIRATION] > 240h", "[CERTIFICATE_EXPIRATION] > 48h"];
        expect(spec(days)[1]).toEqual([undefined, 10]);
        expect(spec(days.toReversed())[1]).toEqual([undefined, 10]);
    });

    it("names a placeholder in the name of a DNS query", () => {
        const dnsOf = { "query-name": "${HOST}", "query-type": "A" };
        expect(read({ name: "a", url: "1.1.1.1", dns: dnsOf }).warnings.join("\n")).toMatch(
            /placeholder, which Gatus filled.*: a$/m,
        );
    });

    it("takes a * in any() for the character that it is", async () => {
        const text = yaml([{ name: "a", url: PAGE, conditions: ["[BODY].x == any(*, 2*)"] }]).text;
        const plan = await parseImport(
            { source: "gatus", text },
            fakeNet({}, () => true),
        );
        expect(plan.skipped).toEqual([]);
        const { jsonOp, jsonExpected } = plan.monitors[0]!.spec;
        const fits = async (x: string) =>
            !(await unhurried(
                () => jsonQueryError(JSON.stringify({ x }), "x", jsonOp!, jsonExpected!),
                (error) => error?.includes("was stopped") ?? false,
            ));
        expect([await fits("*"), await fits("2*"), await fits("22")]).toEqual([true, true, false]);
    });

    it("lets a certificate run to its last day when no condition is on it", () => {
        const days = (conditions?: string[]) =>
            read({ name: "a", url: "tls://example.com:443", conditions }).monitors[0]!.spec
                .certWarnDays;
        expect(days()).toBe(0);
        expect(days(["[CONNECTED] == true"])).toBe(0);
        expect(days(["[CERTIFICATE_EXPIRATION] > 0s"])).toBe(0);
        expect(days(["[CERTIFICATE_EXPIRATION] > 240h"])).toBe(10);
        // It cannot be read, and is named as dropped. The usual 14 days stay.
        expect(days(["48h < [CERTIFICATE_EXPIRATION]"])).toBeUndefined();
    });

    it("says so when Gatus accepted any certificate", () => {
        const insecure = { name: "a", url: "tls://example.com:443", client: { insecure: true } };
        expect(read(insecure).warnings.join("\n")).toMatch(/has expired or .*: a$/m);
        // The certificate monitor that comes with an https endpoint is no different.
        const page = { ...insecure, url: "https://example.com" };
        const conditions = ["[CERTIFICATE_EXPIRATION] > 240h"];
        expect(read({ ...page, conditions }).warnings.join("\n")).toMatch(/has expired or .*: a$/m);
        expect(read(page).warnings.join("\n")).not.toContain("has expired or");
    });
});

describe("matchMonitors", () => {
    it("is quick with thousands of monitors of one address", () => {
        const wanted = Array.from({ length: 5000 }, (_, i) => ({
            ref: String(i),
            fields: { name: `n${i}`, type: "http", url: PAGE, keyword: `k${i}` },
        }));
        const rows = wanted.map(({ ref, fields }) => ({
            ...fields,
            id: ref,
            name: `row ${ref}`,
            keyword: `other ${ref}`,
        }));
        const { same, similar } = matchMonitors(rows as any, wanted);
        expect(same.size).toBe(0);
        expect(similar.size).toBe(5000);
        const names = wanted.map((w) => ({ ...w, fields: { ...w.fields, keyword: "k" } }));
        const again = matchMonitors(wanted.map((w) => ({ ...w.fields, id: w.ref })) as any, names);
        expect(new Set([...again.same.values()].map((s) => s.row.id)).size).toBe(5000);
    });
});
