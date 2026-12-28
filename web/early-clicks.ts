/**
 * The static site shows its pages before the app runs. A link works by itself by then, and a button does not:
 * this keeps the buttons that were clicked, and the app clicks each of them once when it is ready.
 */
export const EARLY_CLICKS_SCRIPT = `globalThis.earlyClicks=new Set;addEventListener("click",(e)=>{const b=e.target.closest("button");if(b)globalThis.earlyClicks?.add(b)})`;
export const KEEP_EARLY_CLICKS = `<script>${EARLY_CLICKS_SCRIPT}</script>`;

type Kept = typeof globalThis & { earlyClicks?: Set<HTMLElement> };

export const replayEarlyClicks = (page: Kept = globalThis): void => {
    const kept = page.earlyClicks;
    delete page.earlyClicks;
    for (const button of kept ?? []) button.click();
};
