import { describe, expect, it } from "bun:test";
import { Html } from "foldkit";
import { Option } from "effect";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEPLOYS } from "../web/deploy";
import { DOCS, docBySlug } from "../web/docs";
import { GUIDES } from "../web/guides";
import { renderPage } from "../web/markdown";
import {
    SESSION,
    emptyModel,
    init,
    initStaticSite,
    screenOf,
    update,
    view,
    type ModelType,
} from "../web/app";
import { AppRoute, needsAccount, urlToRoute } from "../web/route";
import { CHANNEL_KINDS } from "../web/shared/channel-kinds";

const url = (pathname: string) => ({
    protocol: "http:",
    host: "localhost",
    port: Option.none(),
    pathname,
    search: Option.none(),
    hash: Option.none(),
});

const textOf = (model: ModelType): { title: string; text: string } => {
    const doc = view(model, Html.inertHtml as never);
    const out: string[] = [];
    const walk = (n: any) => {
        if (!n) return;
        if (typeof n.text === "string") out.push(n.text);
        for (const c of n.children ?? []) walk(c);
    };
    walk(doc.body);
    return { title: doc.title, text: out.join("\n") };
};

const out = (route: AppRoute): ModelType => ({
    ...emptyModel(route, 0),
    session: SESSION.SignedOut,
    instance: {
        edition: "cloud",
        signUpOpen: true,
        setupNeeded: false,
        appUrl: "https://app.test",
        domainSlug: null,
        passwordSignIn: true,
        agentSignIn: true,
        providers: [],
    },
});

describe("docs", () => {
    it("are public routes", () => {
        expect(urlToRoute(url("/docs"))._tag).toBe("Docs");
        expect(urlToRoute(url("/docs/monitors"))).toMatchObject({ _tag: "Doc", slug: "monitors" });
        expect(needsAccount(AppRoute.Docs())).toBe(false);
        expect(needsAccount(AppRoute.Doc({ slug: "monitors" }))).toBe(false);
        expect(screenOf(out(AppRoute.Doc({ slug: "monitors" })))).toBe("Doc");
    });

    it("list every page in the index", () => {
        const { title, text } = textOf(out(AppRoute.Docs()));
        expect(title).toBe("Docs · Wakebird");
        for (const d of DOCS) expect(text).toContain(d.title);
    });

    it("give each page its own title and heading", () => {
        for (const d of DOCS) {
            const page = textOf(out(AppRoute.Doc({ slug: d.slug })));
            expect(page.title).toBe(`${d.title} · Wakebird Docs`);
            expect(page.text).toContain(d.summary);
        }
        expect(new Set(DOCS.map((d) => d.slug)).size).toBe(DOCS.length);
    });

    it("answer an unknown page as not found", () => {
        expect(docBySlug("nagios")).toBeUndefined();
        expect(textOf(out(AppRoute.Doc({ slug: "nagios" }))).text).toContain("Page not found");
    });

    it("link only to pages that exist", () => {
        const slugs = new Set(DOCS.map((d) => d.slug));
        for (const d of DOCS)
            for (const [, slug] of d.md.matchAll(/\]\(\/docs\/([a-z-]+)\)/g))
                expect(slugs.has(slug!)).toBe(true);
    });

    /** The address of each page with text, and the HTML that is drawn there. */
    const pages = new Map<string, string>();
    for (const path of [
        "/docs",
        ...DOCS.map((d) => `/docs/${d.slug}`),
        "/guides",
        "/guides/self-hosting",
        ...GUIDES.map((g) => `/guides/${g.slug}`),
        ...DEPLOYS.map((d) => `/guides/deploy-${d.slug}`),
        "/changelog",
    ]) {
        const out_: string[] = [];
        const walk = (n: any) => {
            const { innerHTML, id, href } = { ...n?.data?.props, ...n?.data?.attrs };
            if (id) out_.push(`<i id="${id}">`);
            if (href) out_.push(`<a href="${href}">`);
            if (innerHTML) out_.push(innerHTML);
            for (const c of n?.children ?? []) walk(c);
        };
        walk(view(out(urlToRoute(url(path))), Html.inertHtml as never).body);
        pages.set(path, out_.join("\n"));
    }
    const idsOf = (html: string) => [...html.matchAll(/ id="([^"]*)"/g)].map((m) => m[1]!);

    it("have a heading for every link to a section", () => {
        const links: [from: string, to: string, id: string][] = [];
        for (const [path, html] of pages)
            for (const [, to, id] of html.matchAll(
                /href="(?:https:\/\/wakebird\.dev)?(\/[^"#]*)?#([^"]+)"/g,
            ))
                links.push([path, to ?? path, decodeURIComponent(id!)]);
        // Links to the docs from the rest of the app and from files that are read elsewhere.
        const root = join(import.meta.dir, "..");
        const files = [
            ...new Bun.Glob(
                "{README.md,CHANGELOG.md,{src,web,scripts,docker}/**/*.{ts,sh,yml}}",
            ).scanSync(root),
        ];
        for (const file of files)
            for (const [, to, id] of readFileSync(join(root, file), "utf8").matchAll(
                /(\/(?:docs|guides)\/[a-z-]+)#([\w-]+)/g,
            ))
                links.push([file, to!, id!]);
        expect(links.length).toBeGreaterThan(8);
        expect(links.filter(([, to, id]) => !idsOf(pages.get(to) ?? "").includes(id))).toEqual([]);
    });

    it("name each section once on a page", () => {
        for (const [path, html] of pages) {
            const ids = idsOf(html);
            expect([path, ids.filter((id, i) => id === "" || ids.indexOf(id) !== i)]).toEqual([
                path,
                [],
            ]);
        }
        const html = renderPage(
            "## Main\n\n## `BASE_URL` & [a link](/x)\n\n### Twice\n\n### Twice\n\n## <b>\n",
        );
        expect(idsOf(html)).toEqual(["main-1", "base_url--a-link", "twice", "twice-1", "b"]);
    });

    it("open a section from the address and from a link", () => {
        const section = { ...url("/docs/configuration"), hash: Option.some("behind-a-proxy") };
        const scroll = expect.objectContaining({
            name: "ScrollTo",
            args: { id: "behind-a-proxy" },
        });
        expect(init(section).commands).toContainEqual(scroll);
        expect(initStaticSite(section).commands).toContainEqual(scroll);
        const reached = update(out(AppRoute.Docs()), { _tag: "ChangedUrl", url: section } as never);
        expect(reached.commands).toContainEqual(scroll);
    });

    it("name every channel kind and tool", () => {
        const alerts = docBySlug("alerts")!.md;
        expect(alerts.match(/^\| [^|]+ \| [^|]+ \|$/gm)!.length - 2).toBe(CHANNEL_KINDS.length);
        const mcp = docBySlug("mcp")!.md;
        for (const tool of ["list_monitors", "setup_monitoring", "import_config", "recent_changes"])
            expect(mcp).toContain(tool);
        expect(mcp).toContain(
            "claude mcp add --transport http wakebird https://uptime.example.com/mcp",
        );
    });

    it("warn about what survives a new link, and a person who was removed", () => {
        expect(docBySlug("sign-in")!.md).toContain(
            "If someone else made your account or knows its password, reset the password first.",
        );
        for (const slug of ["sign-in", "teams"])
            expect(docBySlug(slug)!.md).toContain("check the pending invitations");
    });

    it("are linked from the bar and the footer", () => {
        const text = textOf(out(AppRoute.Guides())).text;
        expect(text.match(/Docs/g)!.length).toBeGreaterThanOrEqual(2);
    });
});
