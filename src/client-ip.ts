import { clientAddress } from "@brickkit/core";
import { isIP } from "node:net";
import { isRefusedAddress } from "./ssrf";

/**
 * The visitor's address, for limits per visitor. A proxy connects from a private address and adds the address it saw
 * at the end of `x-forwarded-for`. A visitor who connects from a public address could write anything there.
 */
export const clientIp = ({ request, peer }: { request: Request; peer?: string | undefined }) => {
    if (peer !== undefined && !isRefusedAddress(peer)) return peer;
    const seen = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
    return seen && isIP(seen) ? seen : peer;
};

/** Better Auth reads the visitor's address from this header, and from no other. */
export const VISITOR_HEADER = "x-wakebird-visitor";

/**
 * The request as Better Auth gets it: with the one address that all our limits count by.
 */
export const withVisitor = (request: Request) => {
    const headers = new Headers(request.headers);
    headers.delete(VISITOR_HEADER);
    // An IPv6 address counts by its /64, which Better Auth would not take for an address.
    const address = clientAddress({ request } as never)?.replace(/\/64$/, "");
    if (address) headers.set(VISITOR_HEADER, address);
    return new Request(request, { headers });
};
