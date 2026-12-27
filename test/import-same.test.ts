import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { parseGatusConfig } from "../src/import-gatus";
import { maintenance, monitors, statusPages } from "../src/schema";
import { matchMonitors } from "../src/same-monitor";
import { describeDatabase } from "./db";
import { dbOf, open } from "./helpers";

type Row = Record<string, unknown>;
type File = { source: string; text?: string; bytes?: Uint8Array };

const HOST = "example.com";
const PAGE = "https://example.com/";
const yaml = (endpoints: Row[], more: Row = {}) => ({
    source: "gatus",
    text: JSON.stringify({ endpoints, ...more }),
});
const kuma = (monitor: Row[], more: Record<string, Row[]> = {}) => ({
    source: "uptime-kuma",
    bytes: dbOf({ monitor: monitor.map((m) => ({ active: 1, ...m })), ...more }),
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

const setUp = async () => {
    const x = await open({ maxConnections: 1 });
    const ann = await x.signUp();
    const preview = async (file: File) => {
        const form = new FormData();
        form.append("source", file.source);
        if (file.text !== undefined) form.append("text", file.text);
        if (file.bytes) form.append("file", new File([file.bytes as BlobPart], "kuma.db"));
        const response = await x.app.handle(
            new Request("http://localhost/api/uptime/import-preview", {
                method: "POST",
                headers: { cookie: ann.cookie, origin: "http://localhost:5179" },
                body: form,
            }),
        );
        return (await response.json()) as any;
    };
    const run = async (file: File) => {
        const seen = await preview(file);
        const report = await ann.call("/api/uptime/import-apply", { token: seen.token });
        expect(report.errors).toEqual([]);
        return { seen, report, said: seen.warnings.join("\n") as string };
    };
    const rows = async (): Promise<any[]> => x.rows(monitors);
    const names = async () => (await rows()).map((m) => m.name).sort();
    const edit = async (name: string, data: Row) =>
        x.db.update(monitors).set(data).where(eq(monitors.name, name));
    return { x, ann, run, rows, names, edit };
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
        ["its name and its keyword", { name: "Mine", keyword: "bye" }, "Word (Mine: keyword)"],
        [
            "its codes and its headers",
            { acceptedStatus: "200", headers: [{ name: "a", value: "SECRET" }] },
            "Word (headers, accepted status codes)",
        ],
        ["its path", { url: "https://example.com/health" }, "Word (address)"],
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

    it("does not show visitors a monitor of the same name that has another address", async () => {
        const { run, x } = await setUp();
        await run(kuma([page(1, "API", { url: "https://example.com/internal" })]));
        const { report } = await run(
            kuma([page(1, "API")], {
                status_page: [{ id: 1, slug: "a", title: "Public" }],
                group: [{ id: 1, name: "Web", status_page_id: 1, weight: 1 }],
                monitor_group: [{ id: 1, monitor_id: 1, group_id: 1, weight: 1 }],
            }),
        );
        expect(report.skipped).toContainEqual({
            kind: "line",
            name: "API (Public)",
            reason: "visitors would see the monitor that is already there, and it has another address",
        });
        expect(await x.rows(statusPages)).toEqual([]);
    });

    it("does not hold back the alerts of a monitor with another address", async () => {
        const { run, x, rows } = await setUp();
        const window = { ...WINDOW, active: 1, strategy: "recurring-interval", interval_day: 1 };
        await run(kuma([page(1, "API", { url: "https://example.com/internal" })]));
        const { report, said } = await run(
            kuma([page(1, "API"), page(2, "New", { url: "https://new.example.com/" })], {
                maintenance: [
                    { ...window, id: 1, title: "Both" },
                    { ...window, id: 2, title: "Alone" },
                    { ...window, id: 3, title: "Off", active: 0 },
                    {
                        ...window,
                        id: 4,
                        title: "Over",
                        strategy: "single",
                        start_date: "2020-01-01 10:00:00",
                        end_date: "2020-01-01 12:00:00",
                    },
                ],
                monitor_maintenance: [
                    { id: 1, maintenance_id: 1, monitor_id: 1 },
                    { id: 2, maintenance_id: 1, monitor_id: 2 },
                    { id: 3, maintenance_id: 2, monitor_id: 1 },
                    { id: 4, maintenance_id: 3, monitor_id: 1 },
                    { id: 5, maintenance_id: 4, monitor_id: 1 },
                ],
            }),
        );
        const fresh = (await rows()).find((m) => m.name === "New");
        expect(await x.rows(maintenance)).toMatchObject([
            { title: "Both", monitorIds: [fresh.id] },
        ]);
        expect(said).toContain("not added to their maintenance window: API (Both), API (Alone)");
        expect(said).toMatch(/pause the monitors for that time: Alone$/m);
        expect(report.skipped).toContainEqual({
            kind: "window",
            name: "Alone",
            reason: "its monitors are already there with another address",
        });
    });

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
        expect(read(insecure).warnings.join("\n")).toMatch(/has expired, .*: a$/m);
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
        expect(new Set([...same.values()].map((s) => s.row.id)).size).toBe(5000);
        expect(similar.size).toBe(0);
    });
});
