import { lookOf, type LookSettings } from "../web/shared/designs";

export interface PageImages extends LookSettings {
    logoUrl: string;
}

const HOST = /^https:\/\/[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?(?::\d+)?$/;

/**
 * The host, not the whole address: a long address would not fit in the header buffer of some proxies.
 * A host may hold `;`, `,` or `*`, which mean something else in a policy, so only a plain one gets in.
 */
const hostOfImage = (url: string): string[] => {
    const origin = URL.canParse(url) ? new URL(url).origin : "";
    return HOST.test(origin) ? [origin] : [];
};

/**
 * What a status page may load: the browser enforces it, also for custom CSS that got past `safeCss`.
 * Without `frame-ancestors`, because a page may be embedded in any site. `'self'` is the address the visitor
 * sees, so it is right on a custom domain and behind a proxy, with http or https.
 */
export const pagePolicy = (nonce: string, page: PageImages | null): string => {
    const images = page ? [page.logoUrl, lookOf(page).headerUrl].flatMap(hostOfImage) : [];
    return [
        "default-src 'none'",
        "script-src 'self'",
        `style-src 'self' 'nonce-${nonce}' https://fonts.googleapis.com/css2`,
        // Custom CSS may carry a font or an image in itself, or name one on this server.
        "font-src 'self' data: https://fonts.gstatic.com",
        ["img-src 'self' data:", ...new Set(images)].join(" "),
        "connect-src 'self'",
        "form-action 'none'",
        "base-uri 'none'",
    ].join("; ");
};
