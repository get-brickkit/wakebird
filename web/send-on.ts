/** One tab is sent on once. A proxy that sends it back would otherwise do so without end. */
const keyOf = (slug: string) => `wakebird.sent-on.${slug}`;

type Tab = { storage: () => Storage; location: Pick<Location, "search" | "hash" | "replace"> };
const thisTab: Tab = {
    storage: () => sessionStorage,
    get location() {
        return location;
    },
};

/**
 * Opens a status page at the address that comes with its policy, in place of this one, so that "back" does not
 * lead here again. False when this tab was sent on before, or cannot remember it.
 */
export const sendOn = (slug: string, tab: Tab = thisTab): boolean => {
    try {
        const storage = tab.storage();
        if (storage.getItem(keyOf(slug)) !== null) return false;
        storage.setItem(keyOf(slug), "1");
        if (storage.getItem(keyOf(slug)) === null) return false;
    } catch {
        return false;
    }
    tab.location.replace(`/status/${slug}${tab.location.search}${tab.location.hash}`);
    return true;
};

/** The document came with its policy, so the way there works, also when its data cannot be loaded now. */
export const arrived = (slug: string, policy: boolean, storage = thisTab.storage): void => {
    if (!policy) return;
    try {
        storage().removeItem(keyOf(slug));
    } catch {
        // Nothing was remembered.
    }
};
