/** The server lets a page use only the `<style>` elements that carry this. The static site and the dev server have none. */
export const styleNonce = (): string =>
    globalThis.document?.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')?.nonce ?? "";

/** The server puts this in a document that came with the policy of a status page, not with that of the app. */
export const PAGE_POLICY_MARK = `<meta name="wakebird-page-policy" />`;

export const hasPagePolicy = (): boolean =>
    globalThis.document?.querySelector('meta[name="wakebird-page-policy"]') != null;
