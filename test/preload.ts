import { afterAll, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEachTest } from "./after-each";
import { TEST_DATABASE_URL, watchDatabase } from "./db";

// A setting of the app in the shell, or in .env, would change what a test sees: each test sets what it needs. The
// names are all that the code or .env.example mentions, so a new setting needs no list here.
const root = join(import.meta.dir, "..");
const code = [".env.example", ...new Bun.Glob("src/**/*.ts").scanSync(root)]
    .map((file) => readFileSync(join(root, file), "utf8"))
    .join("\n");
const named = new Set<string>(code.match(/\b[A-Z][A-Z0-9_]*\b/g));
// The code puts some names together, such as `${prefix}_CLIENT_ID`.
const endings = code.match(/(?<=\})_[A-Z0-9_]+(?=`)/g) ?? [];
const isSetting = (name: string) =>
    named.has(name) ||
    endings.some((end) => name.endsWith(end) && named.has(name.slice(0, -end.length))) ||
    // Read by the framework.
    name === "PORT" ||
    name.startsWith("BRICK_");
/** What the machine and the tests need, though the code names some of it. */
const KEPT = /^(PATH|HOME|USER|USERNAME|CI|TEST_DATABASE_URL|NODE_EXTRA_CA_CERTS|PG(?!SSL).*)$/;
for (const name of Object.keys(process.env))
    if (isSetting(name) && !KEPT.test(name)) delete process.env[name];
process.env.NODE_ENV = "test";
// "./db" read it before the loop, maybe from DATABASE_URL, and a child test run needs it too.
if (TEST_DATABASE_URL) process.env.TEST_DATABASE_URL = TEST_DATABASE_URL;

await watchDatabase();
afterEach(async () => {
    for (const run of afterEachTest) await run();
});

// Generated and not in git. `bun run test` makes it, and `bun test` alone in a fresh checkout would not find it.
if (!existsSync(join(root, "_brick/contract.ts"))) {
    const made = Bun.spawnSync([process.execPath, "run", "contract"], {
        cwd: root,
        // Without it a child gets the environment as it was before the settings were cleared.
        env: process.env,
    });
    if (!made.success) {
        console.error(
            `"bun run contract" failed, and the tests need what it makes.\n${made.stderr}`,
        );
        process.exit(1);
    }
}

const gone = (pid: number) => {
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
};

// A temporary folder for each run: runs side by side would otherwise see, and delete, each other's files. Its name
// holds the process, so that a later run can remove what a killed one left.
const shared = tmpdir();
for (const name of readdirSync(shared)) {
    const pid = /^wakebird-test-(\d+)-/.exec(name)?.[1];
    if (!pid || !gone(Number(pid))) continue;
    try {
        rmSync(join(shared, name), { recursive: true, force: true });
    } catch {
        // Another user's, in a shared /tmp: theirs to remove.
    }
}
const own = mkdtempSync(join(shared, `wakebird-test-${process.pid}-`));
process.env.TMPDIR = own;
afterAll(() => rmSync(own, { recursive: true, force: true }));
