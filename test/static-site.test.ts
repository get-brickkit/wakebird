import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option } from "effect";
import { Html } from "foldkit";
import {
    SESSION,
    init,
    initStaticSite,
    refreshEvery,
    screenOf,
    update,
    view,
    type ModelType,
} from "../web/app";
import { DOCS } from "../web/docs";
import { EARLY_CLICKS_SCRIPT, KEEP_EARLY_CLICKS, replayEarlyClicks } from "../web/early-clicks";
import { ANALYTICS, NO_NONCE, STATIC_SITE_MARK, onStaticSite } from "../web/static-site";

const ROOT = join(import.meta.dir, "..");

const url = (pathname: string, hash?: string) => ({
    protocol: "https:",
    host: "wakebird.dev",
    port: Option.none(),
    pathname,
    search: Option.none(),
    hash: Option.fromNullishOr(hash),
});
const names = (result: { commands?: readonly unknown[] }) =>
    (result.commands ?? []).map((c) => (c as { name: string }).name);

/** What it does besides drawing. The clicks that came before the app are no request. */
const asked = (result: { commands?: readonly unknown[] }) =>
    names(result).filter((name) => name !== "ReplayEarlyClicks");

const textOf = (model: ModelType): string => {
    const out: string[] = [];
    const walk = (n: any) => {
        if (typeof n?.text === "string") out.push(n.text);
        for (const c of n?.children ?? []) walk(c);
    };
    walk(view(model, Html.inertHtml as never).body);
    return out.join("\n");
};
const HEADLINE = "Know it is down before your users do.";

const PAGES = {
    "/": "Home",
    "/home": "Landing",
    "/demo": "Demo",
    "/docs": "Docs",
    "/docs/monitors": "Doc",
    "/guides": "Guides",
    "/guides/gatus": "Guide",
    "/changelog": "Changelog",
    "/no-such-page": "NotFound",
} as const;
const NEED_A_SERVER = [
    "/signin",
    "/signup",
    "/setup",
    "/forgot-password",
    "/reset-password",
    "/invite/x",
    "/status/x",
    "/monitors/x",
    "/settings/team",
    "/import",
    "/oauth/consent",
    "/preview",
];

describe("the static site", () => {
    it("knows its first screen, and asks for nothing", () => {
        for (const [path, screen] of Object.entries(PAGES)) {
            const first = initStaticSite(url(path));
            expect([path, screenOf(first.model)]).toEqual([path, screen]);
            expect(first.model.session).toBe(SESSION.SignedOut);
            expect(asked(first)).toEqual([]);
            expect(refreshEvery(first.model)).toBe(0);
        }
        expect(asked(initStaticSite(url("/docs/monitors", "types")))).toEqual(["ScrollTo"]);
        for (const path of ["/", "/home"])
            expect(textOf(initStaticSite(url(path)).model)).toContain(HEADLINE);
    });

    it("says so on a page that needs a server, opened or reached by a link", () => {
        const home = initStaticSite(url("/")).model;
        for (const path of NEED_A_SERVER) {
            const opened = initStaticSite(url(path));
            const reached = update(home, { _tag: "ChangedUrl", url: url(path) } as never);
            for (const result of [opened, reached]) {
                expect([path, screenOf(result.model)]).toEqual([path, "NoServer"]);
                expect(asked(result)).toEqual([]);
                expect(refreshEvery(result.model)).toBe(0);
                expect(textOf(result.model)).not.toContain("Loading");
            }
        }
    });

    it("goes back to the landing page without loading the document again", () => {
        const docs = initStaticSite(url("/docs")).model;
        const clicked = update(docs, {
            _tag: "ClickedLink",
            request: { _tag: "Internal", url: url("/") },
        } as never);
        expect(clicked.commands![0]).toMatchObject({ name: "Navigate", args: { href: "/" } });
        const back = update(docs, { _tag: "ChangedUrl", url: url("/") } as never);
        expect(screenOf(back.model)).toBe("Home");
        expect(names(back)).toEqual([]);
    });
});

describe("a server", () => {
    it("still asks who is there before it draws anything at /", () => {
        const first = init(url("/"));
        expect(textOf(first.model)).toContain("Loading…");
        expect(textOf(first.model)).not.toContain(HEADLINE);
        expect(names(first)).toEqual(["LoadSession", "LoadInstance"]);
        const instance = {
            edition: "self-hosted",
            signUpOpen: false,
            setupNeeded: false,
            appUrl: "https://app.test",
            domainSlug: null,
            passwordSignIn: true,
            agentSignIn: true,
            providers: [],
        };
        const seen = (messages: readonly unknown[]) => {
            let model: ModelType = first.model;
            return messages.map((m) => screenOf((model = update(model, m as never).model)));
        };
        const signedOut = { _tag: "LoadedSession", user: null };
        const known = { _tag: "LoadedInstance", instance, policy: false };
        expect(seen([signedOut, known])).toEqual(["loading", "SignIn"]);
        const setupNeeded = { ...known, instance: { ...instance, setupNeeded: true } };
        expect(seen([signedOut, setupNeeded])).toEqual(["loading", "Setup"]);
    });
});

describe("the mark of the static site", () => {
    const before = globalThis.document;
    afterEach(() => {
        globalThis.document = before;
    });

    it("is what the app looks for", () => {
        const [, name] = /name="([^"]+)"/.exec(STATIC_SITE_MARK)!;
        const holding = (found: string) =>
            ({
                querySelector: (s: string) => (s === `meta[name="${found}"]` ? {} : null),
            }) as unknown as Document;
        globalThis.document = holding(name!);
        expect(onStaticSite()).toBe(true);
        globalThis.document = holding("description");
        expect(onStaticSite()).toBe(false);
    });
});

describe("a click before the app runs", () => {
    it("is made once for each button when the app is ready, and later ones are left alone", () => {
        const page = {} as any;
        let listen = (_event: unknown) => {};
        new Function("globalThis", "addEventListener", EARLY_CLICKS_SCRIPT)(
            page,
            (_type: string, listener: typeof listen) => (listen = listener),
        );
        let clicks = 0;
        const button = { click: () => clicks++ };
        const click = (on: unknown) => listen({ target: { closest: () => on } });
        click(button);
        click(button);
        click(null);
        expect(clicks).toBe(0);
        replayEarlyClicks(page);
        expect(clicks).toBe(1);
        click(button);
        replayEarlyClicks(page);
        expect(clicks).toBe(1);
    });
});

describe("the files of the static site", () => {
    let files: Map<string, string>;
    let redirects: string;
    let headers: string;
    beforeAll(async () => {
        const dir = await mkdtemp(join(tmpdir(), "site-"));
        try {
            await Bun.write(join(dir, "dist/index.html"), Bun.file(join(ROOT, "index.html")));
            await Bun.write(join(dir, "site/og.png"), "");
            const built = Bun.spawnSync(["bun", join(ROOT, "site/pages.ts")], { cwd: dir });
            expect(built.stderr.toString()).toBe("");
            const dist = join(dir, "dist");
            files = new Map();
            redirects = await Bun.file(join(dist, "_redirects")).text();
            headers = await Bun.file(join(dist, "_headers")).text();
            for await (const path of new Bun.Glob("**/*.html").scan(dist))
                files.set(path, await Bun.file(join(dist, path)).text());
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("all have the mark, and the page of a server does not", async () => {
        expect(files.size).toBeGreaterThan(20);
        for (const [path, html] of files)
            expect([path, html.split(STATIC_SITE_MARK).length]).toEqual([path, 2]);
        expect(await Bun.file(join(ROOT, "index.html")).text()).not.toContain(STATIC_SITE_MARK);
    });

    it("have their text before the app runs, for the app to take over", () => {
        expect(files.get("index.html")).toContain(HEADLINE);
        for (const d of DOCS)
            expect(files.get(`docs/${d.slug}.html`)).toContain(
                `<h1>${Bun.escapeHTML(d.title)}</h1>`,
            );
        for (const [path, html] of files) {
            if (path === "404.html" || path === "demo.html") continue;
            expect([path, html.split("data-foldkit-app=").length]).toEqual([path, 2]);
            expect(html).toContain('<style id="dither-sheet">');
            expect(html).toContain(KEEP_EARLY_CLICKS);
            expect(html).not.toContain("Loading…");
        }
    });

    it("come with a policy that allows each inline script and style they have", () => {
        const [, policy] = /^\/\*\n  Content-Security-Policy: ([^\n]{1,1900})\n$/.exec(headers)!;
        const directives = new Map(
            policy!.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]),
        );
        const hash = (text: string) =>
            `'sha256-${new Bun.CryptoHasher("sha256").update(text).digest("base64")}'`;
        let inline = 0;
        for (const html of files.values()) {
            for (const [, tag, attributes, text] of html.matchAll(
                /<(script|style)\b([^>]*)>([\s\S]*?)<\/\1>/g,
            )) {
                if (attributes!.includes("src=")) continue;
                inline++;
                expect(directives.get(`${tag}-src`)).toContain(hash(text!));
            }
            expect(html).not.toMatch(/<[a-z][^>]* on[a-z]+="/);
        }
        expect(inline).toBeGreaterThan(20);
        // Without it the UI library adds plain <style> elements, which the policy refuses.
        for (const html of files.values()) expect(html).toContain(NO_NONCE);
        expect(directives.get("script-src")!.join(" ")).not.toContain("unsafe");
        for (const name of ["script-src", "connect-src"])
            expect(directives.get(name)).toContain(new URL(ANALYTICS).origin);
        // Cloudflare adds this one to the live pages by itself, so no file here names it.
        expect(directives.get("script-src")).toContain("https://static.cloudflareinsights.com");
        expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
    });

    it("leave a page that depends on its address or on the time to the app", () => {
        for (const path of ["404.html", "demo.html"])
            expect(files.get(path)).toContain('<div id="root"></div>');
        expect(redirects).toBe("/home / 301\n");
    });

    it("hide a custom element until its script runs", async () => {
        const css = await Bun.file(join(ROOT, "web/style.css")).text();
        const outer = [...files.values()].flatMap((html) => {
            const open: string[] = [];
            return [...html.matchAll(/<(\/?)([a-z]+-[a-z-]+)[\s>]/g)].flatMap(([, end, tag]) => {
                if (end) open.pop();
                else open.push(tag!);
                return !end && open.length === 1 ? [tag!] : [];
            });
        });
        expect([...new Set(outer)]).toEqual(["ui-dialog"]);
        expect(css).toContain("ui-dialog:not(:defined) {\n    display: none;");
    });
});
