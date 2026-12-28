import { afterEach, describe, expect, it } from "bun:test";
import { mcp } from "@better-auth/mcp";
import { Html } from "foldkit";
import { agentsSignIn, mcpResource } from "../src/auth";
import { emptyModel, SESSION, view, type ModelType } from "../web/app";

import { AppRoute } from "../web/route";
import { describeDatabase, prepareDatabase } from "./db";
import { expectStatus, open } from "./helpers";

const PLAIN = "http://192.168.1.50:4872";
const PASSWORD = "correct horse battery";
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const STREAM = { accept: "application/json, text/event-stream" };

describe("where an agent can sign in", () => {
    it("is where the plugin starts, for every kind of address", () => {
        const addresses = {
            "https://up.example.com": true,
            "https://192.168.1.50": true,
            "http://localhost:8080": true,
            "http://LOCALHOST": true,
            "http://app.localhost": true,
            "http://127.0.0.1:8080": true,
            "http://127.8.9.1": true,
            "http://[::1]:8080": true,
            [PLAIN]: false,
            "http://10.0.0.4": false,
            "http://0.0.0.0:8080": false,
            "http://[fd00::1]": false,
            "http://nas.local:8080": false,
            "http://localhost.example.com": false,
            "http://up.example.com": false,
        };
        for (const [address, works] of Object.entries(addresses)) {
            const start = () =>
                mcp({
                    loginPage: "/signin",
                    consentPage: "/oauth/consent",
                    resource: mcpResource(address),
                });
            if (works) expect(start).not.toThrow();
            else expect(start).toThrow("HTTPS");
            expect([address, agentsSignIn(address)]).toEqual([address, works]);
        }
    });
});

describeDatabase("a server on a plain http address", () => {
    it("signs people up, in and out, with a cookie that the browser sends back", async () => {
        const x = await open({ baseURL: PLAIN });
        const person = await x.signUp("ada@example.com");
        expect((await person.call("/api/auth/get-session")).user.email).toBe("ada@example.com");
        await x.addMonitor(person);
        await person.call("/api/auth/sign-out", {});
        expect(await person.call("/api/auth/get-session")).toBeNull();

        const response = await x.send("/api/auth/sign-in/email", "POST", {
            email: "ada@example.com",
            password: PASSWORD,
        });
        await expectStatus(response, 200);
        const cookies = response.headers.getSetCookie();
        expect(cookies.length).toBeGreaterThan(0);
        for (const cookie of cookies) {
            expect(cookie).not.toMatch(/;\s*secure/i);
            expect(cookie).toMatch(/;\s*httponly/i);
        }
        const again = await x.signIn("ada@example.com", PASSWORD);
        expect((await again.call("/api/auth/get-session")).user.email).toBe("ada@example.com");
    });

    it("still refuses another origin, the https one of the same host too", async () => {
        const x = await open({ baseURL: PLAIN });
        const person = await x.signUp();
        for (const origin of ["http://evil.example.com", PLAIN.replace("http:", "https:")])
            await expectStatus(
                await x.send("/api/auth/sign-out", "POST", {}, { cookie: person.cookie, origin }),
                403,
            );
    });

    it("says why an agent cannot sign in, and serves MCP and the REST API with a key", async () => {
        const x = await open({ baseURL: PLAIN });
        const person = await x.signUp();
        const none = await x.send("/mcp", "POST", LIST, STREAM);
        expect(none.status).toBe(401);
        expect(none.headers.get("www-authenticate")).not.toContain("resource_metadata");
        expect(await none.text()).toContain("needs https");
        await expectStatus(
            await x.send("/mcp", "POST", LIST, { ...STREAM, authorization: "Bearer a.b.c" }),
            401,
        );
        for (const path of [
            "oauth-protected-resource",
            "oauth-protected-resource/mcp",
            "oauth-authorization-server",
            "oauth-authorization-server/api/auth",
            "openid-configuration",
        ]) {
            const found = await x.send(`/.well-known/${path}`, "GET");
            expect(found.status).toBe(404);
            expect(await found.text()).toContain("needs https");
        }
        await expectStatus(await x.send("/api/auth/oauth2/register", "POST", {}), 404);
        await expectStatus(await person.raw("/api/auth/oauth2/public-client?client_id=x"), 404);
        expect(await (await x.send("/api/uptime/instance", "GET")).json()).toMatchObject({
            agentSignIn: false,
        });

        const { key } = await person.call<{ key: string }>("/api/auth/api-key/create", {
            name: "ci",
            organizationId: person.orgId,
        });
        const listed = await x.send("/mcp", "POST", LIST, { ...STREAM, "x-api-key": key });
        await expectStatus(listed, 200);
        expect(await listed.text()).toContain("list_monitors");
        await expectStatus(
            await x.send("/api/v1/monitors", "GET", undefined, { authorization: `Bearer ${key}` }),
            200,
        );
    });

    it("lets agents sign in once it has moved to https, on the same database", async () => {
        const databaseUrl = await prepareDatabase();
        const before = await open({ baseURL: PLAIN, databaseUrl });
        await before.signUp("ada@example.com");

        const base = "https://up.example.com";
        const x = await open({ baseURL: base, databaseUrl });
        const secure = await x.send("/api/auth/sign-in/email", "POST", {
            email: "ada@example.com",
            password: PASSWORD,
        });
        for (const cookie of secure.headers.getSetCookie()) expect(cookie).toMatch(/;\s*secure/i);
        expect(await (await x.send("/api/uptime/instance", "GET")).json()).toMatchObject({
            agentSignIn: true,
        });
        const none = await x.send("/mcp", "POST", LIST, STREAM);
        expect(none.status).toBe(401);
        expect(none.headers.get("www-authenticate")).toContain("resource_metadata=");
        expect(
            await (await x.send("/.well-known/oauth-protected-resource/mcp", "GET")).json(),
        ).toMatchObject({ resource: `${base}/mcp` });

        const redirect = "http://127.0.0.1:33418/callback";
        const verifier = "v".repeat(50);
        const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
        const client = (await (
            await x.send("/api/auth/oauth2/register", "POST", {
                client_name: "agent",
                redirect_uris: [redirect],
                token_endpoint_auth_method: "none",
            })
        ).json()) as { client_id: string };
        const { cookie } = await x.signIn("ada@example.com", PASSWORD);
        const query = new URLSearchParams({
            response_type: "code",
            client_id: client.client_id,
            redirect_uri: redirect,
            scope: "monitors:read",
            code_challenge: challenge,
            code_challenge_method: "S256",
            resource: `${base}/mcp`,
            state: "s",
        });
        const asked = await x.send(`/api/auth/oauth2/authorize?${query}`, "GET", undefined, {
            cookie,
        });
        const consent = new URL(asked.headers.get("location")!, base);
        expect(consent.pathname).toBe("/oauth/consent");
        const allowed = (await (
            await x.send(
                "/api/auth/oauth2/consent",
                "POST",
                { accept: true, oauth_query: consent.search.slice(1) },
                { cookie },
            )
        ).json()) as { url: string };
        const token = await x.app.handle(
            new Request(`${base}/api/auth/oauth2/token`, {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({
                    grant_type: "authorization_code",
                    code: new URL(allowed.url).searchParams.get("code")!,
                    redirect_uri: redirect,
                    client_id: client.client_id,
                    code_verifier: verifier,
                    resource: `${base}/mcp`,
                }),
            }),
        );
        await expectStatus(token, 200);
        const { access_token } = (await token.json()) as { access_token: string };
        await expectStatus(
            await x.send("/mcp", "POST", LIST, {
                ...STREAM,
                authorization: `Bearer ${access_token}`,
            }),
            200,
        );
    });
});

describe("the pages on a plain http address", () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, "window");
    const secure = (isSecureContext: boolean) =>
        Object.defineProperty(globalThis, "window", {
            value: { isSecureContext },
            configurable: true,
        });
    afterEach(() => {
        if (real) Object.defineProperty(globalThis, "window", real);
        else Reflect.deleteProperty(globalThis, "window");
    });

    const drawn = (route: AppRoute, agentSignIn: boolean, extra: Partial<ModelType> = {}) =>
        JSON.stringify(
            view(
                {
                    ...emptyModel(route, 0),
                    instance: {
                        edition: "self-hosted",
                        signUpOpen: false,
                        setupNeeded: false,
                        appUrl: PLAIN,
                        domainSlug: null,
                        passwordSignIn: true,
                        agentSignIn,
                        providers: [],
                    },
                    session: SESSION.SignedIn,
                    user: { id: "u1", email: "ada@example.com", name: "Ada" },
                    passkeys: [],
                    ...extra,
                },
                Html.inertHtml as never,
            ).body,
        );

    it("offer no passkey, and say why in the settings", () => {
        const signIn = () => drawn(AppRoute.SignIn(), true, { session: SESSION.SignedOut });
        const settings = () => drawn(AppRoute.Settings({ tab: "security" }), true);
        secure(true);
        expect(signIn()).toContain("Sign in with a passkey");
        expect(settings()).toContain("Add a passkey");
        secure(false);
        expect(signIn()).not.toContain("passkey");
        expect(signIn()).not.toContain("or with your password");
        expect(settings()).not.toContain("Add a passkey");
        expect(settings()).toContain("Browsers allow passkeys only over https");
    });

    it("offer an agent only the ways that work", () => {
        const keys = AppRoute.Settings({ tab: "api-keys" });
        expect(drawn(keys, true)).toContain("signing in with your account");
        expect(drawn(keys, true)).not.toContain("--allow-http");
        expect(drawn(keys, false)).not.toContain("signing in with your account");
        expect(drawn(keys, false)).toContain("Claude Code, with an API key");
        expect(drawn(keys, false)).toContain("--allow-http");
        expect(drawn(AppRoute.OAuthConsent(), true)).toContain("Allow access?");
        expect(drawn(AppRoute.OAuthConsent(), false)).not.toContain("Allow access?");
        expect(drawn(AppRoute.OAuthConsent(), false)).toContain("needs https");
    });
});
