import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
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
    withIds,
    type ImportReport,
    type ImportSource,
    type Plan,
    type PlanPage,
    type ReadyPlan,
} from "./import-plan";
import { storable } from "./logic";
import { channels, dailyStats, maintenance, monitors, statusPages } from "./schema";
import type { Net } from "./ssrf";
import { createWriteApi, findChannel, message, statusOf, type Call } from "./writes";

export { ImportError, SOURCES } from "./import-plan";
export type { ImportReport, ImportSource, Plan } from "./import-plan";

export const MAX_DB_BYTES = 50 * 1024 * 1024;
export const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const PLAN_TTL_MS = 30 * 60_000;
/** Short, for a server that ended in the middle. Two at once create nothing twice: their rows have the same ids. */
const LOCK_TTL_MS = 2 * 60_000;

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

/** `made` has the ids of the rows that an import had created when it was stopped. */
type KeptPlan = ReadyPlan & { made?: string[] };

/** The database did not answer. `report` and `made` tell what was done before. */
class Stopped extends Error {
    constructor(
        readonly made: string[],
        readonly report: ImportReport,
        override readonly cause: unknown,
    ) {
        super("The database did not answer, so the import stopped");
    }
}

/** An answer to what was asked, and not a failure on the way: asking again changes nothing. */
const isRefusal = (cause: unknown) => (statusOf(cause) ?? 500) < 500;
/** The message of the driver. The errors around it repeat the query, with the settings of a channel in it. */
const rootOf = (cause: unknown): string =>
    cause instanceof Error && cause.cause ? rootOf(cause.cause) : message(cause);

type ImportTable = typeof channels | typeof monitors | typeof statusPages | typeof maintenance;
type OwnRow = {
    id: string;
    slug?: string;
    pushToken?: string | null;
    domain?: string | null;
    domainToken?: string | null;
};
const NO_MONITORS_LEFT = "none of its monitors were imported";

export function createApplier({ db, baseURL }: { db: any; baseURL: string }) {
    const writes = createWriteApi({ db, baseURL });

    /** Creates what is not there yet. Throws `Stopped` when the database fails, and creates nothing twice after it. */
    return async function applyImport(
        plan: KeptPlan,
        { call, orgId }: ApplyContext,
    ): Promise<ImportReport> {
        const report: ImportReport = {
            created: { monitors: 0, channels: 0, pages: 0, windows: 0 },
            skipped: plan.skipped.map((s) => ({ kind: s.kind, name: s.name, reason: s.reason })),
            errors: [],
            warnings: [...plan.warnings],
            pushUrls: [],
            domains: [],
        };
        const madeBefore = new Set(plan.made);
        const made = new Set(plan.made);
        const skip = (kind: string, name: string, reason: string) =>
            void report.skipped.push({ kind, name, reason });
        const fail = (kind: string, name: string) => (cause: unknown) =>
            void report.errors.push({
                kind,
                name,
                error: isRefusal(cause) ? message(cause) : rootOf(cause),
            });

        const rowsOf = async (table: ImportTable) => {
            const rows: OwnRow[] = await db.select().from(table).where(eq(table.orgId, orgId));
            return new Map(rows.map((row) => [row.id, row]));
        };
        /** Does it, and again when there was no answer. `find` tells whether it was done all the same. */
        const surely = async <A>(
            run: () => Promise<A>,
            find: () => Promise<A | undefined>,
            onRefused: (cause: unknown) => void,
        ): Promise<A | undefined> => {
            for (let tries = 1; ; tries++)
                try {
                    return await run();
                } catch (cause) {
                    if (!isRefusal(cause)) {
                        // This fails too while the database is away, and then the import stops here.
                        const found = await find();
                        if (found !== undefined) return found;
                        // It is there and fails at this one only, so the others go on.
                        if (tries < 3) continue;
                    }
                    onRefused(cause);
                    return undefined;
                }
        };
        /** The row with the id of the plan: it is there from the last press, or it is created. */
        const rowFor = async (
            table: ImportTable,
            there: ReadonlyMap<string, OwnRow>,
            { id, kind, name }: { id: string; kind: string; name: string },
            create: (call: Call) => Promise<unknown>,
        ): Promise<OwnRow | undefined> => {
            const old = there.get(id);
            if (old) {
                made.add(id);
                return old;
            }
            if (madeBefore.has(id)) {
                skip(kind, name, "it was deleted after this import had created it");
                return undefined;
            }
            const find = async (): Promise<OwnRow | undefined> => {
                const [row] = await db
                    .select()
                    .from(table)
                    .where(and(eq(table.id, id), eq(table.orgId, orgId)));
                return row;
            };
            const row = await surely(
                async () => (await create((action, input) => call(action, input, id))) as OwnRow,
                find,
                fail(kind, name),
            );
            if (row) made.add(id);
            return row;
        };

        const run = async () => {
            // On every press: the team may have changed something since the last one.
            const { same } = await existingMonitors(db, orgId, plan);
            const ownChannels = await rowsOf(channels);
            const ownMonitors = await rowsOf(monitors);
            const ownPages = await rowsOf(statusPages);
            const ownWindows = await rowsOf(maintenance);

            const channelIds = new Map<string, string>();
            for (const c of plan.channels) {
                const other = ownChannels.has(c.id)
                    ? undefined
                    : await findChannel(db, orgId, c.kind, c.config);
                if (other) {
                    channelIds.set(c.ref, other.id);
                    skip("channel", c.name, "a channel with the same settings is already there");
                    continue;
                }
                const row = await rowFor(
                    channels,
                    ownChannels,
                    { id: c.id, kind: "channel", name: c.name },
                    (create) =>
                        writes.channel.create(create, {
                            name: c.name,
                            kind: c.kind,
                            config: c.config,
                            sendOnRecovery: c.sendOnRecovery,
                        }),
                );
                if (!row) continue;
                channelIds.set(c.ref, row.id);
                report.created.channels++;
            }

            const monitorIds = new Map<string, string>();
            const fresh = new Set<string>();
            for (const m of plan.monitors) {
                const name = labelOf(m.spec);
                const other = ownMonitors.has(m.id) ? undefined : same.get(m.ref);
                if (other) {
                    monitorIds.set(m.ref, other.row.id);
                    skip(
                        "monitor",
                        name,
                        other.differs.length === 0
                            ? "a monitor for the same target is already there"
                            : `${labelOf(other.row)} is already there with other settings (${other.differs.join(", ")}), and was not changed`,
                    );
                    continue;
                }
                const fields: Record<string, unknown> = monitorInput(m);
                const type = (fields.type ?? "http") as MonitorType;
                const linked = [
                    ...new Set(m.channelRefs.flatMap((ref) => channelIds.get(ref) ?? [])),
                ];
                const row = await rowFor(
                    monitors,
                    ownMonitors,
                    { id: m.id, kind: "monitor", name },
                    (create) =>
                        create("monitor.create", {
                            ...fields,
                            ...(linked.length ? { channelIds: linked } : {}),
                        }),
                );
                if (!row) continue;
                monitorIds.set(m.ref, row.id);
                fresh.add(m.ref);
                report.created.monitors++;
                const address = row.pushToken ? secretUrl(baseURL, type, row.pushToken) : null;
                if (address) report.pushUrls.push({ name, url: address });
            }

            const idsOf = (refs: readonly string[]) => [
                ...new Set(refs.flatMap((ref) => monitorIds.get(ref) ?? [])),
            ];
            for (const p of plan.statusPages) {
                const data = pageInput(p, idsOf);
                if (p.groups.length > 0 && data.groups.length === 0 && !ownPages.has(p.id)) {
                    skip("page", p.title, NO_MONITORS_LEFT);
                    continue;
                }
                const page = await rowFor(
                    statusPages,
                    ownPages,
                    { id: p.id, kind: "page", name: p.title },
                    async (create) => {
                        try {
                            return await writes.pages.create(create, { ...data, slug: p.slug });
                        } catch (cause) {
                            if (p.slug === undefined || statusOf(cause) !== 409) throw cause;
                            return writes.pages.create(create, data);
                        }
                    },
                );
                if (!page) continue;
                report.created.pages++;
                if (p.slug !== undefined && page.slug !== p.slug)
                    report.warnings.push(
                        // A person can have changed the address of one that was there already.
                        ownPages.has(p.id)
                            ? `${p.title}: the page is at /status/${page.slug}, not at /status/${p.slug}.`
                            : `${p.title}: the address /status/${p.slug} is taken, so the page is at /status/${page.slug}.`,
                    );
                if (p.domain) await setDomain(p, page);
            }

            for (const w of plan.maintenance) {
                const ids = idsOf(w.monitorRefs);
                if (ids.length === 0 && !ownWindows.has(w.id)) {
                    skip("window", w.title, NO_MONITORS_LEFT);
                    continue;
                }
                const row = await rowFor(
                    maintenance,
                    ownWindows,
                    { id: w.id, kind: "window", name: w.title },
                    (create) => create("maintenance.create", windowInput(w, ids)),
                );
                if (row) report.created.windows++;
            }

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
            for (let i = 0; i < days.length; i += 500) {
                const isKept = await surely(
                    async () => {
                        await db
                            .insert(dailyStats)
                            .values(days.slice(i, i + 500))
                            .onConflictDoNothing();
                        return true;
                    },
                    answers,
                    fail("history", "daily figures"),
                );
                if (!isKept) break;
            }
        };
        /** For what can be done twice: only asks whether the database is there. */
        const answers = async () => {
            await db.select({ id: monitors.id }).from(monitors).limit(1);
            return undefined;
        };
        const setDomain = async (p: PlanPage, page: OwnRow) => {
            const lost = () =>
                void report.warnings.push(
                    `${p.title}: the domain ${p.domain} could not be set. Add it again on the status page.`,
                );
            // Set at the last press, or by a person since.
            const set: { domain: string | null; token: string | null } | undefined = page.domain
                ? { domain: page.domain, token: page.domainToken ?? null }
                : await surely(
                      () => call("setPageDomain", { id: page.id, domain: p.domain }),
                      answers,
                      lost,
                  );
            if (set?.domain && set.token)
                report.domains.push({
                    page: p.title,
                    domain: set.domain,
                    record: `_wakebird.${set.domain}`,
                    value: set.token,
                });
            else if (set) lost();
        };
        try {
            await run();
        } catch (cause) {
            throw new Stopped([...made], report, cause);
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

/** The last thing may have been done without an answer. */
const soFar = ({ made = [] }: KeptPlan) =>
    made.length === 0
        ? "As far as Wakebird knows, nothing has been created."
        : `At least ${made.length} of the things in the file ${made.length === 1 ? "has" : "have"} been created.`;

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
        comparePlan(db, orgId, withIds(await parseImport(input, net)));

    return {
        parse,
        /** For a caller that cannot come back to go on. */
        apply: (plan: ReadyPlan, ctx: ApplyContext) =>
            applyImport(plan, ctx).catch((cause) => {
                if (!(cause instanceof Stopped)) throw cause;
                console.error("[import] stopped:", rootOf(cause));
                const { report } = cause;
                const error = `${cause.message}. What is not in this report was not created, except perhaps the one thing it stopped at: look for that one first`;
                report.errors.push({ kind: "import", name: "The rest", error });
                return report;
            }),
        preview: async (orgId: string, input: ImportInput) => {
            const plan = withIds(await parseImport(input, net));
            const token = randomBytes(24).toString("base64url");
            await ask(store.put(key(orgId, token), JSON.stringify(plan), PLAN_TTL_MS));
            return { token, ...previewOf(await comparePlan(db, orgId, plan)) };
        },
        confirm: async (ctx: ApplyContext, token: string) => {
            const place = key(ctx.orgId, token);
            const lock = `${place}:running`;
            if (!(await ask(store.putIfAbsent(lock, "1", LOCK_TTL_MS))).stored)
                throw new ApiError(
                    409,
                    "conflict",
                    "This import is still running. Look at your monitors in a minute, before you import the file again.",
                );
            try {
                const kept = await ask(store.get(place));
                if (!kept)
                    throw new ApiError(
                        404,
                        "not_found",
                        "That preview has expired. Upload the file again.",
                    );
                const plan = JSON.parse(kept) as KeptPlan;
                try {
                    // Monitors, pages and windows may have changed since the preview, or since the import stopped.
                    const now = await comparePlan(db, ctx.orgId, plan);
                    const report = await applyImport({ ...now, made: plan.made }, ctx);
                    await ask(Effect.ignore(store.delete(place)));
                    return report;
                } catch (cause) {
                    if (cause instanceof Stopped) {
                        plan.made = cause.made;
                        await ask(
                            Effect.ignore(store.put(place, JSON.stringify(plan), PLAN_TTL_MS)),
                        );
                    }
                    if (isRefusal(cause)) throw cause;
                    console.error("[import] stopped:", rootOf(cause));
                    throw new ApiError(
                        503,
                        "unavailable",
                        `The database did not answer, so the import stopped. ${soFar(plan)} Press Import now again in a minute: it goes on from there, and creates nothing twice.`,
                    );
                }
            } finally {
                await ask(Effect.ignore(store.delete(lock)));
            }
        },
    };
}
export type Importer = ReturnType<typeof createImporter>;
