import { defineConfig } from "@brickkit/cli/config";
import { leaveOut } from "./scripts/leave-out";

// Bun features no code here calls. The list keeps them out even when a dependency holds on to the whole global object.
// Calling one throws ERR_FEATURE_REMOVED in the executable, and `bun test` does not see it. So take its name out of this
// list before you use it. REDIS_URL needs "redis" and the monitors need "brotli", so those two stay.
// Bun also keeps a feature when any text in the app has its name as a word, because a dependency calls methods by names
// that are known only at run time. The word "expect" in one message brought in bun:test, 2.9 MB. A name in this list
// stays out whatever the texts say.
const UNUSED = [
    "archive",
    "bun-info",
    "color",
    "cron",
    "diff",
    "fs-router",
    "html-rewriter",
    "http3",
    "image",
    "intl-segmenter",
    "json5",
    "jsonc",
    "macros",
    "markdown",
    "module-graph",
    "native-code",
    "plugin",
    "secrets",
    "shell",
    "sql",
    "temporal",
    "test",
    "toml",
    "webassembly",
    "websocket",
    "webview",
    "xml",
];

// Parts of Brick that Wakebird never uses, in no edition and with no environment variable. Using one stops the build or
// the start, so take its name out first. Nothing asks for the OpenAPI document: docs are off, and brick gen reads the source.
const UNUSED_BRICK = [
    "brick:files",
    "brick:openapi",
    "brick:plugins",
    "brick:sockets",
    "brick:telemetry",
    "brick:webhooks",
    "brick:workflows",
];

export default defineConfig({
    entry: "src/app.ts",
    // The server formats dates in en-US only. Other languages would add 5 MB to the download, and Bun exits on one that is left out.
    build: {
        compile: true,
        // Functions that nothing calls are dropped before the compiler sees them.
        bundle: true,
        trim: { locales: ["en"], remove: [...UNUSED_BRICK, ...UNUSED] },
        plugins: [leaveOut],
        // Puts what a start needs side by side, so the server reads less of the executable into memory. An old profile
        // still works: Bun skips what it no longer finds. `bun scripts/record-start.ts` records a new one.
        order: "scripts/start.order",
        recordOrder: process.env.RECORD_START === "1",
    },
    // The single-app-entry rule reads test/helpers.ts, which builds an app per test from the same service.
    lint: { presets: ["recommended", "layout"], ignore: ["test/**"] },
});
