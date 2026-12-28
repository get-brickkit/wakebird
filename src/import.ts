import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { secretUrl, type MonitorType } from "../web/shared/monitor-types";
import { ApiError } from "./api";
import {
    checkPlan,
    comparePlan,
    existingMonitors,
    monitorInput,
    pageInput,
    windowInput,
} from "./import-check";
import { pullCheckmate, parseCheckmateExport, type CheckmateLogin } from "./import-checkmate";
import { parseGatusConfig } from "./import-gatus";
import { isSqlite, parseKumaBackup, parseKumaDb } from "./import-kuma";
import {
    ImportError,
    labelOf,
    previewOf,
    type ImportReport,
    type ImportSource,
    type Plan,
} from "./import-plan";
import { storable } from "./logic";
import { dailyStats, maintenance, monitors, statusPages } from "./schema";
import type { Net } from "./ssrf";
import { createWriteApi, findChannel, message, statusOf, type Call } from "./writes";

export { ImportError, SOURCES } from "./import-plan";
export type { ImportReport, ImportSource, Plan } from "./import-plan";

export const MAX_DB_BYTES = 50 * 1024 * 1024;
export const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const PLAN_TTL_MS = 30 * 60_000;

export interface ImportInput {
    source: ImportSource;
    text?: string;
    bytes?: Uint8Array;
    login?: CheckmateLogin;
}

const decode = (bytes: Uint8Array) => new TextDecoder("utf-8").decode(bytes);

const cleaned = (plan: Plan) =>
    JSON.parse(JSON.stringify(plan), (_, value) =>
        typeof value === "string" ? storable(value) : value,
    ) as Plan;

/** The plan holds only what can be created: the rest is left out with the reason, so the preview says it too. */
export const parseImport = async (input: ImportInput, net: Net): Promise<Plan> =>
    checkPlan(cleaned(await readPlan(input, net)), net);

async function readPlan(input: ImportInput, net: Net): Promise<Plan> {
    const { source } = input;
    if (source === "checkmate" && input.login) return pullCheckmate(net, input.login);
    const size = input.bytes?.byteLength ?? Buffer.byteLength(input.text ?? "");
    if (size === 0) throw new ImportError("Nothing to import: the file is empty.");
    if (source === "uptime-kuma" && input.bytes && isSqlite(input.bytes)) {
        if (size > MAX_DB_BYTES) throw new ImportError("That database is over 50 MB.");
        return parseKumaDb(input.bytes);
    }
    if (size > MAX_TEXT_BYTES) throw new ImportError("That file is over 5 MB.");
    const text = input.text ?? decode(input.bytes!);
    switch (source) {
        case "uptime-kuma":
            return parseKumaBackup(text);
        case "gatus":
            return parseGatusConfig(text);
        case "checkmate":
            return parseCheckmateExport(text);
    }
}

export interface ApplyContext {
    call: Call;
    orgId: string;
}

/** How far an import came that had to stop, so that the next try goes on from there. */
interface Progress {
    /** The monitors, pages and windows that were there before. */
    before: string[];
    /** What each step made or found, and `null` where it was refused. */
    done: Record<string, string | null>;
    /** The step that had no answer. It may have been done. */
    open?: string;
    /** The refs of the monitors that are new, and so get the history of the file. */
    fresh: string[];
    report: ImportReport;
}
type KeptPlan = Plan & { progress?: Progress };

/** The database did not answer. What was done before is in `progress`. */
class Stopped extends Error {
    constructor(
        readonly plan: Plan,
        readonly progress: Progress,
        override readonly cause: unknown,
    ) {
        super("The database did not answer, so the import stopped");
    }
}

/** An answer to what was asked, and not a failure on the way: asking again changes nothing. */
const isRefusal = (cause: unknown) => (statusOf(cause) ?? 500) < 500;

type Made = { id: string; slug?: string; pushToken?: string | null };
interface Step {
    key: string;
    create: () => Promise<Made>;
    /** Finds what `create` made when its answer was lost. A step without it can be done twice. */
    find?: () => Promise<Made | undefined>;
    onMade: (made: Made) => void;
    onRefused: (cause: unknown) => void;
}

export function createApplier({ db, baseURL }: { db: any; baseURL: string }) {
    const writes = createWriteApi({ db, baseURL });

    const start = async (plan: Plan, orgId: string): Promise<Progress> => {
        const report: ImportReport = {
            created: { monitors: 0, channels: 0, pages: 0, windows: 0 },
            skipped: plan.skipped.map((s) => ({ kind: s.kind, name: s.name, reason: s.reason })),
            errors: [],
            warnings: [...plan.warnings],
            pushUrls: [],
            domains: [],
        };
        const { same } = await existingMonitors(db, orgId, plan);
        const done: Progress["done"] = {};
        for (const [i, m] of plan.monitors.entries()) {
            const found = same.get(m.ref);
            if (!found) continue;
            done[`monitor ${i}`] = found.row.id;
            report.skipped.push({
                kind: "monitor",
                name: labelOf(m.spec),
                reason:
                    found.differs.length === 0
                        ? "a monitor for the same target is already there"
                        : `${labelOf(found.row)} is already there with other settings (${found.differs.join(", ")}), and was not changed`,
            });
        }
        const before: string[] = [];
        for (const table of [monitors, statusPages, maintenance]) {
            const rows: { id: string }[] = await db
                .select({ id: table.id })
                .from(table)
                .where(eq(table.orgId, orgId));
            before.push(...rows.map((r) => r.id));
        }
        return { before, done, fresh: [], report };
    };

    /** Goes on where `progress` ends. Throws `Stopped` when the database fails, and creates nothing twice after it. */
    return async function applyImport(
        { progress: kept, ...plan }: KeptPlan,
        ctx: ApplyContext,
    ): Promise<ImportReport> {
        const { call, orgId } = ctx;
        const progress = kept ?? (await start(plan, orgId));
        const { done, report } = progress;
        const fail = (kind: string, name: string) => (cause: unknown) =>
            void report.errors.push({
                kind,
                name,
                error: isRefusal(cause) ? message(cause) : rootOf(cause),
            });

        /** A row of the team that this import can have made: it was not there before, and no step has it. */
        const findNew = async (
            table: typeof monitors | typeof statusPages | typeof maintenance,
            isIt: (row: any) => boolean,
        ): Promise<Made | undefined> => {
            const rows: Made[] = await db.select().from(table).where(eq(table.orgId, orgId));
            const known = new Set([...progress.before, ...Object.values(done)]);
            return rows.find((row) => !known.has(row.id) && isIt(row));
        };
        const answers = () => db.select({ id: monitors.id }).from(monitors).limit(1);

        const step = async ({ key, create, find, onMade, onRefused }: Step) => {
            if (key in done) return;
            const settle = (made: Made) => {
                onMade(made);
                done[key] = made.id;
            };
            const refuse = (cause: unknown) => {
                onRefused(cause);
                done[key] = null;
            };
            let isUnsure = progress.open === key;
            progress.open = key;
            for (let failure: unknown, tries = 0; ; tries++) {
                if (isUnsure) {
                    // The question also shows whether the database is back. If not, the import stops here.
                    const [made] = [await find?.(), await answers()];
                    if (made) return settle(made);
                    // It is there and fails at this one only, so the others go on.
                    if (tries === 2) return refuse(failure);
                }
                try {
                    return settle(await create());
                } catch (cause) {
                    if (isRefusal(cause)) return refuse(cause);
                    failure = cause;
                    isUnsure = true;
                }
            }
        };

        const run = async () => {
            // Rows of a file without an id share one ref, so a step is known by its place.
            const madeOf = (kind: "channel" | "monitor", list: readonly { ref: string }[]) =>
                new Map(list.map(({ ref }, i) => [ref, done[`${kind} ${i}`]]));
            for (const [i, c] of plan.channels.entries()) {
                const key = `channel ${i}`;
                const find = () => findChannel(db, orgId, c.kind, c.config);
                if (!(key in done) && progress.open !== key) {
                    const same = await find();
                    if (same) {
                        done[key] = same.id;
                        report.skipped.push({
                            kind: "channel",
                            name: c.name,
                            reason: "a channel with the same settings is already there",
                        });
                        continue;
                    }
                }
                await step({
                    key,
                    find,
                    create: () =>
                        writes.channel.create(call, {
                            name: c.name,
                            kind: c.kind,
                            config: c.config,
                            sendOnRecovery: c.sendOnRecovery,
                        }),
                    onMade: () => void report.created.channels++,
                    onRefused: fail("channel", c.name),
                });
            }

            const channelIds = madeOf("channel", plan.channels);
            for (const [i, m] of plan.monitors.entries()) {
                const name = labelOf(m.spec);
                const fields: Record<string, unknown> = monitorInput(m);
                const type = (fields.type ?? "http") as MonitorType;
                const linked = m.channelRefs.flatMap((ref) => channelIds.get(ref) ?? []);
                await step({
                    key: `monitor ${i}`,
                    find: () =>
                        findNew(monitors, (row) => row.type === type && row.name === fields.name),
                    create: () =>
                        call("monitor.create", {
                            ...fields,
                            ...(linked.length ? { channelIds: [...new Set(linked)] } : {}),
                        }),
                    onMade: ({ pushToken }) => {
                        progress.fresh.push(m.ref);
                        report.created.monitors++;
                        const address = pushToken ? secretUrl(baseURL, type, pushToken) : null;
                        if (address) report.pushUrls.push({ name, url: address });
                    },
                    onRefused: fail("monitor", name),
                });
            }

            const monitorIds = madeOf("monitor", plan.monitors);
            const idsOf = (refs: readonly string[]) => [
                ...new Set(refs.flatMap((ref) => monitorIds.get(ref) ?? [])),
            ];
            for (const [i, p] of plan.statusPages.entries()) {
                const key = `page ${i}`;
                await step({
                    key,
                    find: () => findNew(statusPages, (row) => row.title === p.title),
                    create: async () => {
                        const data = pageInput(p, idsOf);
                        try {
                            return await writes.pages.create(call, { ...data, slug: p.slug });
                        } catch (cause) {
                            if (p.slug === undefined || statusOf(cause) !== 409) throw cause;
                            return writes.pages.create(call, data);
                        }
                    },
                    onMade: ({ slug }) => {
                        report.created.pages++;
                        if (p.slug !== undefined && slug !== p.slug)
                            report.warnings.push(
                                `${p.title}: the address /status/${p.slug} is taken, so the page is at /status/${slug}.`,
                            );
                    },
                    onRefused: fail("page", p.title),
                });
                const id = done[key];
                if (!id || !p.domain) continue;
                const lost = () =>
                    void report.warnings.push(
                        `${p.title}: the domain ${p.domain} could not be set. Add it again on the status page.`,
                    );
                await step({
                    key: `domain ${i}`,
                    create: async () => {
                        const set = await call("setPageDomain", { id, domain: p.domain });
                        if (set?.domain)
                            report.domains.push({
                                page: p.title,
                                domain: set.domain,
                                record: `_wakebird.${set.domain}`,
                                value: set.token,
                            });
                        else lost();
                        return { id };
                    },
                    onMade: () => {},
                    onRefused: lost,
                });
            }

            for (const [i, w] of plan.maintenance.entries()) {
                const ids = idsOf(w.monitorRefs);
                const key = `window ${i}`;
                if (ids.length === 0) {
                    if (!(key in done))
                        report.skipped.push({
                            kind: "window",
                            name: w.title,
                            reason: "none of its monitors were imported",
                        });
                    done[key] = null;
                    continue;
                }
                await step({
                    key,
                    find: () =>
                        findNew(maintenance, (row) => row.title === w.title && row.kind === w.kind),
                    create: () => call("maintenance.create", windowInput(w, ids)),
                    onMade: () => void report.created.windows++,
                    onRefused: fail("window", w.title),
                });
            }

            const fresh = new Set(progress.fresh);
            const days = plan.history
                .filter((d) => fresh.has(d.monitorRef))
                .map((d) => {
                    const id = monitorIds.get(d.monitorRef)!;
                    return {
                        id: `${id}:${d.day}`,
                        monitorId: id,
                        day: d.day,
                        total: d.total,
                        up: Math.min(d.up, d.total),
                        latencySum: Math.min(d.latencySum, 2_000_000_000),
                    };
                });
            let isLost = false;
            for (let i = 0; i < days.length && !isLost; i += 500)
                await step({
                    key: `history ${i}`,
                    create: async () => {
                        await db
                            .insert(dailyStats)
                            .values(days.slice(i, i + 500))
                            .onConflictDoNothing();
                        return { id: "" };
                    },
                    onMade: () => {},
                    onRefused: (cause) => {
                        isLost = true;
                        fail("history", "daily figures")(cause);
                    },
                });
        };
        try {
            await run();
        } catch (cause) {
            throw new Stopped(plan, progress, cause);
        }
        return report;
    };
}

export interface PlanStore {
    get(key: string): Effect.Effect<string | null, unknown>;
    put(key: string, value: string, ttlMs: number): Effect.Effect<void, unknown>;
    putIfAbsent(
        key: string,
        value: string,
        ttlMs: number,
    ): Effect.Effect<{ stored: boolean }, unknown>;
    delete(key: string): Effect.Effect<void, unknown>;
}

/** The message of the driver. The errors around it repeat the query, with the settings of a channel in it. */
const rootOf = (cause: unknown): string =>
    cause instanceof Error && cause.cause ? rootOf(cause.cause) : message(cause);
const soFar = (progress: Progress | undefined) => {
    if (!progress) return "Nothing has been created.";
    const count = Object.values(progress.report.created).reduce((sum, n) => sum + n, 0);
    // The last step may have been done without an answer.
    return count === 0
        ? "It had only just begun."
        : `At least ${count} of the things in the file ${count === 1 ? "has" : "have"} been created.`;
};

export function createImporter({
    db,
    net,
    baseURL,
    store,
}: {
    db: any;
    net: Net;
    baseURL: string;
    store: PlanStore;
}) {
    const applyImport = createApplier({ db, baseURL });
    const key = (orgId: string, token: string) => `import:${orgId}:${token}`;
    const ask = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);
    const parse = async (orgId: string, input: ImportInput) =>
        comparePlan(db, orgId, await parseImport(input, net));

    /** Monitors, pages and windows may have changed since the preview, or since the import stopped. */
    const compared = async (orgId: string, { progress, ...plan }: KeptPlan): Promise<KeptPlan> => {
        const now = await comparePlan(db, orgId, plan);
        // What an import made before it stopped is there too, so only the privacy of the windows is taken from it.
        return progress ? { ...plan, maintenance: now.maintenance, progress } : now;
    };

    return {
        parse,
        /** For a caller that cannot come back to go on. */
        apply: (plan: Plan, ctx: ApplyContext) =>
            applyImport(plan, ctx).catch((cause) => {
                if (!(cause instanceof Stopped)) throw cause;
                console.error("[import] stopped:", rootOf(cause));
                const { report } = cause.progress;
                const error = `${cause.message}. What is not in this report was not created, except perhaps the one thing it stopped at: look for that one first`;
                report.errors.push({ kind: "import", name: "The rest", error });
                return report;
            }),
        preview: async (orgId: string, input: ImportInput) => {
            const plan = await parseImport(input, net);
            const token = randomBytes(24).toString("base64url");
            await ask(store.put(key(orgId, token), JSON.stringify(plan), PLAN_TTL_MS));
            return { token, ...previewOf(await comparePlan(db, orgId, plan)) };
        },
        confirm: async (ctx: ApplyContext, token: string) => {
            const place = key(ctx.orgId, token);
            const lock = `${place}:running`;
            if (!(await ask(store.putIfAbsent(lock, "1", PLAN_TTL_MS))).stored)
                throw new ApiError(
                    409,
                    "conflict",
                    "This import is still running. Look at your monitors in a minute, before you import the file again.",
                );
            const kept = await ask(
                store.get(place).pipe(Effect.tapError(() => Effect.ignore(store.delete(lock)))),
            );
            if (!kept) {
                await ask(store.delete(lock));
                throw new ApiError(
                    404,
                    "not_found",
                    "That preview has expired. Upload the file again.",
                );
            }
            let plan = JSON.parse(kept) as KeptPlan;
            try {
                plan = await compared(ctx.orgId, plan);
                const report = await applyImport(plan, ctx);
                // If the store fails now, the lock stays. So it is not run again.
                await ask(
                    store.delete(place).pipe(Effect.andThen(store.delete(lock)), Effect.ignore),
                );
                return report;
            } catch (cause) {
                if (cause instanceof Stopped) {
                    plan = { ...cause.plan, progress: cause.progress };
                    await ask(store.put(place, JSON.stringify(plan), PLAN_TTL_MS));
                }
                await ask(store.delete(lock));
                if (isRefusal(cause)) throw cause;
                console.error("[import] stopped:", rootOf(cause));
                throw new ApiError(
                    503,
                    "unavailable",
                    `The database did not answer, so the import stopped. ${soFar(plan.progress)} Press Import now again in a minute: it goes on from there, and creates nothing twice.`,
                );
            }
        },
    };
}
export type Importer = ReturnType<typeof createImporter>;
