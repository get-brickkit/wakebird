import { Schema } from "effect";
import { eq } from "drizzle-orm";
import { currentOrNext, windowProblem, type Window } from "../web/shared/maintenance";
import { MIN_INTERVAL_SEC } from "../web/shared/logic";
import { MONITOR_KINDS, type MonitorType } from "../web/shared/monitor-types";
import { ApiError } from "./api";
import {
    counted,
    isObject,
    labelOf,
    NEVER_RUNS,
    NO_MONITORS,
    SWITCHED_OFF,
    type Plan,
    type PlanMonitor,
    type PlanPage,
    type PlanWindow,
    type ReadyPlan,
} from "./import-plan";
import { matchMonitors, type Matches, type MonitorRow } from "./same-monitor";
import { maintenance, monitors, statusPages } from "./schema";
import { channel, channelConfig } from "./services/uptime/resources/channel/channel.resource";
import { maintenanceResource } from "./services/uptime/resources/maintenance/maintenance.resource";
import { monitor, monitorProblem } from "./services/uptime/resources/monitor/monitor.resource";
import { statusPage } from "./services/uptime/resources/status-page/status-page.resource";
import type { Net } from "./ssrf";
import { isSlugFor, monitorFields } from "./writes";

/** What creating gets. The preview checks the same, so that it promises nothing that is refused later. */
export const monitorInput = (m: PlanMonitor) => {
    const fields = monitorFields(m.spec);
    return {
        ...fields,
        intervalSec: Math.max((fields.intervalSec as number | undefined) ?? 60, MIN_INTERVAL_SEC),
        ...(m.paused ? { paused: true } : {}),
    };
};
export const pageInput = (p: PlanPage, idsOf: (refs: readonly string[]) => string[]) => ({
    title: p.title,
    description: p.description ?? "",
    groups: p.groups
        .map((g) => ({ name: g.name, monitorIds: idsOf(g.monitorRefs) }))
        .filter((g) => g.monitorIds.length > 0),
    ...(p.theme ? { theme: p.theme } : {}),
    ...(p.footer ? { footer: p.footer } : {}),
    ...(p.customCss ? { customCss: p.customCss } : {}),
    ...(p.noindex ? { noindex: true } : {}),
    ...(p.showPoweredBy === false ? { showPoweredBy: false } : {}),
    ...(p.logoUrl ? { logoUrl: p.logoUrl } : {}),
});
export const windowInput = (
    { monitorRefs: _refs, shownOn: _pages, ...rest }: PlanWindow & { id?: string },
    monitorIds: string[],
) => ({
    ...Object.fromEntries(
        Object.entries(rest).filter(([name, v]) => name !== "id" && v !== undefined),
    ),
    monitorIds,
});

const LABELS: Record<string, string> = {
    name: "name",
    title: "title",
    url: "address",
    host: "host name",
    port: "port",
    slug: "address",
    config: "settings",
    intervalSec: "time between checks",
    retries: "number of retries",
    retryIntervalSec: "time between retries",
    timeoutMs: "timeout",
    resendMinutes: "time between reminders",
    acceptedStatus: "list of accepted status codes",
    method: "request method",
    headers: "headers",
    body: "request body",
    keyword: "keyword",
    jsonPath: "JSON path",
    jsonExpected: "expected value",
    dnsServer: "resolver",
    description: "description",
    tags: "tags",
    group: "group name",
    groups: "groups",
    footer: "footer",
    customCss: "custom CSS",
    startsAt: "start",
    endsAt: "end",
    startTime: "start time",
    durationMin: "duration",
    timezone: "time zone",
    monthDays: "days of the month",
    weekdays: "weekdays",
    activeFrom: "first day",
    activeUntil: "last day",
};

/** Checks the input with the schema of the action itself. Only the name of the field is told: its value may be a secret. */
const schemaProblem = (action: { config: { input?: unknown } }, input: unknown) => {
    const schema = Schema.toStandardSchemaV1(action.config.input as Schema.Decoder<unknown>);
    const result = schema["~standard"].validate(input);
    if (result instanceof Promise || !result.issues) return null;
    const path = (result.issues[0]?.path ?? []).map((step) =>
        String(typeof step === "object" ? step.key : step),
    );
    // The one limit of a list of monitors.
    if (path.at(-1) === "monitorIds")
        return `${path[0] === "groups" ? "one of its groups" : "it"} has more than 100 monitors`;
    if (path.length === 1 && path[0] === "groups") return "it has more than 50 groups";
    if (path[0] === "acceptedStatus") return "its list of accepted status codes is too long";
    const label = LABELS[path[0] ?? ""];
    if (!label) return "one of its settings is not one that Wakebird can use";
    const value = isObject(input) ? input[path[0]!] : undefined;
    return typeof value === "string" && value.length > 40
        ? `its ${label} is too long`
        : `its ${label} is not one that Wakebird can use`;
};

const PUBLIC = "1.1.1.1";
/** A name is not looked up for a preview. One that leads to a private address is refused by the import itself. */
const withoutLookups = (net: Net): Net => ({
    resolve: async () => [PUBLIC],
    allowed: (address) => address === PUBLIC || net.allowed(address),
});

async function problemOf(net: Net, m: PlanMonitor): Promise<string | null> {
    try {
        const input = monitorInput(m);
        return (
            schemaProblem(monitor.create, input) ??
            (await monitorProblem(net, {
                type: "http",
                url: "",
                host: "",
                port: 0,
                ...input,
            } as Parameters<typeof monitorProblem>[1]))
        );
    } catch (cause) {
        if (!(cause instanceof ApiError)) throw cause;
        return "its address is missing, or not one Wakebird can check";
    }
}

/** A page that visitors can open. `ref` is the one it had in the file, if it was there. */
type Shown = { ref: string | undefined; ids: ReadonlySet<string> };
/**
 * Wakebird shows a window on every page that has one of its monitors, or on none. So one comes along as private, unless
 * a page showed it, and so did each page with its monitors. A page can also be made later.
 */
const unexposed = (pages: readonly Shown[]) => {
    const refs = new Set(pages.map((p) => p.ref));
    const refsWith = new Map<string, (string | undefined)[]>();
    for (const { ref, ids } of pages)
        for (const id of ids) {
            const list = refsWith.get(id);
            if (list) list.push(ref);
            else refsWith.set(id, [ref]);
        }
    return <W extends PlanWindow>(w: W, ids: readonly string[]): W => {
        const showed = new Set<string | undefined>(w.shownOn);
        const isPublic =
            [...showed].some((ref) => refs.has(ref)) &&
            ids.every((id) => (refsWith.get(id) ?? []).every((ref) => showed.has(ref)));
        return isPublic ? w : { ...w, showOnStatusPages: false };
    };
};
const refsOf = (p: PlanPage) => p.groups.flatMap((g) => g.monitorRefs);

type PageRow = Pick<
    typeof statusPages.$inferSelect,
    "id" | "title" | "slug" | "groups" | "passwordHash"
>;
const idsOn = (row: PageRow) => row.groups.flatMap((g) => g.monitorIds);
/** Whether an earlier import made the page that is there from this one. */
const isMadeFrom = (p: PlanPage, row: PageRow, madeOf: (ref: string) => readonly string[]) => {
    if (p.title !== row.title) return false;
    if (p.slug === row.slug) return true;
    // Its address was taken, so it got one from its title. A person can have made such a page too, so it may show
    // nothing that this one does not.
    const own = new Set(refsOf(p).flatMap(madeOf));
    const ids = idsOn(row);
    return isSlugFor(row.slug, p.title) && ids.length > 0 && ids.every((id) => own.has(id));
};

const silentNote = (list: readonly PlanMonitor[], channels: Plan["channels"]) => {
    const refs = new Set(channels.map((c) => c.ref));
    const silent = list.filter(
        (m) => m.channelRefs.length > 0 && !m.channelRefs.some((ref) => refs.has(ref)),
    );
    return silent.length === 0
        ? null
        : `None of their notification channels can be imported, so these monitors alert nobody until you add one: ${counted(silent.map((m) => labelOf(m.spec)))}`;
};

/** Moves everything that creating would refuse to what is left out, and makes a window private that was not public. */
export async function checkPlan(plan: Plan, realNet: Net): Promise<Plan> {
    const net = withoutLookups(realNet);
    const skipped = [...plan.skipped];
    const keep = <A>(
        kind: Plan["skipped"][number]["kind"],
        name: string,
        problem: string | null,
        item: A,
    ) => {
        if (problem === null) return [item];
        skipped.push({ kind, name, reason: problem });
        return [];
    };

    const channels = [];
    for (const c of plan.channels) {
        const made = await channelConfig(net, c.kind, c.config);
        const { name, kind, config, sendOnRecovery } = c;
        const problem =
            made.problem ?? schemaProblem(channel.create, { name, kind, config, sendOnRecovery });
        channels.push(...keep("channel", name, problem, c));
    }
    const checked: PlanMonitor[] = [];
    for (const m of plan.monitors)
        checked.push(...keep("monitor", labelOf(m.spec), await problemOf(net, m), m));

    const known = new Set(checked.map((m) => m.ref));
    const inPlan = (refs: readonly string[]) => refs.filter((ref) => known.has(ref));
    const pages = plan.statusPages.flatMap((p) => {
        const groups = p.groups
            .map((g) => ({ ...g, monitorRefs: inPlan(g.monitorRefs) }))
            .filter((g) => g.monitorRefs.length > 0);
        const page = { ...p, groups };
        const input = { ...pageInput(page, (refs) => [...refs]), slug: p.slug ?? "status" };
        return keep(
            "page",
            p.title,
            p.groups.length > 0 && groups.length === 0
                ? NO_MONITORS
                : schemaProblem(statusPage.create, input),
            page,
        );
    });
    const asPublic = unexposed(pages.map((p) => ({ ref: p.ref, ids: new Set(refsOf(p)) })));
    const windows = plan.maintenance.flatMap((w) => {
        const window = { ...w, monitorRefs: inPlan(w.monitorRefs) };
        const input = windowInput(window, window.monitorRefs);
        const problem =
            window.monitorRefs.length === 0
                ? NO_MONITORS
                : (schemaProblem(maintenanceResource.create, input) ??
                  windowProblem(input as unknown as Window));
        return keep(
            "window",
            w.title,
            problem === null || w.active ? problem : SWITCHED_OFF,
            asPublic(window, window.monitorRefs),
        );
    });

    const silent = silentNote(checked, channels);
    return {
        ...plan,
        channels,
        monitors: checked,
        statusPages: pages,
        maintenance: windows,
        history: plan.history.filter((d) => known.has(d.monitorRef)),
        warnings: silent ? [silent, ...plan.warnings] : plan.warnings,
        skipped,
    };
}

const isCalled = (type: MonitorType) => MONITOR_KINDS[type].address === "secret";
/**
 * Which monitors of the plan are there already: `own` are those that this import made before it was stopped, by ref, and
 * the others are compared. One that is called has a new address each time, so it is always new.
 */
export async function existingMonitors(
    db: any,
    orgId: string,
    plan: ReadyPlan,
): Promise<Matches<MonitorRow> & { rows: readonly MonitorRow[]; own: Map<string, MonitorRow> }> {
    const rows: MonitorRow[] = await db
        .select()
        .from(monitors)
        .where(eq(monitors.orgId, orgId))
        .orderBy(monitors.createdAt, monitors.id);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const own = new Map(
        plan.monitors.flatMap((m) => {
            const row = byId.get(m.id);
            return row ? [[m.ref, row] as const] : [];
        }),
    );
    const planned = new Set(plan.monitors.map((m) => m.id));
    const wanted = plan.monitors
        .filter((m) => !byId.has(m.id))
        .map((m) => ({ ref: m.ref, fields: monitorInput(m) as Record<string, unknown> }))
        .filter(({ fields }) => !isCalled((fields.type ?? "http") as MonitorType));
    const others = rows.filter((row) => !planned.has(row.id));
    return { ...matchMonitors(others, wanted), rows, own };
}

/** What the matching could not be sure of, by name. Only the names of settings are told: a value may be a secret. */
const doubts = (plan: Plan, { same, similar }: Matches<MonitorRow>): string[] => {
    const titles = new Map<string, string[]>();
    for (const w of plan.maintenance)
        for (const ref of w.monitorRefs) {
            const list = titles.get(ref);
            if (list) list.push(w.title);
            else titles.set(ref, [w.title]);
        }
    const windowsOf = (ref: string) => {
        const list = titles.get(ref);
        if (!list) return "";
        const more = list.length > 5 ? ` and ${list.length - 5} more` : "";
        return `; maintenance: ${list.slice(0, 5).join(", ")}${more}`;
    };
    const changed = plan.monitors.flatMap(({ ref, spec }) => {
        const found = same.get(ref);
        if (!found?.differs.length) return [];
        return [`${labelOf(spec)} (${found.differs.join(", ")}${windowsOf(ref)})`];
    });
    const hasWindow = [...same].some(([ref, { differs }]) => differs.length > 0 && titles.has(ref));
    const alike = plan.monitors.flatMap(({ ref, spec }) => {
        const row = similar.get(ref);
        return row ? [`${labelOf(spec)} (like ${labelOf(row)})`] : [];
    });
    return [
        ...(changed.length > 0
            ? [
                  `Already there with other settings, so these are not created and their settings are not changed. ${hasWindow ? "A maintenance window named here is put on the one that is there, and holds back its alerts while it runs. " : ""}Compare them with your file, and add a monitor by hand if yours is another one: ${counted(changed)}`,
              ]
            : []),
        ...(alike.length > 0
            ? [
                  `New, though a monitor that is already there looks like it. Delete one of the two if they are the same: ${counted(alike)}`,
              ]
            : []),
    ];
};

const ALERTS_DURING =
    "Your monitors will alert during this maintenance. Add a window yourself, or pause the monitors for that time";
const NOT_SHOWN =
    "Wakebird shows a maintenance window on every status page with one of its monitors, or on none. These were not public on all of them, or not public at all, so they come with Show on status pages off: your monitors stay quiet, and no visitor sees the title or the times, also not where they were public before. You can switch it on in Maintenance";

/** What only the team's own data can tell: which monitors are there already, and what visitors would newly see. */
export async function comparePlan(db: any, orgId: string, plan: ReadyPlan): Promise<ReadyPlan> {
    const matches = await existingMonitors(db, orgId, plan);
    const existing = new Map(matches.same);
    for (const [ref, row] of matches.own) existing.set(ref, { row, differs: [] });
    const skipped = [...plan.skipped];
    const notes: string[] = [];
    let { statusPages: pages, maintenance: windows, warnings } = plan;
    if (matches.rows.length > 0) {
        const now = Date.now();
        const specOf = new Map(plan.monitors.map((m) => [m.ref, m.spec]));
        const idOf = (ref: string) => existing.get(ref)?.row.id ?? ref;
        const called = Map.groupBy(
            matches.rows.filter((row) => isCalled(row.type)),
            (row) => `${row.type} ${row.name}`,
        );
        /** What an earlier import can have made of it. One that is called is made again each time. */
        const madeOf = (ref: string): readonly string[] => {
            const found = existing.get(ref);
            const { type, name } = specOf.get(ref) ?? {};
            const earlier = (called.get(`${type} ${name}`) ?? []).map((row) => row.id);
            return found ? [found.row.id, ...earlier] : earlier;
        };
        const running: (typeof maintenance.$inferSelect)[] = (
            await db.select().from(maintenance).where(eq(maintenance.orgId, orgId))
        ).filter(
            (w: typeof maintenance.$inferSelect) =>
                w.showOnStatusPages && currentOrNext(w, now) !== null,
        );
        const windowsOf = new Map<string, Set<string>>();
        for (const w of running)
            for (const id of w.monitorIds)
                windowsOf.set(id, (windowsOf.get(id) ?? new Set()).add(w.title));

        const shownThere = new Map<string, Set<string>>();
        for (const w of plan.maintenance)
            for (const ref of w.shownOn ?? [])
                shownThere.set(ref, (shownThere.get(ref) ?? new Set()).add(w.title));
        const there: PageRow[] = await db
            .select({
                id: statusPages.id,
                title: statusPages.title,
                slug: statusPages.slug,
                groups: statusPages.groups,
                passwordHash: statusPages.passwordHash,
            })
            .from(statusPages)
            .where(eq(statusPages.orgId, orgId));
        const byId = new Map(there.map((row) => [row.id, row]));
        pages = pages.flatMap((p) => {
            const known = shownThere.get(p.ref ?? "");
            /** Visitors of the page that an earlier import made see its name and its maintenance already. */
            const seen = new Set(
                there
                    .filter((row) => !row.passwordHash && isMadeFrom(p, row, madeOf))
                    .flatMap(idsOn),
            );
            const isFit = (ref: string) => {
                const found = existing.get(ref);
                if (!found) return true;
                const { row } = found;
                if (seen.has(row.id)) return true;
                const spec = specOf.get(ref)!;
                const isOther = row.name !== (spec.name ?? "Monitor").slice(0, 100);
                const titles = [...(windowsOf.get(row.id) ?? [])];
                if (!isOther && titles.every((title) => known?.has(title))) return true;
                skipped.push({
                    kind: "line",
                    name: `${labelOf(spec)} (${p.title})`,
                    reason: `visitors would see ${isOther ? "the name of another monitor, which is already there" : "maintenance of the monitor that is already there"}. Add it to the page yourself if they may`,
                });
                return false;
            };
            const made = byId.get(p.id);
            if (made) {
                // Made before the import was stopped. It only says again which lines it left out.
                const shown = new Set(idsOn(made));
                refsOf(p)
                    .filter((ref) => !shown.has(idOf(ref)))
                    .forEach(isFit);
                return [p];
            }
            const groups = p.groups
                .map((g) => ({ ...g, monitorRefs: g.monitorRefs.filter(isFit) }))
                .filter((g) => g.monitorRefs.length > 0);
            if (groups.length > 0 || p.groups.length === 0) return [{ ...p, groups }];
            skipped.push({ kind: "page", name: p.title, reason: "none of its lines can be shown" });
            return [];
        });

        const asPublic = unexposed([
            ...pages.map((p) => ({
                ref: p.ref,
                ids: new Set(refsOf(p).map(idOf)),
            })),
            ...there.map((row) => ({
                ref: plan.statusPages.find((p) => p.id === row.id || isMadeFrom(p, row, madeOf))
                    ?.ref,
                ids: new Set(idsOn(row)),
            })),
        ]);
        windows = windows.map((w) => asPublic(w, w.monitorRefs.map(idOf)));

        const fresh = plan.monitors.filter((m) => !matches.same.has(m.ref));
        const names = counted(fresh.map((m) => labelOf(m.spec))) || "none";
        const count = [...matches.same.values()].filter((found) => !found.differs.length).length;
        const kept =
            count === 0
                ? "None of these monitors is already there with the same settings."
                : count === 1
                  ? "1 of these monitors is already there and is kept."
                  : `${count} of these monitors are already there and are kept.`;
        // On the next press of an import that was stopped, only its own can be there.
        const hasOthers = matches.rows.length > matches.own.size;
        if (hasOthers)
            notes.push(
                `${kept} New: ${names}. Push monitors, status pages and maintenance windows are always created again, so delete the copies you do not need.`,
            );
        // A monitor that is kept has its own channels.
        const before = silentNote(plan.monitors, plan.channels);
        const after = silentNote(fresh, plan.channels);
        warnings = warnings.flatMap((w) => (w === before ? (after ?? []) : [w]));
    }
    notes.push(...doubts({ ...plan, maintenance: windows }, matches));
    const hidden = windows.filter((w) => w.showOnStatusPages === false);
    if (hidden.length > 0) notes.push(`${NOT_SHOWN}: ${counted(hidden.map((w) => w.title))}`);
    const missed = skipped.filter((s) => s.kind === "window" && !NEVER_RUNS.has(s.reason));
    if (missed.length > 0) notes.push(`${ALERTS_DURING}: ${counted(missed.map((s) => s.name))}`);
    return {
        ...plan,
        statusPages: pages,
        maintenance: windows,
        skipped,
        warnings: [...notes, ...warnings],
    };
}
