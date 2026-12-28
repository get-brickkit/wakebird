/**
 * Runs test files again and again beside something that keeps the cores busy, to find a test that only a calm machine
 * passes. Stops at the first failure, after REPEAT_ROUNDS rounds, or when the time is over, which is no failure.
 *
 *     bun scripts/ci/repeat-tests.ts test/api.test.ts
 */
import { availableParallelism } from "node:os";
import { join } from "node:path";

const files = process.argv.slice(2);
if (files.length === 0) {
    console.error("Name the test files to repeat.");
    process.exit(1);
}
const rounds = Number(process.env.REPEAT_ROUNDS ?? 10);
const limitMs = Number(process.env.REPEAT_LIMIT_SEC ?? 360) * 1000;
const busy = Number(process.env.REPEAT_BUSY ?? availableParallelism());

const runner = join(import.meta.dir, "../test.ts");
const started = Date.now();
// Each ends by itself soon after the limit, also when this script is killed.
const loops = Array.from({ length: busy }, () =>
    Bun.spawn([
        process.execPath,
        "-e",
        `const end = Date.now() + ${limitMs}; while (Date.now() < end);`,
    ]),
);

let done = 0;
let failed = false;
while (done < rounds && !failed) {
    const left = started + limitMs - Date.now();
    if (left <= 0) break;
    const round = Bun.spawn([process.execPath, runner, ...files], {
        stdout: "pipe",
        stderr: "pipe",
    });
    const said = Promise.all([
        new Response(round.stdout).text(),
        new Response(round.stderr).text(),
    ]);
    let late = false;
    const timer = setTimeout(() => {
        late = true;
        round.kill();
    }, left);
    const code = await round.exited;
    clearTimeout(timer);
    const output = (await said).join("");
    // A round that was cut off calls the files that it stopped failed, so only a test that failed before counts.
    failed = late ? /^\(fail\) /m.test(output) : code !== 0;
    if (late && !failed) break;
    console.log(output);
    if (!failed) done++;
}
for (const loop of loops) loop.kill();

const seconds = Math.round((Date.now() - started) / 1000);
if (failed) console.error(`Failed in round ${done + 1} of ${rounds}, with ${busy} busy loops.`);
else if (done < rounds)
    console.log(
        `The time is over: ${done} of ${rounds} rounds passed in ${seconds} s, and none failed.`,
    );
else console.log(`All ${rounds} rounds passed in ${seconds} s, with ${busy} busy loops.`);
process.exit(failed ? 1 : 0);
