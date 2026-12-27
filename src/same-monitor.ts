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
/** Any other path is another address, also with one more slash or a capital. */
const addressOf = (url: unknown) => {
    const text = String(url ?? "").trim();
    return URL.canParse(text) ? new URL(text).href : text;
};
const targetOf = (fields: Fields) => [
    typeOf(fields),
    addressOf(fields.url),
    String(fields.host ?? "")
        .trim()
        .toLowerCase(),
    fields.port ?? 0,
];
const wordsOf = (value: unknown) =>
    String(value ?? "")
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase();
const nameOf = (fields: Fields) => wordsOf(fields.name);
const groupOf = (fields: Fields) => wordsOf(fields.group);
const checkWithout =
    (left: (type: MonitorType, name: keyof MonitorRow) => boolean) => (f: Fields) => [
        ...targetOf(f),
        ...comparedOf[typeOf(f)]
            .filter(([name]) => !left(typeOf(f), name))
            .map(([name]) => valueOf(f, name)),
    ];
const checkOf = checkWithout(() => false);
/**
 * Up to 0.2.3 a certificate monitor accepted any certificate, and the update wrote that down. So one from an import
 * before it differs from its file in this, and is still the same monitor.
 */
const checkBefore = checkWithout((type, name) => type === "cert" && name === "ignoreTls");
/** What is asked, and not what the answer should be. Another question is another monitor, whatever its name is. */
const QUESTION: readonly (keyof MonitorRow)[] = ["dnsType", "dnsServer", "method", "body"];
const questionOf = (fields: Fields) => [
    ...targetOf(fields),
    ...comparedOf[typeOf(fields)]
        .filter(([name]) => QUESTION.includes(name))
        .map(([name]) => valueOf(fields, name)),
];

type Sign = (fields: Fields) => unknown[];
/** From the surest sign to the weakest. `checkBefore` and the last one leave a doubt, which `differs` puts into words. */
const SAME: Sign[] = [
    (f) => [nameOf(f), groupOf(f), ...checkOf(f)],
    (f) => [nameOf(f), groupOf(f), ...checkBefore(f)],
    (f) => [nameOf(f), ...checkOf(f)],
    (f) => [nameOf(f), ...checkBefore(f)],
    checkOf,
    checkBefore,
    // A person changed what answer it expects.
    (f) => [nameOf(f), groupOf(f), ...questionOf(f)],
];
/** Not enough to leave a monitor out: a copy that is named does less harm than a monitor that is missing. */
const SIMILAR: Sign[] = [
    (f) => [nameOf(f), ...targetOf(f)],
    targetOf,
    (f) => [nameOf(f), groupOf(f), typeOf(f)],
    (f) => [nameOf(f), typeOf(f)],
];

const differences = (a: Fields, b: Fields): string[] => [
    ...new Set(
        comparedOf[typeOf(a)].flatMap(([name, label]) =>
            JSON.stringify(valueOf(a, name)) === JSON.stringify(valueOf(b, name)) ? [] : [label],
        ),
    ),
];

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
    for (const sign of SAME) {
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
    for (const sign of SIMILAR) {
        const byKey = new Map(free.map((row) => [JSON.stringify(sign(row)), row]));
        for (const { ref, fields } of open) {
            const row = byKey.get(JSON.stringify(sign(fields)));
            if (row && !similar.has(ref)) similar.set(ref, row);
        }
    }
    return { same, similar };
}

/** Of the monitors of the address, the one that checks just this, or any: one that a person changed is still theirs. */
export const forAddress = <Row extends Fields>(rows: readonly Row[], fields: Fields) => {
    const keyOf = (sign: Sign, f: Fields) => JSON.stringify(sign(f));
    const there = rows.filter((row) => keyOf(targetOf, row) === keyOf(targetOf, fields));
    return there.find((row) => keyOf(checkOf, row) === keyOf(checkOf, fields)) ?? there[0];
};
