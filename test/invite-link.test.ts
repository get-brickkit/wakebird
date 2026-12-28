import { describe, expect, it } from "bun:test";
import { Html } from "foldkit";
import { inviteLink } from "../web/shared/invite";
import { Message, SESSION, emptyModel, update, type ModelType } from "../web/app";
import { AppRoute } from "../web/route";
import { teamPanel } from "../web/view/team";

const URL = "https://status.example.com/invite/i1";

const as = (role: string): ModelType => ({
    ...emptyModel(AppRoute.Settings({ tab: "team" }), 0),
    session: SESSION.SignedIn,
    instance: { appUrl: "https://status.example.com/" } as never,
    workspace: { org: { id: "o", name: "Acme" }, role, orgs: [], userId: "u" } as never,
    team: {
        members: [],
        invitations: [{ id: "i1", email: "new@example.com", role: "member", expiresAt: 1 }],
    },
});
const drawn = (m: ModelType) => JSON.stringify(teamPanel(Html.inertHtml as never, m));

describe("the link of a pending invitation", () => {
    it("is the server's own address, with or without a slash at its end", () => {
        for (const base of ["https://status.example.com", "https://status.example.com/"])
            expect(inviteLink(base, "i1")).toBe(URL);
    });

    it("is offered to owners and admins, above the cancellation, and not to a member", () => {
        for (const role of ["owner", "admin"]) {
            const page = drawn(as(role));
            expect(page.indexOf("Copy invite link")).toBeGreaterThan(0);
            expect(page.indexOf("Copy invite link")).toBeLessThan(
                page.indexOf("Cancel invitation"),
            );
        }
        expect(drawn(as("member"))).not.toContain("Copy invite link");
    });

    it("is not offered once the invitation has expired", () => {
        const page = drawn({ ...as("owner"), now: 1 });
        expect(page).toContain("Expired.");
        expect(page).not.toContain("Copy invite link");
        expect(page).toContain("Cancel invitation");
    });

    it("says that it was copied, and shows the link when the browser refuses", () => {
        const copy = Message.ClickedCopy({ id: "invite:i1", text: URL });
        const asked = update(as("owner"), copy);
        expect(asked.commands?.[0]).toMatchObject({ name: "CopyText", args: { text: URL } });
        const copied = update(asked.model, Message.CompletedCopy({ id: "invite:i1" })).model;
        expect(drawn(copied)).toContain("Invite link copied.");

        const refused = update(
            update(copied, copy).model,
            Message.FailedRequest({
                scope: "copy:invite:i1",
                error: "undefined is not an object",
                unauthorized: false,
            }),
        ).model;
        expect(drawn(refused)).toContain("Your browser did not allow copying");
        expect(drawn(refused)).toContain(URL);
        expect(drawn(refused)).not.toContain("Invite link copied.");
        expect(drawn(refused)).not.toContain("undefined is not an object");
        expect(drawn(update(refused, copy).model)).not.toContain("did not allow");
    });
});
