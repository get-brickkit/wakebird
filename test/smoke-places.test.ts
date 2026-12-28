import { describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compiled } from "../scripts/smoke/places";

describe("the smoke test of a compiled build", () => {
    it("says at the start that the build has no drizzle/ and dist/ beside it", async () => {
        const server = join(tmpdir(), "no-such-checkout/out/server");
        // Nothing listens here: it stops before it asks for the database.
        const database = "postgresql://nobody@127.0.0.1:1/wakebird_smoke";
        await expect(compiled(database, [server])).rejects.toThrow("needs drizzle/ and dist/ in");
    });
});
