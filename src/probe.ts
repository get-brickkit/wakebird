import { Resolver } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity, connect as tlsConnect, type PeerCertificate } from "node:tls";
import { Context, Data, Effect, Layer } from "effect";
import type { Timing } from "../web/shared/timing";
import { createPageReader, type Look, type LookOptions } from "./status-page";
import { DAY_MS, errorMessage, shorten, storable } from "./logic";
import {
    connectTo,
    firstAddress,
    guardedRequest,
    openSocket,
    requestOver,
    TargetRefused,
    type Net,
} from "./ssrf";

export class ProbeFailed extends Data.TaggedError("ProbeFailed")<{
    readonly reason: string;
}> {
    override get message() {
        return this.reason;
    }
}

export interface HttpTarget {
    url: string;
    timeoutMs: number;
    wantBody: boolean;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    ignoreTls?: boolean;
    followRedirects?: boolean;
}
export interface PingTarget {
    host: string;
    timeoutMs: number;
}
export interface DnsTarget {
    host: string;
    type: string;
    server: string;
    timeoutMs: number;
}
export interface WebSocketTarget {
    url: string;
    timeoutMs: number;
    ignoreTls?: boolean;
}
export interface HostTarget {
    host: string;
    port: number;
    timeoutMs: number;
}
export interface HttpObservation {
    status: number;
    body: string;
    latencyMs: number;
    timing?: Timing | null;
}
export interface TcpObservation {
    latencyMs: number;
}
export interface DnsObservation {
    records: string[];
    latencyMs: number;
}
export interface CertObservation {
    daysLeft: number;
    /** When it becomes valid, if it is not yet. */
    startsAt: number | null;
    /** What is wrong with it beside its own dates, or empty. */
    note: string;
    latencyMs: number;
}

export class Probe extends Context.Service<
    Probe,
    {
        readonly http: (target: HttpTarget) => Effect.Effect<HttpObservation, ProbeFailed>;
        readonly tcp: (target: HostTarget) => Effect.Effect<TcpObservation, ProbeFailed>;
        readonly cert: (target: HostTarget) => Effect.Effect<CertObservation, ProbeFailed>;
        readonly ping: (target: PingTarget) => Effect.Effect<TcpObservation, ProbeFailed>;
        readonly dns: (target: DnsTarget) => Effect.Effect<DnsObservation, ProbeFailed>;
        readonly websocket: (target: WebSocketTarget) => Effect.Effect<TcpObservation, ProbeFailed>;
        /** Never fails: a page that gives no answer is something to tell apart from a service that is down. */
        readonly statusPage: (target: LookOptions) => Effect.Effect<Look>;
    }
>()("Probe") {}

const attempt = <A>(timeoutMs: number, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
        try: run,
        catch: (cause) => new ProbeFailed({ reason: errorMessage(cause) }),
    }).pipe(
        Effect.timeout(timeoutMs),
        Effect.catchTag("TimeoutError", () =>
            Effect.fail(new ProbeFailed({ reason: `timed out after ${timeoutMs / 1000}s` })),
        ),
    );

const KNOWN_NAMES = 2;

/** The names of a certificate come from the server, so they are kept short. */
const hostProblem = (host: string, certificate: PeerCertificate): string | null => {
    if (!checkServerIdentity(host, certificate)) return null;
    const names = certificate.subjectaltname
        ? certificate.subjectaltname
              .split(", ")
              .map((name) => name.replace(/^(DNS|IP Address):/, ""))
        : [certificate.subject?.CN ?? []].flat();
    const more = names.length - KNOWN_NAMES;
    const known = names.slice(0, KNOWN_NAMES).map((name) => shorten(name, 40));
    const whose =
        names.length === 0
            ? "it names no host"
            : names.includes(host)
              ? `it has ${shorten(host, 60)} only as ${certificate.subjectaltname ? "a host name" : "its common name"}, which does not count for an address`
              : `it is for ${known.join(", ")}${more > 0 ? ` and ${more} more` : ""}, not for ${shorten(host, 60)}`;
    return `belongs to another host: ${whose}`;
};

const UNKNOWN_ISSUER =
    "its issuer is not known here, or the server does not send the intermediate certificate";
const UNTRUSTED: Record<string, string> = {
    DEPTH_ZERO_SELF_SIGNED_CERT: "it is self-signed",
    SELF_SIGNED_CERT_IN_CHAIN: "its issuer is not known here",
    UNABLE_TO_GET_ISSUER_CERT: UNKNOWN_ISSUER,
    UNABLE_TO_GET_ISSUER_CERT_LOCALLY: UNKNOWN_ISSUER,
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: UNKNOWN_ISSUER,
    CERT_HAS_EXPIRED: "a certificate of its issuer has expired",
    CERT_NOT_YET_VALID: "a certificate of its issuer is not valid yet",
};

/** `refusal` is what TLS said of the chain. It also names the host, which `hostProblem` says in better words. */
const trustProblem = (refusal: unknown): string | null => {
    const code = refusal ? String((refusal as { code?: unknown }).code ?? refusal) : "";
    return code === "" || code === "ERR_TLS_CERT_ALTNAME_INVALID"
        ? null
        : `not trusted: ${UNTRUSTED[code] ?? code.toLowerCase().replaceAll("_", " ")}`;
};

const judgeCertificate = (host: string, certificate: PeerCertificate, refusal: unknown) => {
    const now = Date.now();
    const expires = Date.parse(certificate.valid_to ?? "");
    if (Number.isNaN(expires)) throw new Error("no certificate presented");
    const starts = Date.parse(certificate.valid_from);
    const startsAt = starts > now ? starts : null;
    const other = hostProblem(host, certificate);
    // TLS names one fault. With wrong dates of its own, that is the one, and the monitor is down for it.
    const untrusted = startsAt !== null || expires <= now ? null : trustProblem(refusal);
    const note =
        other && untrusted
            ? `certificate ${other}. It is ${untrusted}`
            : other
              ? `certificate ${other}`
              : untrusted
                ? `certificate is ${untrusted}`
                : "";
    return { daysLeft: Math.floor((expires - now) / DAY_MS), startsAt, note: storable(note) };
};

const elapsed = (started: number) => Math.round(performance.now() - started);

export const probeLayer = (net: Net) => {
    const look = createPageReader(net);
    return Layer.succeed(Probe, {
        statusPage: (target) => Effect.promise(() => look(target)),

        http: ({ url, timeoutMs, wantBody, method, headers, body, ignoreTls, followRedirects }) =>
            attempt(timeoutMs, async (signal) => {
                const answer = await guardedRequest(net, url, {
                    method,
                    headers,
                    body: body || undefined,
                    ignoreTls,
                    readBody: wantBody,
                    redirects: followRedirects === false ? 0 : 5,
                    signal,
                    limitMs: timeoutMs,
                });
                return {
                    status: answer.status,
                    body: answer.body,
                    latencyMs: answer.latencyMs,
                    timing: answer.timing,
                };
            }),

        tcp: ({ host, port, timeoutMs }) =>
            attempt(timeoutMs, async (signal) => {
                const { socket, ms } = await openSocket(net, host, port, timeoutMs, signal);
                socket.destroy();
                return { latencyMs: Math.round(ms) };
            }),

        ping: ({ host, timeoutMs }) =>
            attempt(timeoutMs, (signal) =>
                firstAddress(net, host, timeoutMs, signal, async (address, stopped) => {
                    const wait = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
                    const argv =
                        process.platform === "linux"
                            ? ["ping", "-c", "1", "-n", "-W", wait, address]
                            : ["ping", "-c", "1", "-n", address];
                    const proc = Bun.spawn(argv, {
                        stdout: "pipe",
                        stderr: "ignore",
                        signal: stopped,
                    });
                    const [out, code] = await Promise.all([
                        new Response(proc.stdout).text(),
                        proc.exited,
                    ]);
                    const time = /time[=<]([\d.]+)\s*ms/.exec(out);
                    if (code !== 0 || !time) throw new Error("no reply to ping");
                    return { latencyMs: Math.round(Number(time[1])) };
                }),
            ),

        dns: ({ host, type, server, timeoutMs }) =>
            attempt(timeoutMs, async () => {
                const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
                if (server !== "") {
                    if (!isIP(bare(server)) || !net.allowed(bare(server)))
                        throw new TargetRefused("that resolver is private or reserved");
                    resolver.setServers([server]);
                }
                const started = performance.now();
                const records = await lookupRecords(resolver, host, type);
                return { records, latencyMs: elapsed(started) };
            }),

        websocket: ({ url, timeoutMs, ignoreTls }) =>
            attempt(timeoutMs, async (signal) => {
                if (!/^wss?:/i.test(url)) throw new TargetRefused("only ws and wss addresses");
                const target = new URL(url.replace(/^ws/i, "http"));
                let started = performance.now();
                const socket = await connectTo(
                    net,
                    target,
                    { ignoreTls, limitMs: timeoutMs, signal },
                    (part) => {
                        if (part === "dnsMs") started = performance.now();
                    },
                );
                return new Promise<TcpObservation>((resolve, reject) => {
                    const lib = target.protocol === "https:" ? https : http;
                    const request = lib.request({
                        ...requestOver(socket, target),
                        headers: {
                            connection: "Upgrade",
                            upgrade: "websocket",
                            "sec-websocket-version": "13",
                            "sec-websocket-key": Buffer.from(
                                crypto.getRandomValues(new Uint8Array(16)),
                            ).toString("base64"),
                        },
                        signal,
                    });
                    request.on("upgrade", () => {
                        resolve({ latencyMs: elapsed(started) });
                    });
                    request.on("response", (response) => {
                        response.destroy();
                        reject(new Error(`no upgrade: status ${response.statusCode}`));
                    });
                    request.on("error", reject);
                    request.end();
                }).finally(() => socket.destroy());
            }),

        cert: ({ host, port, timeoutMs }) =>
            attempt(timeoutMs, (signal) =>
                firstAddress(net, host, timeoutMs, signal, (address, stopped) => {
                    return new Promise<CertObservation>((resolve, reject) => {
                        const started = performance.now();
                        const socket = tlsConnect(
                            {
                                host: address,
                                port,
                                servername: isIP(bare(host)) ? undefined : host,
                                // It says itself what is wrong with a certificate, and sends nothing.
                                // codeql[js/disabling-certificate-validation]
                                rejectUnauthorized: false,
                            },
                            () => {
                                const latencyMs = elapsed(started);
                                const certificate = socket.getPeerCertificate();
                                const refusal = socket.authorizationError;
                                socket.end();
                                try {
                                    const seen = judgeCertificate(bare(host), certificate, refusal);
                                    resolve({ ...seen, latencyMs });
                                } catch (error) {
                                    reject(error);
                                }
                            },
                        );
                        socket.on("error", reject);
                        stopped.addEventListener("abort", () => socket.destroy(stopped.reason));
                    });
                }),
            ),
    });
};

const bare = (host: string) => host.replace(/^\[|\]$/g, "");

const lookupRecords = async (resolver: Resolver, host: string, type: string): Promise<string[]> => {
    switch (type) {
        case "A":
            return resolver.resolve4(host);
        case "AAAA":
            return resolver.resolve6(host);
        case "CNAME":
            return resolver.resolveCname(host);
        case "NS":
            return resolver.resolveNs(host);
        case "MX":
            return (await resolver.resolveMx(host)).map((r) => `${r.priority} ${r.exchange}`);
        case "TXT":
            return (await resolver.resolveTxt(host)).map((chunks) => chunks.join(""));
        default:
            throw new Error(`unsupported record type ${type}`);
    }
};
