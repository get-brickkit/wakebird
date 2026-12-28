/** Fails when the executable in the first image is much larger than the one in the second, the last release. */
import { $ } from "bun";

const LIMIT = 1_000_000;
const [image, last] = process.argv.slice(2);
if (!image || !last)
    throw new Error("Usage: executable-size.ts <image> <image of the last release>");

const sizeIn = async (name: string) => {
    const bytes = Number(
        await $`docker run --rm --entrypoint stat ${name} -c %s /app/wakebird`.text(),
    );
    if (!(bytes > 0)) throw new Error(`Could not read the size of the executable in ${name}`);
    return bytes;
};
const mb = (bytes: number) => `${(bytes / 1e6).toFixed(2)} MB`;

const [size, before] = [await sizeIn(image), await sizeIn(last)];
const accepted = Number(process.env.ACCEPTED_BYTES ?? 0);
if (Number.isNaN(accepted)) throw new Error("ACCEPTED_BYTES is not a number");
console.log(`The executable has ${mb(size)}. In ${last} it has ${mb(before)}.`);
if (size > Math.max(before, accepted) + LIMIT) {
    console.error(
        `::error title=The executable grew by ${mb(size - before)}::It has ${mb(size)}, and ${mb(before)} in ${last}. CONTRIBUTING.md, "The executable", says where to look. To accept it, set ACCEPTED_BYTES in .github/workflows/ci.yml to ${size}.`,
    );
    process.exit(1);
}
