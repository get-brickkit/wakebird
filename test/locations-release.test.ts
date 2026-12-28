import { expect, it } from "bun:test";
import { describeDatabase } from "./db";
import { LIMIT, PRIVATE, startLocations } from "./locations-system";
import { lastRelease } from "./releases";

/**
 * A location of an older release keeps working with a new server, and the other way round: people upgrade one at a
 * time. A change that means to break this, such as a new `PROTOCOL`, has to change this test and say so.
 */
describeDatabase("a server and a location of different releases", () => {
    /** The site fails, and each of the three places has to say so: a result that the server refuses is "no answer". */
    const allThreeReport = async (releases: { server?: string; bom?: string }) => {
        const s = await startLocations({ mumbai: PRIVATE, rule: "most", releases });
        try {
            s.web.status = 500;
            const everyone = "Down from This server, Frankfurt and Mumbai: ";
            let error = "";
            // A busy machine can keep a location past the end of a round, so it gets two more.
            for (let round = 0; round < 3 && !error.startsWith(everyone); round++)
                error = (await s.verdict(false)).error;
            expect(error).toStartWith(everyone);
        } finally {
            await s.stop();
        }
    };

    it(
        "takes a location of the last release",
        async () => {
            await allThreeReport({ bom: await lastRelease() });
        },
        LIMIT * 3,
    );

    it(
        "has a location of its own release report to a server of the last one",
        async () => {
            await allThreeReport({ server: await lastRelease() });
        },
        LIMIT * 3,
    );
});
