/**
 * Takes the stills of `.github/readme` in light and dark from a running app, with fresh sample data:
 *
 *     bun scripts/screenshots.ts [--out <folder>]
 *
 * DATABASE_URL and BASE_URL are those of the app (`bun run dev`, or `bun run start` after a build), which runs with
 * UPTIME_EDITION=self-hosted, so that the sidebar shows all there is. The browser is
 * not a dependency: PLAYWRIGHT_CORE is the folder of an installed playwright-core, and CHROMIUM a Chromium program.
 * Without them, the script looks for `playwright-core` as a package and lets it find its own browser.
 *
 * `agent.gif` is not made here. CONTRIBUTING.md says how it was made.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { eq, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { statusPages } from "../src/schema";
import { DESIGNS, type DesignId } from "../web/shared/designs";
import { seed } from "./demo";

const { values } = parseArgs({ options: { out: { type: "string" } } });
const out = values.out ?? join(import.meta.dir, "../.github/readme");
const baseURL = process.env.BASE_URL || "http://localhost:5179";
const databaseUrl = process.env.DATABASE_URL;

const SCHEMES = ["light", "dark"] as const;
type Scheme = (typeof SCHEMES)[number];
/** The app at 1280 wide, saved at 1600. */
const APP = { width: 1280, scale: 1.25 };
/** The themes picture, three status pages a row, and the window each one is taken in. */
const THEMES: DesignId[] = ["midnight", "hello", "paper", "banner", "headline", "grid"];
const SHEET = { width: 1600, height: 908 };
const PAGE = { width: 1040, height: 780 };
/** As good as the pictures need, for a file of some tens of kilobytes. */
const QUALITY = 0.82;

async function main() {
    if (!databaseUrl) throw new Error("Set DATABASE_URL (see .env.example).");
    const instance = await fetch(new URL("/api/uptime/instance", baseURL))
        .then((answer) => (answer.ok ? (answer.json() as Promise<{ edition: string }>) : null))
        .catch(() => null);
    if (!instance) throw new Error(`No app answers at ${baseURL}. Start it, or set BASE_URL.`);
    if (instance.edition !== "self-hosted")
        throw new Error("Start the app with UPTIME_EDITION=self-hosted.");

    const { chromium } = await import(process.env.PLAYWRIGHT_CORE || "playwright-core").catch(
        () => {
            throw new Error("Set PLAYWRIGHT_CORE to the folder of an installed playwright-core.");
        },
    );
    mkdirSync(out, { recursive: true });

    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
    // Only what was added is removed: after a refusal nothing may be written, and its reason must be what is said.
    let added = false;
    try {
        for (const scheme of SCHEMES) {
            // Fresh for each, so that both themes show the same ages: "Down for 4 min" in the one, and in the other.
            const { state } = await seed(databaseUrl, {
                baseURL,
                password: process.env.DEMO_PASSWORD || undefined,
            });
            await addThemePages();
            added = true;
            await shoot(browser, state, scheme);
        }
    } finally {
        await browser.close();
        if (added) await removeThemePages();
    }
}

/** One status page for each theme, with everything up: the sample page has the monitor that is down. */
async function withDatabase(run: (db: any) => Promise<unknown>) {
    const client = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
    try {
        await run(drizzle({ client }));
    } finally {
        await client.end();
    }
}

const addThemePages = () =>
    withDatabase(async (db) => {
        const [sample] = await db.select().from(statusPages).where(eq(statusPages.id, "demo-p1"));
        const groups = [
            { name: "App", monitorIds: ["demo-m1", "demo-m2", "demo-m4"] },
            { name: "Infrastructure", monitorIds: ["demo-m5", "demo-m6", "demo-m8"] },
        ];
        await db.insert(statusPages).values(
            THEMES.map((design) => ({
                ...sample,
                id: `demo-t-${design}`,
                slug: `acme-${design}`,
                groups,
                design,
                // The button floats over the small pictures.
                showPoweredBy: false,
            })),
        );
    });

const removeThemePages = () =>
    withDatabase((db) => db.delete(statusPages).where(like(statusPages.id, "demo-t-%")));

async function shoot(browser: any, state: unknown, scheme: Scheme) {
    const open = async (width: number, height: number, scale = 1) => {
        const context = await browser.newContext({
            viewport: { width, height },
            deviceScaleFactor: scale,
            colorScheme: scheme,
            reducedMotion: "reduce",
            locale: "en-US",
            storageState: state,
        });
        return context.newPage();
    };
    /** Goes to a page and waits for what says it is drawn, its fonts included. */
    const show = async (page: any, path: string, ready: string) => {
        await page.goto(new URL(path, baseURL).href);
        await page.locator(ready).first().waitFor();
        await page.evaluate("document.fonts.ready.then(() => null)");
        await page.waitForTimeout(500);
    };
    // The browser writes WebP itself, so no other program is needed. In an empty page: the app's content policy
    // would refuse the picture as a data address.
    const converter = await open(100, 100);
    const save = async (page: any, name: string) => {
        const png: Buffer = await page.screenshot({ animations: "disabled" });
        const webp: string = await converter.evaluate(
            async ([data, quality]: [string, number]) => {
                const image = new Image();
                image.src = `data:image/png;base64,${data}`;
                await image.decode();
                const canvas = document.createElement("canvas");
                canvas.width = image.width;
                canvas.height = image.height;
                canvas.getContext("2d")!.drawImage(image, 0, 0);
                return canvas.toDataURL("image/webp", quality).split(",")[1]!;
            },
            [png.toString("base64"), QUALITY],
        );
        const file = join(out, `${name}-${scheme}.webp`);
        writeFileSync(file, Buffer.from(webp, "base64"));
        console.log(file);
    };

    const dashboard = await open(APP.width, 800, APP.scale);
    await show(dashboard, "/", "a.monitor-name");
    await save(dashboard, "dashboard");

    const monitor = await open(APP.width, 921, APP.scale);
    await show(monitor, "/monitors/demo-m3", "text=Where the time goes");
    await save(monitor, "monitor");

    const channels = await open(APP.width, 800, APP.scale);
    await show(channels, "/notifications", "text=On call");
    await channels.getByRole("button", { name: "Add channel" }).click();
    await channels.getByText("Apprise").waitFor();
    await channels.mouse.move(0, 0);
    await channels.waitForTimeout(500);
    await save(channels, "channels");

    const tiles: { name: string; data: string }[] = [];
    const themed = await open(PAGE.width, PAGE.height);
    for (const design of THEMES) {
        await show(themed, `/status/acme-${design}`, "text=Acme status");
        const png: Buffer = await themed.screenshot({ animations: "disabled" });
        tiles.push({ name: DESIGNS[design].name, data: png.toString("base64") });
    }
    const sheet = await open(SHEET.width, SHEET.height);
    await sheet.setContent(sheetOf(tiles, scheme), { waitUntil: "load" });
    await save(sheet, "themes");
}

/** Its own background, because GitHub can be dark while the system is light. */
function sheetOf(tiles: { name: string; data: string }[], scheme: Scheme) {
    const [paper, ink, edge] =
        scheme === "light" ? ["#ffffff", "#1f2328", "#d1d9e0"] : ["#0d1117", "#f0f6fc", "#3d444d"];
    const figures = tiles.map(
        ({ name, data }) =>
            `<figure><img src="data:image/png;base64,${data}" alt=""><figcaption>${name}</figcaption></figure>`,
    );
    return `<!doctype html><style>
        body { margin: 0; padding: 28px; background: ${paper}; color: ${ink};
            display: grid; grid-template-columns: repeat(3, 1fr); gap: 0 25px;
            font: 600 24px/30px -apple-system, "Segoe UI", sans-serif; }
        figure { margin: 0; height: 441px; }
        img { display: block; box-sizing: border-box; width: 100%; aspect-ratio: 4 / 3;
            border: 2px solid ${edge}; border-radius: 14px; }
        figcaption { margin: 13px 2px 0; }
    </style>${figures.join("")}`;
}

try {
    await main();
} catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
}
