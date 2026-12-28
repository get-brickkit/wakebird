import { createHash } from "node:crypto";
import { lookOf, type LookSettings } from "../web/shared/designs";

export interface PageImages extends LookSettings {
    logoUrl: string;
}

const HOST = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?(?::\d+)?$/;

/** Where services that many logos come from send the browser on to. It checks each step of a redirect. */
const SENT_ON: [from: RegExp, to: string[]][] = [
    [
        /^(www\.)?github\.com$/,
        [
            "https://avatars.githubusercontent.com",
            "https://raw.githubusercontent.com",
            // The files in Git LFS.
            "https://media.githubusercontent.com",
            "https://release-assets.githubusercontent.com",
        ],
    ],
    [/^(commons\.wikimedia|[a-z-]+\.wikipedia)\.org$/, ["https://upload.wikimedia.org"]],
];

/** The same name with or without `www.`: sites send the browser from one to the other. */
const twin = (origin: string): string[] => {
    if (/^https:\/\/www\.[^.:]+\./.test(origin)) return [origin.replace("www.", "")];
    return /\.[a-z][a-z0-9-]*(:\d+)?$/.test(origin) ? [origin.replace("//", "//www.")] : [];
};

/**
 * The host, not the whole address: a long address would not fit in the header buffer of some proxies.
 * A host may hold `;`, `,` or `*`, which mean something else in a policy, so only a plain one gets in. Browsers do
 * not accept an underscore or an IPv6 address in a policy.
 */
const hostsOfImage = (address: string): string[] => {
    if (!URL.canParse(address)) return [];
    const { origin, hostname } = new URL(address);
    if (!HOST.test(origin)) return [];
    const further = SENT_ON.filter(([from]) => from.test(hostname)).flatMap(([, to]) => to);
    return [origin, ...twin(origin), ...further];
};

/** What every document of Wakebird has in common, with a server or without one. */
const GOOGLE_STYLES = "https://fonts.googleapis.com/css2";
const FONTS = "font-src 'self' data: https://fonts.gstatic.com";

/**
 * What the rest of the app may load: the dashboard, sign-in, the docs and the editor's preview. A page answers
 * forms by script, so `form-action` never meets the redirects of a sign-in: those are changes of the address, which
 * no directive here limits.
 */
export const appPolicy = (nonce: string, kind: AppDocument): string =>
    [
        "default-src 'self'",
        "script-src 'self'",
        `style-src 'self' 'nonce-${nonce}' ${GOOGLE_STYLES}`,
        FONTS,
        // The preview shows a logo before it is saved, so its host is not known here.
        kind === "preview" ? "img-src 'self' data: https:" : "img-src 'self' data:",
        "connect-src 'self'",
        "object-src 'none'",
        "form-action 'self'",
        "base-uri 'none'",
        ...(kind === "preview" ? ["frame-ancestors 'self'"] : []),
        ...(kind === "app" ? ["frame-ancestors 'none'"] : []),
    ].join("; ");

/**
 * `"hidden domain"`: the root under a name the server does not know. It may be the custom domain of a status page
 * behind a proxy that hides it, and such a page may be embedded in any site.
 */
export type AppDocument = "app" | "preview" | "hidden domain";

const hashOf = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

/**
 * wakebird.dev: plain files, so there is no nonce. `scripts` and `styles` are the texts of its inline elements, and
 * `analytics` are the hosts that count its visits. The pages are drawn at build time, with `style` attributes in them.
 */
export const sitePolicy = (site: {
    scripts: readonly string[];
    styles: readonly string[];
    analytics: readonly string[];
}): string =>
    [
        "default-src 'self'",
        ["script-src 'self'", ...site.scripts.map(hashOf), ...site.analytics].join(" "),
        ["style-src 'self'", ...site.styles.map(hashOf), GOOGLE_STYLES].join(" "),
        "style-src-attr 'unsafe-inline'",
        FONTS,
        "img-src 'self' data:",
        ["connect-src 'self'", ...site.analytics].join(" "),
        "object-src 'none'",
        "form-action 'self'",
        // Foldkit sets one, to the page's own address, in the document where it compares a drawn page with its own.
        "base-uri 'self'",
        "frame-ancestors 'none'",
    ].join("; ");

/**
 * What a status page may load: the browser enforces it, also for custom CSS that got past `safeCss`.
 * Without `frame-ancestors`, because a page may be embedded in any site. `'self'` is the address the visitor
 * sees, so it is right on a custom domain and behind a proxy, with http or https.
 */
export const pagePolicy = (nonce: string, page: PageImages | null): string => {
    const images = page ? [page.logoUrl, lookOf(page).headerUrl].flatMap(hostsOfImage) : [];
    return [
        "default-src 'none'",
        "script-src 'self'",
        `style-src 'self' 'nonce-${nonce}' ${GOOGLE_STYLES}`,
        // Custom CSS may carry a font or an image in itself, or name one on this server.
        FONTS,
        ["img-src 'self' data:", ...new Set(images)].join(" "),
        "connect-src 'self'",
        "form-action 'none'",
        "base-uri 'none'",
    ].join("; ");
};
