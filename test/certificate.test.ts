import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, getCACertificates, setDefaultCACertificates, type Server } from "node:tls";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { examine, type Target } from "../src/check";
import { probeLayer } from "../src/probe";
import { PROTOCOL, type Job } from "../src/protocol";
import { checks, monitors } from "../src/schema";
import { targetOf } from "../src/worker";
import { describeDatabase } from "./db";
import { crudOf, expectStatus, fakeNet, open } from "./helpers";

const dir = mkdtempSync(join(tmpdir(), "wakebird-cert-"));
const at = (name: string) => join(dir, name);
const read = (name: string) => readFileSync(at(name), "utf8");
const openssl = (...args: string[]) => {
    const made = Bun.spawnSync(["openssl", ...args], { stderr: "pipe" });
    if (made.exitCode !== 0) throw new Error(made.stderr.toString());
};
const KEY = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
const DAY = 86_400_000;
const time = (days: number) =>
    new Date(Date.now() + days * DAY).toISOString().replace(/[-:T]|\.\d+/g, "");

/** `ca` signs with its own key. The dates are given to `openssl ca`, which every version takes. */
const sign = (name: string, issuer: string, extensions: string, from = -10, to = 100) => {
    openssl(
        "req",
        ...KEY,
        "-keyout",
        at(`${name}.key`),
        "-out",
        at(`${name}.csr`),
        "-subj",
        `/CN=${name}`,
    );
    writeFileSync(at(`${name}.index`), "");
    writeFileSync(
        at(`${name}.cnf`),
        [
            "[ca]\ndefault_ca=d",
            `[d]\ndatabase=${at(`${name}.index`)}\nnew_certs_dir=${dir}\nrand_serial=yes\ndefault_md=sha256\npolicy=p\nx509_extensions=x`,
            "[p]\ncommonName=supplied",
            `[x]\n${extensions}`,
        ].join("\n"),
    );
    openssl(
        "ca",
        "-batch",
        "-notext",
        "-config",
        at(`${name}.cnf`),
        "-cert",
        at(`${issuer}.pem`),
        "-keyfile",
        at(`${issuer}.key`),
        "-in",
        at(`${name}.csr`),
        "-out",
        at(`${name}.pem`),
        "-startdate",
        time(from),
        "-enddate",
        time(to),
    );
};
const names = (list: string) => `subjectAltName=${list}`;

const servers: Server[] = [];
/** Serves a certificate on 127.0.0.1, and says at which port. */
const serve = async (name: string, chain: string[] = [], host = "127.0.0.1") => {
    const server = createServer(
        {
            key: read(`${name}.key`),
            cert: [name, ...chain].map((n) => read(`${n}.pem`)).join(""),
        },
        (socket) => socket.on("error", () => {}),
    );
    servers.push(server);
    server.on("tlsClientError", () => {});
    await new Promise<void>((done) => server.listen(0, host, done));
    return (server.address() as AddressInfo).port;
};

const everyName = fakeNet({}, () => true);
const net = { ...everyName, resolve: async () => ["127.0.0.1"] };
const target = (url: string, settings: Partial<Target> = {}): Target => ({
    type: "cert",
    url,
    host: "",
    port: 0,
    timeoutMs: 20_000,
    acceptedStatus: "200-399",
    method: "GET",
    headers: [],
    body: "",
    ignoreTls: false,
    followRedirects: true,
    invert: false,
    maxResponseMs: 0,
    jsonPath: "",
    jsonOp: "==",
    jsonExpected: "",
    dnsType: "A",
    dnsServer: "",
    keyword: "",
    keywordMode: "include",
    certWarnDays: 14,
    intervalSec: 60,
    orgId: "",
    components: [],
    degradedIsDown: false,
    ...settings,
});
const check = (host: string, port: number, settings: Partial<Target> = {}) =>
    Effect.runPromise(
        examine(target(`https://${host}:${port}/`, settings)).pipe(Effect.provide(probeLayer(net))),
    );

const trusted = getCACertificates("default");
beforeAll(() => {
    for (const ca of ["ca", "unknown"])
        openssl(
            "req",
            "-x509",
            ...KEY,
            "-keyout",
            at(`${ca}.key`),
            "-out",
            at(`${ca}.pem`),
            "-subj",
            `/CN=${ca}`,
            "-days",
            "3650",
        );
    sign("middle", "ca", "basicConstraints=critical,CA:TRUE");
    sign(
        "good",
        "ca",
        names("DNS:site.test,DNS:*.wild.test,DNS:xn--bcher-kva.test,IP:127.0.0.1,IP:::1"),
    );
    sign("other", "ca", names("DNS:one.test,DNS:two.test,DNS:three.test,DNS:four.test"));
    sign("future", "ca", names("DNS:site.test"), 5, 100);
    sign("expired", "ca", names("DNS:site.test"), -100, -5);
    sign("ending", "ca", names("DNS:site.test"), -100, 5.5);
    sign("stranger", "unknown", names("DNS:site.test"));
    sign("127.0.0.1", "ca", "basicConstraints=CA:FALSE");
    sign("address-as-host", "ca", names("DNS:127.0.0.1"));
    sign("chained", "middle", names("DNS:site.test"));
    openssl(
        "req",
        "-x509",
        ...KEY,
        "-keyout",
        at("self.key"),
        "-out",
        at("self.pem"),
        "-subj",
        "/CN=site.test",
        "-addext",
        names("DNS:site.test"),
        "-days",
        "100",
    );
    setDefaultCACertificates([...trusted, read("ca.pem")]);
});
afterAll(() => {
    setDefaultCACertificates(trusted);
    for (const server of servers) server.close();
    rmSync(dir, { recursive: true, force: true });
});

describe("a certificate monitor", () => {
    it.each(["site.test", "SITE.test", "site.test.", "a.wild.test", "bücher.test", "127.0.0.1"])(
        "is up for %s, which the certificate names",
        async (host) => {
            const seen = await check(host, await serve("good"));
            expect(seen).toMatchObject({ ok: true, error: null, certNote: "" });
            expect(seen.certDaysLeft).toBeGreaterThan(90);
        },
    );

    const isIPv6Here = Object.values(networkInterfaces()).some((list) =>
        list?.some((a) => a.address === "::1"),
    );
    it.skipIf(!isIPv6Here)("is up for an IPv6 address that it names", async () => {
        const port = await serve("good", [], "::1");
        expect(await check("[::1]", port)).toMatchObject({ ok: true, certNote: "" });
    });

    it("is down for an address that it does not name", async () => {
        expect((await check("127.0.0.1", await serve("other"))).error).toContain(
            "not for 127.0.0.1",
        );
    });

    it("is down for an address that is only the common name", async () => {
        expect((await check("127.0.0.1", await serve("127.0.0.1"))).error).toBe(
            "certificate belongs to another host: it has 127.0.0.1 only as its common name, which does not count for an address",
        );
    });

    it("is down for an address that it has as a host name", async () => {
        expect((await check("127.0.0.1", await serve("address-as-host"))).error).toBe(
            "certificate belongs to another host: it has 127.0.0.1 only as a host name, which does not count for an address",
        );
    });

    it.each(["shop.test", "wild.test", "a.b.wild.test"])(
        "is down for %s, which it does not name",
        async (host) => {
            const seen = await check(host, await serve("good"));
            expect(seen.ok).toBe(false);
            expect(seen.error).toContain("certificate belongs to another host");
            expect(seen.error).toContain(`not for ${host}`);
        },
    );

    it("says whose certificate it is, without all of a long list", async () => {
        expect((await check("site.test", await serve("other"))).error).toBe(
            "certificate belongs to another host: it is for one.test, two.test and 2 more, not for site.test",
        );
    });

    it("is down before the first day, whatever it accepts", async () => {
        const port = await serve("future");
        for (const ignoreTls of [false, true])
            expect(await check("site.test", port, { ignoreTls })).toMatchObject({
                ok: false,
                error: expect.stringMatching(/^certificate is not valid yet: it starts on \d{4}-/),
            });
    });

    it("is down once expired, whatever it accepts", async () => {
        const port = await serve("expired");
        for (const ignoreTls of [false, true])
            expect(await check("site.test", port, { ignoreTls, certWarnDays: 0 })).toMatchObject({
                ok: false,
                error: "certificate has expired",
                certNote: "certificate has expired",
            });
    });

    it.each([
        ["self", /not trusted: it is self-signed$/],
        ["stranger", /not trusted: its issuer is not known here/],
        ["chained", /not trusted: its issuer is not known here, or the server does not send/],
    ])("is down when nobody trusts it: %s", async (name, error) => {
        const seen = await check("site.test", await serve(name));
        expect(seen).toMatchObject({ ok: false, error: expect.stringMatching(error) });
    });

    it("is up with the intermediate that the server sends", async () => {
        expect(await check("site.test", await serve("chained", ["middle"]))).toMatchObject({
            ok: true,
            certNote: "",
        });
    });

    it("that accepts any certificate is up, and says what is wrong with it", async () => {
        const accept = { ignoreTls: true };
        expect(await check("shop.test", await serve("self"), accept)).toMatchObject({
            ok: true,
            error: null,
            certNote:
                "certificate belongs to another host: it is for site.test, not for shop.test. It is not trusted: it is self-signed",
        });
        expect(await check("site.test", await serve("good"), accept)).toMatchObject({
            ok: true,
            certNote: "",
        });
        expect(await check("shop.test", await serve("ending"), accept)).toMatchObject({
            ok: false,
            error: "certificate expires in 5 days (warns under 14)",
        });
    });

    it("sends the name of the host, and none for an address", async () => {
        const asked: unknown[] = [];
        const port = await serve("good");
        const next = () =>
            new Promise<void>((done) =>
                servers.at(-1)!.once("secureConnection", (s) => {
                    asked.push((s as any).servername || null);
                    done();
                }),
            );
        await Promise.all([next(), check("site.test", port)]);
        await Promise.all([next(), check("127.0.0.1", port)]);
        expect(asked).toEqual(["site.test", null]);
    });
});

const NOTE = "certificate belongs to another host: it is for a.test, not for site.test";
const CERT = { type: "cert", url: "https://site.test/", retries: 0 };

describe("a location and a server of different versions", () => {
    const job = (ignoreTls: boolean, rest: Partial<Job> = {}): Job => {
        const {
            orgId: _org,
            components: _parts,
            degradedIsDown: _degraded,
            ...monitor
        } = target("https://x.test/", {
            ignoreTls,
        });
        return { lease: "", monitor, ...rest };
    };
    it("accepts any certificate for a server that does not know the setting", () => {
        expect(targetOf(job(false)).ignoreTls).toBe(true);
        expect(targetOf(job(false, { checksCertificates: true })).ignoreTls).toBe(false);
        expect(targetOf(job(true, { checksCertificates: true })).ignoreTls).toBe(true);
        const web = job(false);
        web.monitor.type = "http";
        expect(targetOf(web).ignoreTls).toBe(false);
    });
});

describeDatabase("certificate monitors in the app", () => {
    const view = async (a: any) => (await a.call("/api/uptime/overview")).monitors[0];
    const setUp = async () => {
        const x = await open();
        const a = await x.signUp();
        return { x, a };
    };

    it("checks the host and the issuer of a new one, unless it is told not to", async () => {
        const { x, a } = await setUp();
        x.world.certNote = NOTE;
        const m = await x.addMonitor(a, CERT);
        await x.checkDue();
        expect(await view(a)).toMatchObject({
            state: "down",
            ignoreTls: false,
            last: { error: NOTE, certNote: NOTE },
        });
        await crudOf(a, "monitor").update(m.id, { ignoreTls: true });
        await a.call("/api/uptime/check", { id: m.id });
        expect(await view(a)).toMatchObject({
            state: "up",
            last: { error: null, certNote: NOTE },
        });
    });

    it("keeps the ones from before the update up, and only those", async () => {
        const { x, a } = await setUp();
        const drizzle = join(import.meta.dir, "../drizzle");
        const folder = readdirSync(drizzle).find((name) => name.endsWith("_certificate_note"))!;
        const [update] = readFileSync(join(drizzle, folder, "migration.sql"), "utf8").split(
            "--> statement-breakpoint",
        );
        const cert = await x.addMonitor(a, CERT);
        const web = await x.addMonitor(a);
        await x.db.execute(update!);
        const ignores = async (id: string) =>
            (await x.db.select().from(monitors).where(eq(monitors.id, id)))[0]!.ignoreTls;
        expect([await ignores(cert.id), await ignores(web.id)]).toEqual([true, false]);
        x.world.certNote = NOTE;
        await a.call("/api/uptime/check", { id: cert.id });
        expect((await view(a)).last).toMatchObject({ ok: true, certNote: NOTE });
    });

    it("does not claim what a location of 0.2.3 did not check", async () => {
        const { x, a } = await setUp();
        const sync = async (token: string, results: unknown[] = []) => {
            const response = await x.send(
                "/api/worker/sync",
                "POST",
                { protocol: PROTOCOL, slots: 64, results },
                { authorization: `Bearer ${token}` },
            );
            await expectStatus(response, 200);
            return ((await response.json()) as { jobs: Job[] }).jobs;
        };
        const add = (name: string) =>
            a.call<{ id: string; token: string }>("/api/uptime/add-location", { name });
        const [old, now] = [await add("Oldtown"), await add("Newtown")];
        for (const l of [old, now]) await sync(l.token);
        const m = await x.addMonitor(a, { ...CERT, locationIds: [old.id, now.id] });
        const seen = { ok: true, status: null, latencyMs: 5, certDaysLeft: 90, error: null };
        const round = async (note: string | null) => {
            await x.db.update(monitors).set({ lastCheckedAt: null }).where(eq(monitors.id, m.id));
            await x.checkDue();
            for (const l of [old, now])
                for (const { lease, checksCertificates } of await sync(l.token)) {
                    expect(checksCertificates).toBe(true);
                    const known = l === old || note === null ? {} : { certNote: note };
                    await sync(l.token, [{ lease, ...seen, timing: null, ...known }]);
                }
            return (await view(a)).last;
        };
        expect(await round(null)).toMatchObject({ ok: true, certNote: null });
        expect(await round("")).toMatchObject({
            ok: true,
            certNote: "Oldtown: only its end date was checked, by an older version of Wakebird",
        });
        expect((await x.rows(checks)).length).toBe(2);
    });
});
