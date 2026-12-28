import { Effect, Schema } from "effect";
import { agentsOf } from "../../../agents";
import { Actor } from "../actor";
import { Db } from "../context";
import { uptime } from "../uptime.service";

export const agents = uptime.action({
    name: "agents",
    description: "The agents the caller signed in with their own account. Nobody else's.",
    method: "GET",
    input: Schema.Struct({}),
    output: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            name: Schema.NullOr(Schema.String),
            write: Schema.Boolean,
            since: Schema.Number,
        }),
    ),
    execute: function* () {
        const db = yield* Db;
        const { user: me } = yield* Actor;
        return yield* Effect.promise(() => agentsOf(db, me.id));
    },
});
