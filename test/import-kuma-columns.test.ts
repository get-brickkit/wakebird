import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseKumaDb } from "../src/import-kuma";
import { previewOf } from "../src/import-plan";

/**
 * The databases of a real Uptime Kuma 1.23.17 and 2.5.13. Each server ran from its git tag, made its tables itself and
 * was filled through its own socket API, as its pages do. All of the data is made up. Only the password and the key for
 * sign-ins were written over afterwards. For a later version, do the same and add its file here.
 */
const FILES = ["kuma-1.23.db", "kuma-2.5.db"];
const read = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name));
const parse = (bytes: Uint8Array) => parseKumaDb(bytes, Date.parse("2026-12-29T00:00:00Z"));

/** Tables that are not looked at. `stat_hourly` and `stat_minutely` have the same days as `stat_daily`. */
const OTHER_TABLES =
    "api_key domain_expiry knex_migrations knex_migrations_lock monitor_tls_info notification_sent_history sqlite_sequence stat_hourly stat_minutely user".split(
        " ",
    );

/** Why a column changes nothing about what is imported, and nothing that a person has to be told. */
const IGNORED: Record<string, Record<string, string>> = {
    "Uptime Kuma's own records": {
        docker_host: "id user_id",
        group: "created_date",
        heartbeat: "id",
        incident: "id",
        maintenance: "last_start_date user_id",
        maintenance_status_page: "id",
        monitor: "created_date dns_last_result user_id weight",
        monitor_group: "id",
        monitor_maintenance: "id",
        monitor_notification: "id",
        monitor_tag: "id",
        notification: "user_id",
        proxy: "created_date id user_id",
        remote_browser: "id user_id",
        setting: "id type",
        status_page: "created_date modified_date",
        status_page_cname: "id",
        tag: "created_date",
    },
    "Uptime Kuma does not read it, or has the same in every row": {
        group: "active",
        monitor: "expected_tls_alert",
        notification: "active",
        proxy: "active",
    },
    "the whole thing is named as not copied": {
        docker_host: "docker_daemon docker_type",
        incident: "active content created_date last_updated_date pin style title",
        proxy: "auth default password protocol username",
        remote_browser: "url",
        status_page: "analytics_script_url analytics_type",
    },
    "single heartbeats never come along, only how many succeeded on a day and how fast": {
        heartbeat: "down_count duration end_time important msg response retries",
        stat_daily: "extras ping_max ping_min",
    },
    "made from the other columns, or for a cron window, which is left out by name": {
        maintenance: "cron duration",
    },
    "a push monitor gets a new address, and that is said": { monitor: "push_token" },
    "for a sign-in that is named as not copied": {
        monitor:
            "auth_domain auth_workstation oauth_audience oauth_auth_method oauth_client_id oauth_client_secret oauth_scopes oauth_token_url tls_ca tls_cert tls_key",
    },
    "about saved responses. Those of failed checks are saved unless a person says no": {
        monitor: "response_max_length save_error_response",
    },
    "whether ping looks up the name of the address": { monitor: "ping_numeric" },
    "for a type of monitor that is left out by name": {
        monitor: `database_connection_string database_query docker_container docker_host game gamedig_given_port_only
            gamedig_token grpc_body grpc_enable_tls grpc_metadata grpc_method grpc_protobuf grpc_service_name grpc_url
            kafka_producer_allow_auto_topic_creation kafka_producer_brokers kafka_producer_message
            kafka_producer_sasl_options kafka_producer_ssl kafka_producer_topic location manual_status mqtt_check_type
            mqtt_password mqtt_success_message mqtt_topic mqtt_username mqtt_websocket_path
            ntp_root_dispersion_threshold ntp_stratum_threshold ntp_time_offset_threshold protocol rabbitmq_nodes
            rabbitmq_password rabbitmq_username radius_called_station_id radius_calling_station_id radius_password
            radius_secret radius_username remote_browser screenshot_delay sftp_path smtp_security snmp_oid
            snmp_v3_username snmp_version ssh_auth_method ssh_passphrase ssh_password ssh_private_key ssh_username
            subtype system_service_name`,
    },
};

type Column = { table: string; column: string; isKey: number };
const columnsOf = (db: Database) =>
    db
        .query<Column, []>(
            `SELECT t.name AS "table", c.name AS "column", c.pk AS isKey
             FROM sqlite_master t, pragma_table_info(t.name) c WHERE t.type = 'table'`,
        )
        .all()
        .filter((c) => !OTHER_TABLES.includes(c.table));

/** What each row gets in turn, in SQL. The last one is another value for each, and turns an order around. */
const VALUES = [
    "NULL",
    "0",
    "1",
    "'x'",
    "'[]'",
    "'[7]'",
    "'2030-05-05 05:05'",
    "'05:05'",
    "-rowid",
];
const planAfter = (bytes: Uint8Array, change: string) => {
    const db = Database.deserialize(bytes);
    try {
        db.run(change);
        return JSON.stringify(parse(db.serialize()));
    } finally {
        db.close();
    }
};

describe("the database of a real Uptime Kuma", () => {
    it("has no column that is dropped without a word: each changes the plan or a warning, or is named here", () => {
        const unnoticed = new Set<string>();
        const noticed = new Set<string>();
        for (const name of FILES) {
            const bytes = read(name);
            const before = planAfter(bytes, "SELECT 1");
            const db = Database.deserialize(bytes);
            const columns = columnsOf(db);
            db.close();
            for (const { table, column, isKey } of columns) {
                const isNoticed = VALUES.some(
                    (value) =>
                        !(isKey && /N|'/.test(value)) &&
                        // Of a value that has to be unique, only one row gets it.
                        before !==
                            planAfter(
                                bytes,
                                `UPDATE OR IGNORE "${table}" SET "${column}" = ${value}`,
                            ),
                );
                (isNoticed ? noticed : unnoticed).add(`${table}.${column}`);
            }
        }
        const ignored = Object.values(IGNORED).flatMap((tables) =>
            Object.entries(tables).flatMap(([table, names]) =>
                names.split(/\s+/).map((name) => `${table}.${name}`),
            ),
        );
        expect([...unnoticed].filter((id) => !noticed.has(id)).sort()).toEqual(ignored.sort());
    }, 60_000);

    it("comes along with its monitors, page, windows and history, and names the rest", () => {
        for (const name of FILES) {
            const isNew = name === "kuma-2.5.db";
            const plan = parse(read(name));
            expect(plan.monitors.map(({ spec, paused }) => [spec.name, spec.type, paused])).toEqual(
                [
                    ["Website", "http", false],
                    ["Orders API", "http", false],
                    ["No error page", "http", false],
                    ["Queue length", "http", false],
                    ["Database", undefined, false],
                    ["Gateway", "ping", false],
                    ["Mail record", "dns", false],
                    ["Nightly backup", "push", false],
                    ["Partner", "http", false],
                    ["Old shop", "http", true],
                    ...(isNew
                        ? [
                              ["Live feed", "websocket", false],
                              ["Shop", "http", false],
                              ["Office router", "ping", false],
                          ]
                        : []),
                ],
            );
            expect(plan.skipped.map((s) => `${s.name}: ${s.reason}`)).toEqual([
                "Build container: docker monitors are not supported",
                ...(isNew ? ["Cron service: system-service monitors are not supported"] : []),
                "Every third day: repeating every several days is not supported",
                "By cron: cron maintenance is not supported",
            ]);
            expect(plan.channels.map((c) => c.kind)).toEqual(["slack", "email"]);
            expect(plan.statusPages.map((p) => [p.slug, p.domain, p.groups.length])).toEqual([
                ["main", "status.example.com", 1],
                ["team", undefined, 1],
            ]);
            expect(plan.maintenance.map((w) => [w.title, w.kind, w.timezone, w.active])).toEqual([
                ["Move to a new rack", "once", undefined, true],
                ["Weekly patches", "weekly", "Europe/Berlin", true],
                ["Nightly restart", "daily", "Europe/Berlin", true],
                ["Billing run", "monthly", "Europe/Berlin", true],
                ["By hand", "manual", undefined, false],
            ]);
            expect(new Date(plan.maintenance[0]!.startsAt!).toISOString()).toBe(
                "2037-03-01T16:30:00.000Z",
            );
            const { ref } = plan.monitors.find((m) => m.spec.type === "push")!;
            expect(plan.history.filter((d) => d.monitorRef === ref)).toEqual([
                { monitorRef: ref, day: "2026-12-28", total: 3, up: 2, latencySum: 60 },
            ]);
            // Each monitor has a row of its own for the one day.
            expect(plan.history.length).toBeGreaterThan(5);
            expect(previewOf(plan).counts.historyDays).toBe(1);
        }
    });
});
