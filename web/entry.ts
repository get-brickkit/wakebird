import "@ui-sdk/web/dialog";
import "@ui-sdk/web/menu";
import "@ui-sdk/web/select";
import { Runtime } from "foldkit";
import { Message, Model, init, initStaticSite, subscriptions, update, view } from "./app";
import { copyText } from "./browser";
import { installDitherSheet } from "./dither";
import { styleNonce } from "./nonce";
import { DRAWN_BY, isDrawn, onStaticSite } from "./static-site";

installDitherSheet(styleNonce());

document.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-copy-code]");
    const text = button?.closest(".code")?.querySelector("pre")?.textContent;
    if (!button || text == null) return;
    const say = (label: string) => {
        button.textContent = label;
        setTimeout(() => (button.textContent = "Copy"), 1500);
    };
    copyText(text).then(
        () => say("Copied"),
        () => say("Not copied"),
    );
});

const app = Runtime.makeApplication({
    Model,
    init: onStaticSite() ? initStaticSite : init,
    update,
    view,
    subscriptions,
    routing: {
        onUrlRequest: (request) => Message.ClickedLink({ request }),
        onUrlChange: (url) => Message.ChangedUrl({ url }),
    },
    container: document.getElementById("root"),
});
if (isDrawn()) Runtime.hydrate(app, { buildId: DRAWN_BY });
else Runtime.run(app);
