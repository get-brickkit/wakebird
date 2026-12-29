import "./reflect";
import * as Brick from "@brickkit/core";
import { sql } from "drizzle-orm";
import { Effect, Layer, Redacted } from "effect";
import { existsSync } from "node:fs";
import { join } from "node:path";
import "../_brick/services.gen";
import { appLayer } from "./app-layer";
import { agentsSignIn } from "./auth";
import { bootstrapAdmin, issueSetupLink } from "./bootstrap";
import { clientIp } from "./client-ip";
import { mountEndpoints, staticDirFromEnv } from "./endpoints";
import { endLeftClaims } from "./left-claims";
import { migrate } from "./migrate";
import { ignoredDatabase } from "./pg";
import { isDatabaseGone, refuseWhileGone, watchDatabase } from "./outage";
import { scheduleClock } from "./schedule-clock";
import { installTroubleLog } from "./trouble-log";
import { runWorker } from "./worker";
import { Auth, Db, Settings } from "./services/uptime/context";
import { cache, database, databaseUrl, tls, uptime } from "./services/uptime/uptime.service";
import { checkProvider } from "./sso";

// A location runs from the same image and stops here: no database, no open port. It never returns.
if (process.env.WAKEBIRD_ROLE === "worker") await runWorker();

// The image sets the folder. `brick start` in a checkout uses ./drizzle. `brick dev` and the code generators
// also import this file, and must not migrate.
const migrations =
    process.env.UPTIME_MIGRATIONS_DIR ??
    (process.argv[2] === "start" && existsSync("drizzle") ? "drizzle" : undefined);
if (migrations) {
    // As the first process of a container, one without a listener ignores a signal, and Brick listens only once it
    // serves. Migrations are one transaction, and the claims one statement, so nothing is left half done.
    let starting = true;
    for (const signal of ["SIGINT", "SIGTERM"] as const)
        process.on(signal, () => {
            if (starting || process.listenerCount(signal) === 1) process.exit(0);
        });
    const address = Redacted.value(await Effect.runPromise(databaseUrl));
    for (const warning of [tls.warning, ignoredDatabase(address)])
        if (warning) console.warn(warning);
    await migrate(address, migrations, tls.ssl);
    await endLeftClaims(address, tls.ssl).catch((error) =>
        console.warn("[uptime] Could not look for work that a killed server left:", error),
    );
    starting = false;
}

/** Docker kills a container 10 seconds after it asks it to stop. */
const STOP_LIMIT_MS = 8_000;
const live = appLayer();

const firstUser = Layer.effectDiscard(
    Effect.gen(function* () {
        const { edition, baseURL, sso } = yield* Settings;
        void checkProvider(sso);
        if (edition !== "self-hosted") return;
        const auth = yield* Auth;
        const db = yield* Db;
        yield* Effect.promise(() =>
            bootstrapAdmin(auth, db)
                .then((made) => (made === "created" ? undefined : issueSetupLink(db, baseURL)))
                .catch((error) =>
                    console.error("[uptime] Could not set up the first account:", error),
                ),
        );
    }),
);

const noPages = Layer.effectDiscard(
    Effect.sync(() => {
        const dir = staticDirFromEnv();
        if (!dir || !existsSync(join(dir, "index.html")))
            console.warn(
                "[uptime] This port serves no web pages, only the API: run `bun run build`, or set UPTIME_STATIC_DIR. In development, `bun run dev` serves them on :5179.",
            );
    }),
);

const plainHttp = Layer.effectDiscard(
    Effect.gen(function* () {
        const { baseURL } = yield* Settings;
        if (!agentsSignIn(baseURL))
            console.warn(
                `[uptime] BASE_URL is ${new URL(baseURL).origin}, without https. Passkeys and signing in from an agent (MCP) are off, and passwords cross the network unencrypted. The rest works, MCP with an API key too.`,
            );
    }),
);

/** Checks, alerts and mails end by themselves. This is for a backup, or a database that does not answer. */
const lastResort = Brick.background(
    "stop",
    Effect.never.pipe(
        Effect.ensuring(
            Effect.sync(
                () =>
                    void setTimeout(() => {
                        console.warn(
                            "[uptime] Stopped before all work had ended. The next start goes on with it.",
                        );
                        process.exit(0);
                    }, STOP_LIMIT_MS).unref(),
            ),
        ),
    ),
);

const stranded = scheduleClock(() => app.events!.schedules!);

const troubles = installTroubleLog(isDatabaseGone);
const outages = watchDatabase(
    Effect.gen(function* () {
        const own = yield* Db;
        // Brick opens its pool with the app, and not in this layer.
        const brick = yield* Effect.promise(() => app.runPromise(database.Database));
        return [own.ping, brick.execute(sql`select 1`)];
    }),
    { url: databaseUrl, ssl: tls.ssl },
    troubles.failed,
);

const app: Brick.App = Brick.App({
    services: [uptime],
    storage: cache,
    clientIp,
    plugins: [refuseWhileGone()],
    layer: Layer.provideMerge(
        // `lastResort` last: it ends first, so its limit covers the end of all the others.
        Layer.mergeAll(firstUser, noPages, plainHttp, stranded, outages, lastResort),
        live,
    ),
    config: { databaseUrl },
    events: { dispatch: { intervalMs: 500 } },
    requestLogging: false,
    docs: false,
});
mountEndpoints(app);

export default app;
