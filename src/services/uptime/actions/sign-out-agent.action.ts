import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { signOutAgent as end } from "../../../agents";
import { Actor } from "../actor";
import { Db } from "../context";
import { uptime } from "../uptime.service";

export const signOutAgent = uptime.action({
    name: "signOutAgent",
    description: "Sign out one of the caller's own agents. It has to ask them again.",
    input: Schema.Struct({ id: Schema.String.check(Schema.isMaxLength(2000)) }),
    output: Schema.Struct({ success: Schema.Boolean }),
    execute: function* ({ input }) {
        const db = yield* Db;
        const { user: me } = yield* Actor;
        if (!(yield* Effect.promise(() => end(db, me.id, input.id))))
            return yield* new Brick.NotFound({ message: "This agent is not signed in" });
        return { success: true };
    },
});
