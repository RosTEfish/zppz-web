function normalizeIp(value: string | null | undefined): string | null {
  if (!value) return null;
  let token = value.trim().replace(/^"|"$/g, "");
  if (!token) return null;
  if (token.startsWith("[") && token.includes("]")) token = token.slice(1, token.indexOf("]"));
  else if ((token.match(/:/g) ?? []).length === 1 && token.includes(".")) token = token.split(":", 1)[0] ?? token;
  if (token === "localhost") return "127.0.0.1";
  return token;
}

function parseTrusted(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!;
}

function inNetwork(ip: string, network: string): boolean {
  if (!network.includes("/")) return ip === network || (network === "127.0.0.1" && ip === "::1") || (network === "::1" && ip === "127.0.0.1");
  const [base, bitsText] = network.split("/");
  const bits = Number(bitsText);
  const ipInt = ipv4ToInt(ip);
  const baseInt = ipv4ToInt(base ?? "");
  if (ipInt == null || baseInt == null || !Number.isInteger(bits)) return ip === base;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isTrusted(host: string | null, networks: string[]): boolean {
  const normalized = normalizeIp(host);
  if (!normalized) return false;
  return networks.some((network) => inNetwork(normalized, network) || normalized === network);
}

export function resolveClientIp(
  peer: string | null,
  forwardedFor: string | null,
  realIp: string | null,
  trustedProxies: string,
): string {
  const peerHost = (peer || "").trim() || "unknown";
  const networks = parseTrusted(trustedProxies);
  if (!isTrusted(peerHost, networks)) return peerHost;
  if (forwardedFor) {
    const hops = forwardedFor
      .split(",")
      .map((hop) => normalizeIp(hop))
      .filter((hop): hop is string => Boolean(hop));
    for (const hop of [...hops].reverse()) {
      if (!isTrusted(hop, networks)) return hop;
    }
    if (hops.length) return hops[0]!;
  }
  const real = normalizeIp(realIp);
  if (real) return real;
  return peerHost;
}

export function clientIpBudgetApplies(clientIp: string, trustedProxies: string): boolean {
  return !isTrusted(clientIp, parseTrusted(trustedProxies));
}
