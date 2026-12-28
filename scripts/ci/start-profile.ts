/**
 * Fails when scripts/start.order no longer fits the app in the folder that `brick build` wrote. Bun skips what it does
 * not find in the profile, without a word, and the server then reads more of the executable into memory.
 */
import { existsSync } from "node:fs";
import { basename, join } from "node:path";

const LEAST = 0.9;
const [folder, order = join(import.meta.dir, "../start.order")] = process.argv.slice(2);
if (!folder) throw new Error("Usage: start-profile.ts <folder of the build> [profile]");

function stop(reason: string): never {
    console.error(`::error title=The start profile does not fit::${reason}`);
    process.exit(1);
}

const lines = (await Bun.file(order).text()).split("\n");
const entry = lines.find((line) => line.startsWith("E "))?.slice(2);
if (!entry)
    stop("scripts/start.order names no bundle. Record a new one: bun scripts/record-start.ts");
const bundle = basename(entry);
// Brick deletes the bundle and keeps its source map.
const map = join(folder, `${bundle}.map`);
if (!existsSync(map))
    stop(
        `scripts/start.order is for a bundle named ${bundle}, and Brick wrote none of that name to ${folder}. If only the name changed, correct it in the "E" and "M" lines. Otherwise record a new one: bun scripts/record-start.ts`,
    );

// The words of the source files stand in for the functions of the bundle, so one that only the bundler dropped still
// counts. A large change of the code shows all the same.
const { sourcesContent } = (await Bun.file(map).json()) as { sourcesContent: (string | null)[] };
const words = new Set(sourcesContent.flatMap((source) => source?.match(/[\w$]+/g) ?? []));
// "F <module> <function> <kind> <hash> <line:column> <name>". Bun finds a function by its name first.
const module = lines.find((line) => line.startsWith("M ") && line.endsWith(` ${entry}`));
const functions = `F ${module?.split(" ")[1]} `;
const names = new Set(
    lines
        .filter((line) => line.startsWith(functions))
        .map((line) => line.split(" ").slice(6).join(" ").trim())
        .filter(Boolean),
);
// The bundler puts a number behind a name that two modules have.
const known = (word: string) => words.has(word) || words.has(word.replace(/\d+$/, ""));
const found = [...names].filter((name) => (name.match(/[\w$]+/g) ?? []).every(known)).length;
const share = names.size ? found / names.size : 0;
const result = `${found} of the ${names.size} functions in scripts/start.order are still in the app's source (${Math.floor(share * 100)}%)`;
if (share < LEAST)
    stop(
        `${result}, and ${LEAST * 100}% are needed. Record a new one: bun scripts/record-start.ts`,
    );
console.log(result);
