import { afterAll, beforeAll, expect, it } from "bun:test";
import { SYNC_PATH } from "../src/protocol";
import { describeDatabase } from "./db";
import { LIMIT, PRIVATE, startLocations, until } from "./locations-system";

describeDatabase("the server and two workers, as processes", () => {
    let s: Awaited<ReturnType<typeof startLocations>>;
    let mumbaiReachesTheSite = false;
    beforeAll(async () => {
        s = await startLocations({ mumbai: {}, rule: "any" });
    }, LIMIT);
    afterAll(() => s?.stop());

    /**
     * What a test needs, whichever tests ran before it: the site up, both lines whole, the rule, and a Mumbai worker
     * with or without access to the site's private address.
     */
    const given = async (rule: "any" | "most", reaches: boolean) => {
        s.web.status = 200;
        s.nets.fra.mend();
        s.nets.bom.mend();
        await s.set({ locationRule: rule });
        if (reaches === mumbaiReachesTheSite) return;
        s.workers.bom.process.kill("SIGKILL");
        s.workers.bom = s.worker("bom", reaches ? PRIVATE : {});
        mumbaiReachesTheSite = reaches;
    };

    it(
        "checks from all three, each under its own guard for private addresses",
        async () => {
            await given("any", false);
            const first = await s.verdict(false);
            expect(first.error).toBe(
                "Down from Mumbai, up from This server and Frankfurt: that address is private or reserved, so it cannot be monitored",
            );
            await s.set({ locationRule: "most" });
            await s.verdict(true);
        },
        LIMIT,
    );

    it(
        "is down when the site is, from everywhere",
        async () => {
            await given("most", true);
            s.web.status = 500;
            // The new Mumbai worker may need a moment, and until then another reason is recorded.
            const row = await until("the same reason everywhere", 150_000, async () => {
                const seen = await s.verdict(false);
                return !seen.error.includes("private") && !seen.error.includes("no answer") && seen;
            });
            expect(row).toMatchObject({
                state: "down",
                error: "Down from This server, Frankfurt and Mumbai: status 500 is outside 200-399",
            });
            s.web.status = 200;
            expect((await s.verdict(true)).state).toBe("up");
        },
        LIMIT * 2,
    );

    it(
        "does not go down when only the server can be heard: its own line may be the one that is cut",
        async () => {
            await given("most", true);
            // Alone, this test starts with a monitor that was never up.
            if ((await s.view()).state !== "up") await s.verdict(true);
            const before = await s.recorded();
            s.nets.fra.cut();
            s.nets.bom.cut();
            s.web.status = 500;
            await until("an undecided round", 120_000, async () => {
                await s.call("/api/uptime/check", { id: s.monitor });
                return (await s.view()).undecided;
            });
            expect(await s.view()).toMatchObject({ state: "up", failures: 0, unchecked: false });
            expect(await s.recorded()).toBe(before);
            s.web.status = 200;
            s.nets.fra.mend();
            s.nets.bom.mend();
            await Promise.all([s.online("fra"), s.online("bom")]);
            expect((await s.verdict(true)).state).toBe("up");
        },
        LIMIT * 2,
    );

    // The last one: it takes Mumbai away.
    it(
        "refuses the token of a removed location at once, and says so in the worker's log",
        async () => {
            expect(
                (await s.call("/api/uptime/remove-location", { id: s.places.bom.id })).status,
            ).toBe(200);
            const refused = await fetch(s.base + SYNC_PATH, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${s.places.bom.token}`,
                },
                body: JSON.stringify({ protocol: 1, slots: 1, results: [] }),
            });
            expect(refused.status).toBe(401);
            await until("the worker to say so", 30_000, async () =>
                s.workers.bom.log().includes("was the location removed?"),
            );
            expect(s.workers.bom.log()).not.toContain(s.places.bom.token);
        },
        LIMIT,
    );
});
