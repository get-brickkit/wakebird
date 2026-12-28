import { AppRoute, urlToRoute } from "./route";
import type { Instance } from "./schemas";
import type { Url } from "foldkit/url";

/** The parts of the UI library add their styles in a way that needs no nonce when a page says that it has none. */
export const NO_NONCE = `<meta property="csp-nonce" nonce="" />`;

/**
 * wakebird.dev is this app as plain files, with no Wakebird server behind it. site/pages.ts puts this mark in
 * each of its HTML files. A server that people run never sends it, and there nothing here applies.
 */
export const STATIC_SITE_MARK = `<meta name="wakebird-static-site" />`;

export const onStaticSite = (): boolean =>
    globalThis.document?.querySelector('meta[name="wakebird-static-site"]') != null;

/**
 * The page and the app that takes it over must come from one build. Each HTML file names its script by the hash of
 * its content, so they do, and Foldkit's own check only has to find the same word on both sides.
 */
export const DRAWN_BY = "wakebird-site";

/** Foldkit puts this on the page it draws at build time. */
export const isDrawn = (): boolean => document.querySelector("[data-foldkit-app]") !== null;

/** What there is to know about the server when there is none, so that nothing waits for an answer. */
export const STATIC_SITE = {
    edition: "static-site",
    signUpOpen: false,
    setupNeeded: false,
    appUrl: "/",
    domainSlug: null,
    passwordSignIn: true,
    agentSignIn: false,
    providers: [],
} as const satisfies typeof Instance.Type;

const PUBLIC: ReadonlySet<AppRoute["_tag"]> = new Set([
    "Home",
    "Landing",
    "Demo",
    "Changelog",
    "Guides",
    "Guide",
    "Docs",
    "Doc",
    "NotFound",
]);

/** Every other page needs a server: signing in, a monitor, a status page. */
export const staticRoute = (url: Url): AppRoute => {
    const route = urlToRoute(url);
    return PUBLIC.has(route._tag) ? route : AppRoute.NoServer();
};

/** Counts the visits of wakebird.dev, and only there. It answers to the host it came from. */
export const ANALYTICS = "https://unami.rega.run/script.js";
