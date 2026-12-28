import { Context } from "effect";

export type Caller = {
    user: { id: string; write?: boolean };
    org: { id: string; role: string };
};
export class Actor extends Context.Service<Actor, Caller>()("uptime/Actor") {}

/** The id for the row that a call creates, chosen by our own code before it is written. A request cannot set it. */
export const NewId = Context.Reference<string | undefined>("uptime/NewId", {
    defaultValue: () => undefined,
});

export const mcpCallers = new WeakMap<Request, Caller>();
