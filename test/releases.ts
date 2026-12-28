/**
 * The code of a release, ready to start beside this checkout. It is fetched from git and installed into the run's
 * temporary folder: under a second with Bun's cache warm, as it is right after `bun install`.
 */
import { $ } from "bun";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
/** What git prints, or nothing when it fails. */
const git = async (...args: string[]) => {
    const done = await $`git ${args}`.cwd(ROOT).quiet().nothrow();
    return done.exitCode === 0 ? done.stdout.toString().trim() : "";
};
const RELEASE = /^([0-9a-f]+)\trefs\/tags\/(v\d+\.\d+\.\d+)$/gm;

/**
 * The newest release that is not the checked out commit. CI has no tags, so they are asked for at the remote; the
 * local ones serve without a network.
 */
export async function lastRelease(): Promise<string> {
    const listed =
        (await git("ls-remote", "--tags", "--refs", "origin", "v*")) ||
        (await git("for-each-ref", "--format=%(objectname)%09%(refname)", "refs/tags/v*"));
    const head = await git("rev-parse", "HEAD");
    const newest = [...listed.matchAll(RELEASE)]
        .filter(([, commit]) => commit !== head)
        .map(([, , tag]) => tag!)
        .sort(Bun.semver.order)
        .at(-1);
    if (!newest) throw new Error('no release tag found: run "git fetch --tags" once');
    return newest;
}

/** A folder with the release as it is run: its source, its own dependencies and what Brick generates for it. */
export async function checkoutOf(tag: string): Promise<string> {
    if (!(await git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`))) {
        // `--depth` in a full clone would cut its history off.
        const shallow = (await git("rev-parse", "--is-shallow-repository")) === "true";
        const depth = shallow ? ["--depth=1"] : [];
        await $`git fetch --quiet --no-tags ${depth} origin +refs/tags/${tag}:refs/tags/${tag}`
            .cwd(ROOT)
            .quiet();
    }
    const dir = mkdtempSync(join(tmpdir(), `wakebird-${tag}-`));
    await $`git archive ${tag} | tar -x -C ${dir}`.cwd(ROOT).quiet();
    await $`${process.execPath} install --frozen-lockfile --production --ignore-scripts`
        .cwd(dir)
        .quiet();
    await $`${process.execPath} run contract`.cwd(dir).quiet();
    return dir;
}
