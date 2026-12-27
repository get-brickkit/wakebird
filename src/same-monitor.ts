import { MONITOR_KINDS, type MonitorSetting, type MonitorType } from "../web/shared/monitor-types";
import { monitors } from "./schema";

/**
 * When two monitors are the same one: they ask the same address the same question, and expect the same answer. Names,
 * intervals, retries, timeouts, locations, groups and channels do not count.
 */
export type MonitorRow = typeof monitors.$inferSelect;
export type Fields = Record<string, unknown>;

/** What each setting of a type changes about its check, in words for the person who compares two monitors. */
const COMPARED: Record<MonitorSetting, Partial<Record<keyof MonitorRow, string>>> = {
    request: {
        method: "request method",
        headers: "headers",
        body: "request body",
        acceptedStatus: "accepted status codes",
        followRedirects: "following redirects",
    },
    keyword: { keyword: "keyword", keywordMode: "keyword" },
    json: { jsonPath: "JSON value", jsonOp: "JSON value", jsonExpected: "JSON value" },
    ignoreTls: { ignoreTls: "accepting any certificate" },
    maxResponse: { maxResponseMs: "slowest answer" },
    dnsRecord: { dnsType: "record type", dnsServer: "resolver" },
    certWarn: { certWarnDays: "days before the certificate expires" },
    statusPage: { components: "components", degradedIsDown: "slow counts as down" },
};
/** Says nothing while the other setting is empty. */
const NEEDS: Partial<Record<keyof MonitorRow, keyof MonitorRow>> = {
    keywordMode: "keyword",
    jsonOp: "jsonPath",
    jsonExpected: "jsonPath",
};

const comparedOf = Object.fromEntries(
    Object.entries(MONITOR_KINDS).map(([type, { source, settings }]) => [
        type,
        Object.entries({
            ...Object.assign({}, ...settings.map((setting) => COMPARED[setting])),
            ...(source === "probe" ? { invert: "expecting it to be down" } : {}),
        }) as [keyof MonitorRow, string][],
    ]),
) as Record<MonitorType, [keyof MonitorRow, string][]>;

const typeOf = (fields: Fields) => (fields.type ?? "http") as MonitorType;
/** What is not given is what the table fills in. */
const valueOf = (fields: Fields, name: keyof MonitorRow) => {
    const needed = NEEDS[name];
    if (needed && !fields[needed]) return "";
    const value = fields[name] ?? monitors[name].default ?? [];
    return name === "headers"
        ? (value as { name: string; value: string }[]).map((h) => [h.name, h.value])
        : value;
};
const targetOf = (fields: Fields) => [
    typeOf(fields),
    fields.url ?? "",
    fields.host ?? "",
    fields.port ?? 0,
];
const checkOf = (fields: Fields) => [
    ...targetOf(fields),
    ...comparedOf[typeOf(fields)].map(([name]) => valueOf(fields, name)),
];
/** The kind of question: another record type, or a keyword where there was none, is hardly the work of a small edit. */
const questionOf = (fields: Fields) => [
    ...targetOf(fields),
    ...comparedOf[typeOf(fields)].flatMap(([name]) =>
        ["dnsType", "method", "keywordMode", "invert"].includes(name)
            ? [valueOf(fields, name)]
            : name === "jsonPath"
              ? [Boolean(fields.jsonPath)]
              : [],
    ),
];
const hostOf = (fields: Fields) => {
    const url = String(fields.url ?? "");
    return fields.host || (URL.canParse(url) ? new URL(url).hostname : url);
};

/** From the surest sign to the weakest. All but the first two leave a doubt, which `differs` puts into words. */
const SIGNS: ((fields: Fields) => unknown[])[] = [
    (f) => [f.name, ...checkOf(f)],
    checkOf,
    (f) => [f.name, ...questionOf(f)],
    (f) => [f.name, ...targetOf(f)],
    questionOf,
    // Its address was edited.
    (f) => [f.name, typeOf(f), hostOf(f)],
];

const differences = (a: Fields, b: Fields): string[] => {
    const isSame = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
    const changed = comparedOf[typeOf(a)].flatMap(([name, label]) =>
        isSame(valueOf(a, name), valueOf(b, name)) ? [] : [label],
    );
    return [...new Set([...(isSame(targetOf(a), targetOf(b)) ? [] : ["address"]), ...changed])];
};

export type Same<Row> = { row: Row; differs: string[] };
export type Matches<Row> = {
    /** By `ref`: the monitor it is taken for, and what is not the same about the two. */
    same: Map<string, Same<Row>>;
    /** By `ref`, for the others: a monitor that nothing was taken for, and that has its address or its name. */
    similar: Map<string, Row>;
};

/** Finds which monitors are there already. Each one that is there is taken for one at most. */
export function matchMonitors<Row extends Fields>(
    rows: readonly Row[],
    wanted: readonly { ref: string; fields: Fields }[],
): Matches<Row> {
    const same = new Map<string, Same<Row>>();
    let free = [...rows];
    let open = [...wanted];
    for (const sign of SIGNS) {
        const keyOf = (fields: Fields) => JSON.stringify(sign(fields));
        // The first one is taken first.
        const byKey = Map.groupBy(free.toReversed(), keyOf);
        const taken = new Set<Row>();
        open = open.filter(({ ref, fields }) => {
            const row = byKey.get(keyOf(fields))?.pop();
            if (!row) return true;
            taken.add(row);
            same.set(ref, { row, differs: differences(fields, row) });
            return false;
        });
        free = free.filter((row) => !taken.has(row));
    }
    const similar = new Map<string, Row>();
    for (const sign of [targetOf, (f: Fields) => [f.name, typeOf(f)]]) {
        const byKey = new Map(free.map((row) => [JSON.stringify(sign(row)), row]));
        for (const { ref, fields } of open) {
            const row = byKey.get(JSON.stringify(sign(fields)));
            if (row && !similar.has(ref)) similar.set(ref, row);
        }
    }
    return { same, similar };
}

/** Of the monitors of one address, the one that checks just this, or any: one that a person changed is still theirs. */
export const forAddress = <Row extends Fields>(rows: readonly Row[], fields: Fields) => {
    const wanted = JSON.stringify(checkOf(fields));
    return rows.find((row) => JSON.stringify(checkOf(row)) === wanted) ?? rows[0];
};
