/** Browsers offer passkeys only on https and on localhost. */
export const passkeysWork = (): boolean =>
    typeof window === "undefined" || window.isSecureContext !== false;

/** `navigator.clipboard` exists only on https and on localhost. Elsewhere the older way copies what is selected. */
export async function copyText(text: string): Promise<void> {
    if (navigator.clipboard) return navigator.clipboard.writeText(text);
    const before = document.activeElement;
    const field = document.createElement("textarea");
    field.value = text;
    field.readOnly = true;
    field.style.position = "fixed";
    field.style.opacity = "0";
    // An open dialog keeps the focus inside it.
    (before?.closest("[role=dialog]") ?? document.body).append(field);
    field.select();
    const copied = document.execCommand("copy");
    field.remove();
    if (before instanceof HTMLElement) before.focus({ preventScroll: true });
    if (!copied) throw new Error("Your browser did not allow copying. Select the text instead.");
}
