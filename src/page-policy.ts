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
        `style-src 'self' 'nonce-${nonce}' https://fonts.googleapis.com/css2`,
        // Custom CSS may carry a font or an image in itself, or name one on this server.
        "font-src 'self' data: https://fonts.gstatic.com",
        ["img-src 'self' data:", ...new Set(images)].join(" "),
        "connect-src 'self'",
        "form-action 'none'",
        "base-uri 'none'",
    ].join("; ");
};
