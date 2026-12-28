import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Option } from "effect";
import { Html } from "foldkit";
import { appPolicy, pagePolicy } from "../src/page-policy";
import { statusPages } from "../src/schema";
import {
    AppRoute,
    Message,
    SESSION,
    emptyModel,
    refreshEvery,
    screenOf,
    update,
    view,
    type ModelType,
} from "../web/app";
import { ditherSheet } from "../web/dither";
import type { PublicPage } from "../web/schemas";
import { DEFAULT_LOOK, DESIGN_IDS } from "../web/shared/designs";
import { PAGE_POLICY_MARK } from "../web/nonce";
import { arrived, sendOn } from "../web/send-on";
import { DOCS } from "../web/docs";
import { textField } from "../web/view/ui";
import { describeDatabase } from "./db";
import { expectStatus, open, type Account } from "./helpers";

const ROOT = join(import.meta.dir, "..");
const LOGO = "https://logos.test/a/logo.svg?v=1";
const COVER = "https://covers.test:8443/wide.jpg";
const images = { ...DEFAULT_LOOK, logoUrl: LOGO, headerUrl: COVER, design: "banner" };

const directives = (policy: string) =>
    new Map(
        policy.split(/;\s*/).map((part) => {
            const [name, ...sources] = part.split(" ");
            return [name!, sources] as const;
        }),
    );

/** What a browser decides, for the kinds of source the policy uses. */
const allows = (policy: string, directive: string, address: string, nonce = ""): boolean => {
    const all = directives(policy);
    const sources = all.get(directive) ?? all.get("default-src")!;
    if (address === "inline") return nonce !== "" && sources.includes(`'nonce-${nonce}'`);
    const self = "http://localhost";
    const url = new URL(address, `${self}/status/acme`);
    return sources.some((source) => {
        if (source === "'self'") return url.origin === self;
        if (source === "data:") return url.protocol === "data:";
        if (source === "https:") return url.protocol === "https:";
        if (!source.startsWith("https://")) return false;
        const allowed = new URL(source);
        return (
            url.origin === allowed.origin &&
            (allowed.pathname === "/" || allowed.pathname === url.pathname)
        );
    });
};

type Load = { directive: string; address: string; nonce?: string };
const refused = (policy: string, loads: Load[]) =>
    loads.filter((l) => !allows(policy, l.directive, l.address, l.nonce));

const inCss = (css: string): Load[] => [
    ...[...css.matchAll(/url\(\s*["']?([^"')]+)/g)].map(([, address]) => ({
        directive: "img-src",
        address: address!,
    })),
    ...[...css.matchAll(/@import\s+["']([^"']+)/g)].map(([, address]) => ({
        directive: "style-src",
        address: address!,
    })),
];

/** Everything an element loads or runs. One that this does not know is refused, so that it gets looked at. */
const inElement = (tag: string, attributes: Record<string, unknown>, text = ""): Load[] => {
    const value = (name: string) => String(attributes[name] ?? "");
    const nonce = value("nonce");
    const loads: Load[] = Object.keys(attributes)
        .filter((name) => /^on/i.test(name) || name === "style")
        .map((name) => ({ directive: `${name} attribute`, address: "inline" }));
    const add = (directive: string, address: string) => loads.push({ directive, address, nonce });
    if (tag === "script") add("script-src", value("src") || "inline");
    else if (tag === "style") {
        add("style-src", "inline");
        loads.push(...inCss(text));
    } else if (tag === "img") add("img-src", value("src"));
    else if (tag === "link") {
        const rel = value("rel");
        if (rel === "stylesheet") add("style-src", value("href"));
        else if (/icon/.test(rel)) add("img-src", value("href"));
        // The stylesheet of Google Fonts loads its fonts from the host that the page connects to early.
        else if (rel === "preconnect" && "crossorigin" in attributes)
            add("font-src", value("href"));
        else if (rel !== "preconnect") add(`link ${rel}`, value("href"));
    } else if (/^(iframe|frame|object|embed|video|audio|source|track|image|base)$/.test(tag))
        add(`${tag}-src`, value("src") || value("href") || value("data"));
    if ("srcset" in attributes) add("srcset", value("srcset"));
    return loads;
};

const inHtml = (html: string): Load[] =>
    [...html.matchAll(/<([a-z]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*\/?>([^<]*)/gi)].flatMap(
        ([, tag, attributes, text]) =>
            inElement(
                tag!,
                Object.fromEntries(
                    [...attributes!.matchAll(/([a-z-]+)(?:="([^"]*)")?/gi)].map((m) => [
                        m[1]!,
                        m[2] ?? "",
                    ]),
                ),
                text,
            ),
    );

const inView = (node: any): Load[] => {
    if (!node) return [];
    const { props = {}, attrs = {} } = node.data ?? {};
    const text = node.text ?? (node.children ?? []).map((c: any) => c?.text ?? "").join("");
    const tag = /^[a-z0-9-]*/i.exec(node.sel ?? "")![0].toLowerCase();
    return [
        ...(tag ? inElement(tag, { ...props, ...attrs }, text) : []),
        ...(node.children ?? []).flatMap(inView),
    ];
};

const staticDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "uk-policy-"));
    writeFileSync(join(dir, "index.html"), readFileSync(join(ROOT, "index.html")));
    return dir;
};

/** Checks what every status page has in common, and gives the policy and the nonce in the document. */
const policyOf = async (response: Response) => {
    const policy = response.headers.get("content-security-policy") ?? "";
    const html = await response.text();
    expect(html).toContain(PAGE_POLICY_MARK);
    expect(directives(policy).get("default-src")).toEqual(["'none'"]);
    expect(directives(policy).get("script-src")).toEqual(["'self'"]);
    expect(policy).not.toContain("unsafe");
    const nonce = /<meta property="csp-nonce" nonce="([^"]+)"/.exec(html)![1]!;
    expect(allows(policy, "style-src", "inline", nonce)).toBe(true);
    expect(refused(policy, inHtml(html))).toEqual([]);
    return { policy, nonce, html };
};
const imagesIn = (policy: string) => directives(policy).get("img-src");

const { document: noDocument } = globalThis as { document?: unknown };
afterEach(() => {
    (globalThis as { document?: unknown }).document = noDocument;
});

describe("the policy of a status page", () => {
    it("names the hosts of the page's own images and no other", () => {
        const policy = pagePolicy("n", images);
        expect(imagesIn(policy)).toEqual([
            "'self'",
            "data:",
            "https://logos.test",
            "https://www.logos.test",
            "https://covers.test:8443",
            "https://www.covers.test:8443",
        ]);
        expect(allows(policy, "img-src", LOGO)).toBe(true);
        for (const directive of ["img-src", "font-src", "style-src", "connect-src", "script-src"])
            expect(allows(policy, directive, "https://evil.test/x")).toBe(false);
        // The theme does not show the header image, so nothing loads it.
        expect(imagesIn(pagePolicy("n", { ...images, design: "signal" }))).toEqual([
            "'self'",
            "data:",
            "https://logos.test",
            "https://www.logos.test",
        ]);
        expect(imagesIn(pagePolicy("n", null))).toEqual(["'self'", "data:"]);
    });

    it("takes no more than a host from an address", () => {
        for (const logoUrl of [
            "https://*",
            "https://*.test/a.png",
            "https://a.test;script-src/a.png",
            "https://a.test,b/a.png",
            "https://",
            "http://a.test/a.png",
            "https://my_logos.test/a.png",
            "https://[2001:db8::1]/a.png",
            "data:image/png,x",
            "",
        ])
            expect(pagePolicy("n", { ...images, design: "signal", logoUrl })).toBe(
                pagePolicy("n", null),
            );
        const odd = "https://me:pass@LOGOS.test:443/a;script-src *,b.png";
        expect(imagesIn(pagePolicy("n", { ...images, design: "signal", logoUrl: odd }))).toEqual([
            "'self'",
            "data:",
            "https://logos.test",
            "https://www.logos.test",
        ]);
    });

    it("names where a logo is known to redirect to, and nothing for its neighbours", () => {
        const further = (logoUrl: string) =>
            imagesIn(pagePolicy("n", { ...images, design: "signal", logoUrl }))!.slice(2);
        const github = ["avatars", "raw", "media", "release-assets"].map(
            (name) => `https://${name}.githubusercontent.com`,
        );
        expect(further("https://github.com/acme.png")).toEqual([
            "https://github.com",
            "https://www.github.com",
            ...github,
        ]);
        expect(further("https://www.github.com/acme.png")).toEqual([
            "https://www.github.com",
            "https://github.com",
            ...github,
        ]);
        for (const host of ["commons.wikimedia.org", "de.wikipedia.org"])
            expect(further(`https://${host}/wiki/Special:FilePath/A.jpg`)).toContain(
                "https://upload.wikimedia.org",
            );
        for (const host of ["github.com.evil.test", "notgithub.com", "gist.github.com"])
            expect(further(`https://${host}/a.png`)).toHaveLength(2);
        // An address or a bare name has no twin.
        expect(further("https://192.0.2.1/a.png")).toEqual(["https://192.0.2.1"]);
        expect(further("https://intranet/a.png")).toEqual(["https://intranet"]);
        expect(further("https://www.test/a.png")).not.toContain("https://test");
    });

    it("lets custom CSS carry an image or a font, or name one on this server", () => {
        const policy = pagePolicy("n", null);
        for (const address of ["data:image/svg+xml,x", "/local.png", "http://localhost/a.woff2"]) {
            expect(allows(policy, "img-src", address)).toBe(true);
            expect(allows(policy, "font-src", address)).toBe(true);
        }
    });

    it("lets a page be embedded in another site", () => {
        expect(pagePolicy("n", null)).not.toContain("frame-ancestors");
    });
});

describeDatabase("the header", () => {
    const pageWith = (a: Account, extra: Record<string, unknown> = {}) =>
        a.call<{ id: string }>("/api/uptime/status-page", {
            slug: "acme",
            title: "Acme",
            groups: [],
            ...extra,
        });

    it("is on a page in every theme, with a password, in a search engine or not", async () => {
        const x = await open({ staticDir: staticDir() });
        const a = await x.signUp();
        const page = await pageWith(a, { logoUrl: LOGO, headerUrl: COVER });
        const nonces = new Set<string>();
        for (const design of DESIGN_IDS) {
            await x.db.update(statusPages).set({ design }).where(eq(statusPages.id, page.id));
            const { policy, nonce } = await policyOf(await x.send("/status/acme", "GET"));
            expect(imagesIn(policy)).toContain("https://logos.test");
            nonces.add(nonce);
        }
        expect(nonces.size).toBe(DESIGN_IDS.length);
        await a.call("/api/uptime/set-page-password", { id: page.id, password: "hunter22" });
        await x.db.update(statusPages).set({ noindex: true }).where(eq(statusPages.id, page.id));
        for (const path of ["/status/acme", "/status/acme/", "/status//acme", "//status/acme//"]) {
            const { policy, html } = await policyOf(await x.send(path, "GET"));
            expect(imagesIn(policy)).toContain("https://logos.test");
            expect(html).toContain('content="noindex"');
        }
    });

    it("is on the address of a page that does not exist", async () => {
        const x = await open({ staticDir: staticDir() });
        for (const path of ["/status/nothing", "/status/%61cme"])
            expect(imagesIn((await policyOf(await x.send(path, "GET"))).policy)).toEqual([
                "'self'",
                "data:",
            ]);
    });

    it("is not on another page of the app, which has one of its own", async () => {
        const x = await open({ staticDir: staticDir() });
        const nonces = new Set<string>();
        const policyAt = async (path: string) => {
            const response = await x.send(path, "GET");
            await expectStatus(response, 200);
            const policy = response.headers.get("content-security-policy")!;
            const html = await response.text();
            const nonce = /<meta property="csp-nonce" nonce="([^"]+)"/.exec(html)![1]!;
            nonces.add(nonce);
            expect(html).not.toContain(PAGE_POLICY_MARK);
            expect(directives(policy).get("script-src")).toEqual(["'self'"]);
            expect(policy).not.toContain("unsafe");
            expect(allows(policy, "style-src", "inline", nonce)).toBe(true);
            expect(refused(policy, inHtml(html))).toEqual([]);
            return directives(policy);
        };
        const paths = [
            "/",
            "/index.html",
            "/signin",
            "/docs/mcp",
            "/status-pages/acme",
            "/status/a/b",
        ];
        for (const path of paths) {
            const policy = await policyAt(path);
            expect(policy.get("frame-ancestors")).toEqual(["'none'"]);
            expect(policy.get("img-src")).toEqual(["'self'", "data:"]);
        }
        expect(nonces.size).toBe(paths.length);
        for (const path of ["/preview", "/preview/", "//preview"]) {
            const policy = await policyAt(path);
            expect(policy.get("frame-ancestors")).toEqual(["'self'"]);
            // The logo of a page that is not saved yet.
            expect(policy.get("img-src")).toEqual(["'self'", "data:", "https:"]);
        }
    });

    it("is on the root of a custom domain", async () => {
        const x = await open({ staticDir: staticDir() });
        const a = await x.signUp();
        const page = await pageWith(a, { logoUrl: LOGO });
        const root = () => x.app.handle(new Request("http://status.acme.test/"));
        const set = (domainVerifiedAt: number | null) =>
            x.db
                .update(statusPages)
                .set({ domain: "status.acme.test", domainVerifiedAt })
                .where(eq(statusPages.id, page.id));
        const framing = async (host: string) =>
            directives(
                (await x.app.handle(new Request(`http://${host}/`))).headers.get(
                    "content-security-policy",
                )!,
            ).get("frame-ancestors");
        await set(null);
        expect(await framing("status.acme.test")).toEqual(["'none'"]);
        await set(1);
        expect(imagesIn((await policyOf(await root())).policy)).toContain("https://logos.test");
        // A proxy that hides the domain: the page may still be embedded. The app's own address may not.
        expect(await framing("app")).toBeUndefined();
        expect(await framing("localhost")).toEqual(["'none'"]);
    });

    it("allows all that a page loads, in every theme", async () => {
        const x = await open({ staticDir: staticDir() });
        const a = await x.signUp();
        const row = await pageWith(a, { logoUrl: LOGO, headerUrl: COVER });
        const page: PublicPage = {
            title: "Acme",
            description: "About",
            logoUrl: LOGO,
            footer: "Foot",
            showPoweredBy: true,
            customCss: "h1{background:url(data:image/png;base64,AA)} p{background:url(/a.png)}",
            theme: "auto",
            look: DEFAULT_LOOK,
            locked: false,
            subscribe: true,
            overall: "degraded",
            groups: [
                {
                    name: "Core",
                    monitors: (["up", "down", "maintenance", "paused"] as const).map((state) => ({
                        name: state,
                        state,
                        uptime90d: 99,
                        uptime30d: 99,
                        certDaysLeft: 3,
                        days: [{ day: "2026-12-01", uptime: 99 }],
                    })),
                },
            ],
            incidents: [{ monitor: "down", since: 1 }],
            maintenance: [{ title: "Upgrade", startsAt: 1, endsAt: 2 }],
            posts: [
                { title: "Post", body: "Text", severity: "major", resolved: false, createdAt: 1 },
            ],
        };
        for (const design of DESIGN_IDS) {
            await x.db.update(statusPages).set({ design }).where(eq(statusPages.id, row.id));
            const { policy, nonce } = await policyOf(await x.send("/status/acme", "GET"));
            (globalThis as { document?: unknown }).document = { querySelector: () => ({ nonce }) };
            const drawn = (shown: PublicPage) =>
                inView(
                    view(
                        {
                            ...emptyModel(AppRoute.Status({ slug: "acme" }), 1e12),
                            publicState: "ready",
                            publicPage: {
                                ...shown,
                                look: { ...DEFAULT_LOOK, design, headerUrl: COVER },
                            },
                        },
                        Html.inertHtml as never,
                    ).body,
                );
            const linksInPlace = (shown: PublicPage) => {
                const found: string[] = [];
                const walk = (node: any) => {
                    const at = { ...node?.data?.props, ...node?.data?.attrs };
                    const leaves = at.href && !/^#|\/rss$/.test(at.href);
                    if (leaves && at.target !== "_blank") found.push(at.href);
                    for (const child of node?.children ?? []) walk(child);
                };
                walk(
                    view(
                        {
                            ...emptyModel(AppRoute.Status({ slug: "acme" }), 1e12),
                            publicState: "ready",
                            publicPage: { ...shown, look: { ...DEFAULT_LOOK, design } },
                        },
                        Html.inertHtml as never,
                    ).body,
                );
                return found;
            };
            const loads = [...drawn(page), ...drawn({ ...page, locked: true })];
            expect(loads.filter((l) => l.address === LOGO)).toHaveLength(2);
            expect(loads.filter((l) => l.address === "inline")).toHaveLength(2);
            expect(loads.filter((l) => l.address === "/a.png")).toHaveLength(2);
            expect(refused(policy, loads)).toEqual([]);
            // The page may be embedded, and the app refuses to be shown in that frame.
            expect(linksInPlace(page)).toEqual([]);
            // The editor's preview draws the same page, and one whose logo is not saved.
            const unsaved = drawn({ ...page, logoUrl: "https://unsaved.test/a.png" });
            expect(refused(appPolicy(nonce, "preview"), [...loads, ...unsaved])).toEqual([]);
            // The same check finds a load that the policy does not allow.
            const more = drawn({ ...page, logoUrl: "https://other.test/a.png" });
            expect(refused(policy, more)).toMatchObject([{ address: "https://other.test/a.png" }]);
            for (const name of ["style", "themes", "prose", "search"])
                expect(
                    refused(
                        policy,
                        inCss(readFileSync(join(ROOT, `web/${name}.css`), "utf8")).filter(
                            // The build puts these files in the sheet itself.
                            (l) => !l.address.startsWith("tailwindcss/"),
                        ),
                    ),
                ).toEqual([]);
            expect(refused(policy, inCss(ditherSheet()))).toEqual([]);
        }
    });
});

describe("the text that a visitor types", () => {
    it("is in the field and not in the markup", () => {
        const inputs = (node: any): any[] =>
            node
                ? [
                      ...(node.sel === "input" ? [node] : []),
                      ...(node.children ?? []).flatMap(inputs),
                  ]
                : [];
        const field = (type: string) =>
            inputs(
                textField(
                    Html.inertHtml as never,
                    { ...emptyModel(AppRoute.Home(), 0), fields: { a: "typed" } },
                    { key: "a", label: "A", type },
                ),
            )[0];
        for (const type of ["password", "email"]) {
            expect(field(type).data.props.value).toBe("typed");
            // The hook that `h.Value` adds is what copies the text into the attribute.
            expect(field(type).data.hook?.postpatch).toBeUndefined();
        }
        expect(field("text").data.hook.postpatch).toBeFunction();
    });
});

describe("a custom domain that the server did not see", () => {
    const instance = {
        edition: "cloud",
        signUpOpen: true,
        setupNeeded: false,
        appUrl: "https://app.test",
        domainSlug: "acme",
        passwordSignIn: true,
        agentSignIn: true,
        providers: [],
    } as const;
    const loaded = (policy: boolean) =>
        update(emptyModel(AppRoute.Home(), 0), Message.LoadedInstance({ instance, policy }));

    it("is not drawn, but sent on to the address that has the policy", () => {
        const { model, commands } = loaded(false);
        expect(model.route._tag).toBe("Home");
        expect(commands).toMatchObject([{ name: "SendOn", args: { slug: "acme" } }]);
        expect(loaded(true).model.route).toMatchObject({ _tag: "Status", slug: "acme" });
    });

    const change = (model: ModelType, pathname: string, hash?: string) =>
        update(model, {
            _tag: "ChangedUrl",
            url: { pathname, search: Option.none(), hash: Option.fromNullishOr(hash) },
        } as never);
    const names = (result: { commands?: readonly unknown[] }) =>
        (result.commands ?? []).map((c) => (c as { name: string }).name);

    it("stays on the status page when only the end of the address changes, back and forward too", () => {
        const open = { ...loaded(true).model, publicState: "ready" as const };
        let at: ModelType = { ...open, publicPage: { title: "Acme" } as PublicPage };
        for (const hash of ["main", undefined, "main"]) {
            const result = change(at, "/", hash);
            at = result.model;
            expect(at.route).toMatchObject({ _tag: "Status", slug: "acme" });
            // The page is there already: it is not asked for again, and nothing flashes.
            expect([at.publicState, at.publicPage?.title]).toEqual(["ready", "Acme"]);
            expect(names(result)).toEqual(hash ? ["ScrollTo"] : []);
        }
        const direct = { ...at, route: AppRoute.Status({ slug: "acme" }) };
        expect(change(direct, "/status/acme", "main").model.publicState).toBe("ready");
        expect(names(change(direct, "/status/other"))).toEqual(["LoadPublic"]);
    });

    it("is never drawn in a document that has not its policy", () => {
        const waiting = loaded(false).model;
        expect(change(waiting, "/", "main").model.route._tag).toBe("Home");
        const failed = update(waiting, Message.FailedSendOn()).model;
        expect(change(failed, "/", "main").model.route._tag).toBe("Unshown");
        const docs = change({ ...waiting, route: AppRoute.Docs() }, "/");
        expect(docs.model.route._tag).toBe("Docs");
        expect(docs.commands).toMatchObject([{ name: "SendOn", args: { slug: "acme" } }]);
    });

    it("shows what the owner can do when it could not be sent on, and asks for no page", () => {
        const { model, commands } = update(loaded(false).model, Message.FailedSendOn());
        expect(commands ?? []).toEqual([]);
        for (const session of [SESSION.SignedOut, SESSION.Loading]) {
            const shown = { ...model, session };
            expect(refreshEvery(shown)).toBe(0);
            const drawn = JSON.stringify(view(shown, Html.inertHtml as never).body);
            expect(drawn).toContain("This status page cannot be shown here");
            expect(drawn).toContain("/docs/configuration#behind-a-proxy");
        }
        // A link from here to another page of the app still knows how people sign in.
        expect(screenOf({ ...model, session: SESSION.SignedOut, route: AppRoute.SignIn() })).toBe(
            "SignIn",
        );
        expect(DOCS.find((d) => d.slug === "configuration")!.md).toContain("\n## Behind a proxy\n");
    });

    const tabWith = (storage: () => Storage, search = "", hash = "") => {
        const opened: string[] = [];
        const replace = (href: string | URL) => void opened.push(String(href));
        return { opened, storage, location: { search, hash, replace } };
    };
    const memory = () => {
        const kept = new Map<string, string>();
        return {
            getItem: (key: string) => kept.get(key) ?? null,
            setItem: (key: string, value: string) => void kept.set(key, value),
            removeItem: (key: string) => void kept.delete(key),
        } as unknown as Storage;
    };

    it("is sent on once for each page, with its query and hash", () => {
        const storage = memory();
        const tab = tabWith(() => storage, "?from=mail", "#main");
        expect(sendOn("acme", tab)).toBe(true);
        expect(sendOn("acme", tab)).toBe(false);
        expect(sendOn("other", tab)).toBe(true);
        expect(tab.opened).toEqual(["/status/acme?from=mail#main", "/status/other?from=mail#main"]);
    });

    it("is sent on again after the page arrived with its policy, and not before", () => {
        const storage = memory();
        const tab = tabWith(() => storage);
        sendOn("acme", tab);
        arrived("acme", false, tab.storage);
        arrived("other", true, tab.storage);
        expect(sendOn("acme", tab)).toBe(false);
        arrived("acme", true, tab.storage);
        expect(sendOn("acme", tab)).toBe(true);
        expect(tab.opened).toHaveLength(2);
    });

    it("is never sent on by a tab that cannot remember it", () => {
        const refuse = () => {
            throw new DOMException("The operation is insecure.", "SecurityError");
        };
        const cannot: (() => Storage)[] = [
            () => undefined as never,
            () => null as never,
            refuse,
            () => ({ ...memory(), getItem: refuse }) as Storage,
            () => ({ ...memory(), setItem: refuse }) as Storage,
            () => ({ ...memory(), setItem: () => {} }) as Storage,
        ];
        for (const storage of cannot) {
            const tab = tabWith(storage);
            expect(sendOn("acme", tab)).toBe(false);
            expect(tab.opened).toEqual([]);
            arrived("acme", true, storage);
        }
    });
});

describe("a link between a status page and the rest of the app", () => {
    const click = (model: ModelType, pathname: string) =>
        update(model, {
            _tag: "ClickedLink",
            request: {
                _tag: "Internal",
                url: { pathname, search: Option.none(), hash: Option.none() },
            },
        } as never).commands![0]!.name;
    const at = (route: ModelType["route"]) => ({
        ...emptyModel(route, 0),
        session: SESSION.SignedIn,
    });

    it("loads a new document, because the policy comes with it", () => {
        expect(click(at(AppRoute.StatusPages()), "/status/acme")).toBe("LoadHref");
        expect(click(at(AppRoute.Status({ slug: "acme" })), "/")).toBe("LoadHref");
        const on = (domainSlug: string | null) =>
            ({ ...at(AppRoute.Docs()), instance: { domainSlug } }) as ModelType;
        expect(click(on(null), "/")).toBe("Navigate");
        expect(click(on("acme"), "/")).toBe("LoadHref");
        expect(click(on("acme"), "/docs/mcp")).toBe("Navigate");
        // Not known yet: it could be the root of a custom domain.
        expect(click(at(AppRoute.Docs()), "/")).toBe("LoadHref");
    });
});
