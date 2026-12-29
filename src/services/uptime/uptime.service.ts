import * as Brick from "@brickkit/core";
import { APIError } from "better-auth/api";
import { asc, eq } from "drizzle-orm";
import { Config, Effect, Redacted } from "effect";
import { uptimeEvents } from "../../events";
import { pickOrg } from "../../logic";
import { Mailer, Notifier } from "../../notify";
import { DATABASE_GONE, DatabaseGone, isDatabaseGone } from "../../outage";
import { databaseTls } from "../../pg";
import { Probe } from "../../probe";
import { Actor, mcpCallers } from "./actor";
import {
    Auth,
    Checks,
    Db,
    Importer,
    Network,
    Pace,
    Queries,
    Reads,
    Settings,
    Smtp,
    Writes,
} from "./context";
import { member } from "./tables/member.table";
import { user } from "./tables/user.table";
import { session } from "./tables/session.table";
import { account } from "./tables/account.table";
import { verification } from "./tables/verification.table";
import { passkey } from "./tables/passkey.table";
import { organization } from "./tables/organization.table";
import { invitation } from "./tables/invitation.table";
import { apikey } from "./tables/apikey.table";
import { jwks } from "./tables/jwks.table";
import { oauthClient } from "./tables/oauth-client.table";
import { oauthResource } from "./tables/oauth-resource.table";
import { oauthClientResource } from "./tables/oauth-client-resource.table";
import { oauthRefreshToken } from "./tables/oauth-refresh-token.table";
import { oauthAccessToken } from "./tables/oauth-access-token.table";
import { oauthConsent } from "./tables/oauth-consent.table";
import { oauthClientAssertion } from "./tables/oauth-client-assertion.table";
import { monitors } from "./resources/monitor/monitors.table";
import { checks } from "./tables/checks.table";
import { locations } from "./tables/locations.table";
import { locationChecks } from "./tables/location-checks.table";
import { dailyStats } from "./tables/daily-stats.table";
import { monitorAlerts } from "./tables/monitor-alerts.table";
import { incidents } from "./resources/incident/incidents.table";
import { channels } from "./resources/channel/channels.table";
import { notificationLog } from "./tables/notification-log.table";
import { statusPages } from "./resources/status-page/status-pages.table";
import { statusPosts } from "./resources/status-post/status-posts.table";
import { statusSubscribers } from "./tables/status-subscribers.table";
import { maintenance } from "./resources/maintenance/maintenance.table";
import { instanceSettings } from "./tables/instance-settings.table";
import { outbox } from "./tables/outbox.table";
import { schedules } from "./tables/schedules.table";
import { setupLink } from "./tables/setup-link.table";

export const cache = Brick.Storage({
    driver: process.env.REDIS_URL ? Brick.redis() : Brick.memory(),
});

const LOCAL_DATABASE = "postgresql://localhost:5432/uptime_kit";

export const databaseUrl = Config.Redacted("DATABASE_URL").pipe(
    Config.withDefault(Redacted.make(LOCAL_DATABASE)),
);

export const tls = await databaseTls(process.env.DATABASE_URL || LOCAL_DATABASE);

export const database = Brick.Database("uptime", {
    postgres: databaseUrl,
    ssl: tls.ssl,
    max: 10,
    tables: {
        user,
        session,
        account,
        verification,
        passkey,
        organization,
        member,
        invitation,
        apikey,
        jwks,
        oauthClient,
        oauthResource,
        oauthClientResource,
        oauthRefreshToken,
        oauthAccessToken,
        oauthConsent,
        oauthClientAssertion,
        monitors,
        checks,
        locations,
        locationChecks,
        dailyStats,
        monitorAlerts,
        incidents,
        channels,
        notificationLog,
        statusPages,
        statusPosts,
        statusSubscribers,
        maintenance,
        instanceSettings,
        outbox,
        schedules,
        setupLink,
    },
});

const gone = (cause: unknown) => {
    if (!isDatabaseGone()) console.error("[uptime] Could not look up who is signed in:", cause);
    return new DatabaseGone({ message: DATABASE_GONE });
};

const Signed = Brick.Middleware({
    provides: Actor,
    error: [DatabaseGone],
    resolve: function* ({ request }) {
        const named = mcpCallers.get(request);
        if (named) return named;
        const auth = yield* Auth;
        const db = yield* Db;
        // Not being able to look is not being signed out: the page would show the sign-in form.
        const found = yield* Effect.tryPromise({
            try: () =>
                auth.api.getSession({ headers: request.headers }).catch((cause) => {
                    if (cause instanceof APIError && cause.statusCode < 500) return null;
                    throw cause;
                }),
            catch: gone,
        });
        if (!found) return yield* new Brick.Unauthorized({ message: "Sign in first" });
        const memberships = yield* Effect.tryPromise({
            try: (): Promise<{ orgId: string; role: string }[]> =>
                db
                    .select({ orgId: member.organizationId, role: member.role })
                    .from(member)
                    .where(eq(member.userId, found.user.id))
                    .orderBy(asc(member.createdAt)),
            catch: gone,
        });
        const current = pickOrg(memberships, found.session.activeOrganizationId);
        if (!current) return yield* new Brick.Forbidden({ message: "Join or create a team first" });
        return { user: { id: found.user.id }, org: { id: current.orgId, role: current.role } };
    },
    identity: (caller) => ({ id: caller.user.id }),
});

export const uptime = Brick.Service("uptime", {
    database,
    events: uptimeEvents,
    middleware: [Signed],
    uses: [
        Db,
        Auth,
        Settings,
        Network,
        Smtp,
        Queries,
        Checks,
        Importer,
        Reads,
        Writes,
        Probe,
        Notifier,
        Mailer,
        Pace,
    ],
});
