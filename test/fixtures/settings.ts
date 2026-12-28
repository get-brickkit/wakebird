import { it } from "bun:test";

// Run by test/harness.test.ts: what a test reads from the environment.
it("says what a test sees", () => {
    console.log(`SEEN ${JSON.stringify(process.env)}`);
});
