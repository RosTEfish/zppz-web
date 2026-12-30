import { BlockList, isIP } from "node:net";

const family = (ip: string) => (isIP(ip) === 6 ? "ipv6" : "ipv4");

function normalizeIp(value: string | null | undefined): string | null {
  let token = (value ?? "").trim().replace(/^"|"$/g, "");
  if (token.startsWith("[") && token.includes("]")) token = token.slice(1, token.indexOf("]"));
  else if (token.includes(".") && token.split(":").length === 2) token = token.split(":", 1)[0]!;
  token = token.split("%", 1)[0]!;
  return isIP(token) ? token : null;
}

function trustedNetworks(value: string): BlockList {
  const networks = new BlockList();
  for (const item of value.split(",").map((entry) => entry.trim())) {
    const [address = "", prefix] = item.split("/");
    if (!isIP(address)) continue;
    try {
      if (prefix === undefined) networks.addAddress(address, family(address));
      else if (/^\d+$/.test(prefix)) networks.addSubnet(address, Number(prefix), family(address));
    } catch {
      // An invalid network trusts nobody.
    }
  }
  return networks;
}

function isTrusted(host: string, networks: BlockList): boolean {
  const ip = normalizeIp(host);
  return ip != null && networks.check(ip, family(ip));
}

/**
 * Forwarded headers count only when the TCP peer is a trusted proxy. X-Forwarded-For is read from
 * the right, so a prefix sent by the client cannot hide the address the proxy appended.
 */
export function resolveClientIp(peer: string | null, forwardedFor: string | null, realIp: string | null, trustedProxies: string): string {
  const peerHost = (peer ?? "").trim() || "unknown";
  const networks = trustedNetworks(trustedProxies);
  if (!isTrusted(peerHost, networks)) return peerHost;
  const hops = (forwardedFor ?? "")
    .split(",")
    .map(normalizeIp)
    .filter((hop): hop is string => hop != null);
  return hops.findLast((hop) => !isTrusted(hop, networks)) ?? hops[0] ?? normalizeIp(realIp) ?? peerHost;
}

/** Per-IP budgets are unsafe when every visitor still looks like the proxy. */
export function clientIpBudgetApplies(clientIp: string, trustedProxies: string): boolean {
  return !isTrusted(clientIp, trustedNetworks(trustedProxies));
}
