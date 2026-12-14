/**
 * BRA-303: is the client address of an Apple notification inside Apple's 17.0.0.0/8?
 *
 * Pure module. The caller passes `req.ip`, which Express derives from the socket and `trust proxy`
 * (TRUST_PROXY_HOPS). No header is ever read here: a forwarding header is attacker-controlled unless a trusted
 * proxy rewrote it, and that is exactly what `trust proxy` decides.
 */

export type AppleSourceIpMode = "off" | "log" | "enforce";

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const MAPPED_PREFIX = /^::ffff:/i;

/** The dotted IPv4 form of an address (plain IPv4 or IPv4-mapped IPv6), or null. Octets must be 0..255. */
function toIpv4(ip: string): number[] | null {
  const plain = ip.replace(MAPPED_PREFIX, "");
  const match = IPV4.exec(plain);
  if (!match) return null;
  const octets = match.slice(1, 5).map(Number);
  return octets.every((o) => o >= 0 && o <= 255) ? octets : null;
}

/** true only for 17.x.x.x written as IPv4 or as an IPv4-mapped IPv6 address. Anything else (incl. undefined) is outside. */
export function isAppleSourceIp(ip: string | undefined | null): boolean {
  if (typeof ip !== "string") return false;
  const octets = toIpv4(ip);
  return octets !== null && octets[0] === 17;
}

/** What may be logged about an address that is outside: a fixed label or the /8 prefix, never the address. */
export function appleSourceIpLabel(ip: string | undefined | null): string {
  if (typeof ip !== "string" || ip === "") return "unavailable";
  const octets = toIpv4(ip);
  return octets === null ? "non_ipv4" : `${octets[0]}.0.0.0/8`;
}
