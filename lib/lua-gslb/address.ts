/**
 * lib/lua-gslb/address.ts
 *
 * Canonicalizes one GSLB member address and rejects the ones that can never be a
 * service endpoint. Parsing is shared with the reverse-DNS and AAAA helpers.
 *
 * Not tested in the lab: HTTPS certificate verification and
 * `failOnIncompleteCheck` (neither is handled in this file).
 */

import { expandIpv6, parseIpv4 } from "@/lib/dns/reverse-name";
import { canonicalizeIpv6 } from "@/lib/validators/rr-types/aaaa";

export interface MemberAddress {
  family: 4 | 6;
  /** Dotted quad, or RFC 5952 text for IPv6. */
  address: string;
  /** False for unspecified, loopback, multicast and limited-broadcast addresses. */
  usable: boolean;
}

/** `::ffff:0:0/96` as the leading 24 nibbles of an expanded address. */
const IPV4_MAPPED_PREFIX = "00000000000000000000ffff";

/**
 * Parse an IPv4 or IPv6 address (no prefix, no zone identifier).
 *
 * @returns null when `text` is not an address.
 * @example parseMemberAddress("2001:DB8:0::1") // { family: 6, address: "2001:db8::1", usable: true }
 */
export function parseMemberAddress(text: string): MemberAddress | null {
  const octets = parseIpv4(text);
  if (octets) {
    return { family: 4, address: octets.join("."), usable: isUsableIpv4(octets) };
  }
  const nibbles = expandIpv6(text);
  if (!nibbles) return null;
  const groups = Array.from({ length: 8 }, (_, i) => parseInt(nibbles.slice(i * 4, i * 4 + 4), 16));
  return { family: 6, address: canonicalizeIpv6(groups), usable: isUsableIpv6(nibbles) };
}

function isUsableIpv4(octets: number[]): boolean {
  const first = octets[0]!;
  const isUnspecified = octets.every((octet) => octet === 0);
  const isBroadcast = octets.every((octet) => octet === 255);
  const isLoopback = first === 127;
  const isMulticast = first >= 224 && first <= 239;
  return !(isUnspecified || isBroadcast || isLoopback || isMulticast);
}

function isUsableIpv6(nibbles: string): boolean {
  // `::ffff:127.0.0.1` reaches the same place as `127.0.0.1`, so the IPv4 rules apply to it.
  if (nibbles.startsWith(IPV4_MAPPED_PREFIX)) {
    const embedded = [24, 26, 28, 30].map((i) => parseInt(nibbles.slice(i, i + 2), 16));
    return isUsableIpv4(embedded);
  }
  const isUnspecifiedOrLoopback = /^0{31}[01]$/.test(nibbles);
  const isMulticast = nibbles.startsWith("ff");
  return !(isUnspecifiedOrLoopback || isMulticast);
}
