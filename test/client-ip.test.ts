import { describe, expect, it } from "bun:test";
import { clientIp } from "../src/client-ip";
import { describeDatabase } from "./db";
import { open } from "./helpers";

const from = (peer: string | undefined, forwarded?: string) =>
    clientIp({
        peer,
        request: new Request("http://localhost/", {
            headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
        }),
    });

describe("the visitor's address", () => {
    it("is the one a proxy on a private address forwards", () => {
        expect(from("127.0.0.1", "8.8.8.8")).toBe("8.8.8.8");
        expect(from("::ffff:172.18.0.1", "2606:4700::1111")).toBe("2606:4700::1111");
        expect(from("172.18.0.1", "192.168.1.20")).toBe("192.168.1.20");
    });

    it("is not one that the visitor made up", () => {
        expect(from("9.9.9.9", "8.8.8.8")).toBe("9.9.9.9");
        expect(from("127.0.0.1", "1.1.1.1, 8.8.8.8")).toBe("8.8.8.8");
        expect(from("127.0.0.1", "8.8.8.8, 192.168.1.20")).toBe("192.168.1.20");
    });

    it("is the connection's own without a usable header", () => {
        expect(from("127.0.0.1")).toBe("127.0.0.1");
        expect(from("127.0.0.1", "unknown, ")).toBe("127.0.0.1");
        expect(from(undefined)).toBeUndefined();
    });
});

describeDatabase("the limit for sign-in", () => {
    const tries = async (peer: string, headers: (i: number) => Record<string, string>) => {
        const x = await open({ clientIp: ({ request }) => clientIp({ request, peer }) });
        const statuses: number[] = [];
        for (let i = 0; i < 12; i++)
            statuses.push(
                (
                    await x.send(
                        "/api/auth/sign-in/email",
                        "POST",
                        { email: "a@example.com", password: "wrong password" },
                        headers(i),
                    )
                ).status,
            );
        return statuses.at(-1);
    };

    it("counts by the same address as every other limit", async () => {
        expect(await tries("9.9.9.9", (i) => ({ "x-forwarded-for": `8.8.8.${i}` }))).toBe(429);
        expect(await tries("9.9.9.9", (i) => ({ "x-wakebird-visitor": `8.8.8.${i}` }))).toBe(429);
        // Behind a proxy, what it adds comes last.
        expect(await tries("10.0.0.1", (i) => ({ "x-forwarded-for": `8.8.8.${i}, 7.7.7.7` }))).toBe(
            429,
        );
        // One household has a whole /64 of IPv6.
        expect(await tries("2a00:1450:4001:81b::1", () => ({}))).toBe(429);
    });

    it("counts each visitor behind a proxy alone", async () => {
        expect(await tries("10.0.0.1", (i) => ({ "x-forwarded-for": `8.8.8.${i}` }))).toBe(401);
    });
});
