import { Schema } from "effect";
import { read } from "../../../tools";
import { uptime } from "../uptime.service";

export const getStatusPageTool = uptime.tool(
    read({
        name: "get_status_page",
        description:
            "A status page by its slug: overall status (operational, degraded, outage, maintenance, unchecked: no location checks some of it, nodata: the state of some of it is not known, because a provider's status page cannot be read or a monitor fails during maintenance that visitors do not see, unknown: nothing has run yet), the state of each monitor by group, open incidents, maintenance windows (showOnStatusPages false: private to the team, visitors see neither its title nor its times, so do not repeat it to them) and the posts written about incidents.",
        input: Schema.Struct({
            slug: Schema.String.check(Schema.isMaxLength(63)).annotate({
                description: "The page's slug, from the status page address",
            }),
        }),
        execute: ({ input, orgId, api }) => api.getStatusPage(orgId, input.slug),
    }),
);
