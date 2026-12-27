/** The server lets a status page use only the `<style>` elements that carry this. Other pages have none. */
export const styleNonce = (): string =>
    globalThis.document?.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')?.nonce ?? "";
