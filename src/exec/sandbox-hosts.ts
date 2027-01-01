// Parsing sandboxHosts entries shared by the sandbox providers: host, host:port, [IPv6]:port,
// wildcards and "*", and whether a host or resolved IP address is loopback.

import { isIP } from "node:net";

export interface HostAndPort {
  /** Host name or IP literal without IPv6 brackets */
  host: string;
  /** Port from the entry, when it names one */
  port?: number;
}

export function splitHostAndPort(entry: string): HostAndPort {
  const value = entry.trim();
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    const host = value.slice(1, close);
    const rest = value.slice(close + 1);
    return rest.startsWith(":") ? { host, port: Number(rest.slice(1)) } : { host };
  }
  const colon = value.lastIndexOf(":");
  if (colon !== -1) return { host: value.slice(0, colon), port: Number(value.slice(colon + 1)) };
  return { host: value };
}

/** Drop one trailing dot of a host name (the DNS root spelling `example.com.`) */
export function withoutTrailingDot(host: string): string {
  return host.endsWith(".") ? host.slice(0, -1) : host;
}

/** The host:port a refused host is named by in the run's log; an IPv6 host is put in brackets */
export function refusedHostKey(host: string, port: number): string {
  const shown = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${shown}:${port}`;
}

function ipv4Octets(ip: string): number[] | undefined {
  return isIP(ip) === 4 ? ip.split(".").map(Number) : undefined;
}

function parseIpv6Groups(ip: string): number[] | undefined {
  const parts = ip.split("::");
  if (parts.length > 2) return undefined;
  const side = (text: string): number[] | undefined => {
    if (text === "") return [];
    const groups = text.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN));
    return groups.some(Number.isNaN) ? undefined : groups;
  };
  const left = side(parts[0]!);
  const right = parts.length === 2 ? side(parts[1]!) : [];
  if (!left || !right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return undefined;
  const groups = parts.length === 2 ? [...left, ...Array<number>(missing).fill(0), ...right] : left;
  return groups.length === 8 ? groups : undefined;
}

function ipv6Groups(ip: string): number[] | undefined {
  if (isIP(ip) !== 6) return undefined;
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = ipv4Octets(tail);
    if (!octets) return undefined;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    return parseIpv6Groups(`${ip.slice(0, lastColon + 1)}${hi}:${lo}`);
  }
  return parseIpv6Groups(ip);
}

/** Whether a resolved IP address is loopback or unspecified (127/8, ::1, 0.0.0.0, ::, mapped IPv4 loopback) */
export function isLoopbackIpAddress(ip: string): boolean {
  let value = ip.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zone = value.indexOf("%");
  if (zone !== -1) value = value.slice(0, zone);
  const octets = ipv4Octets(value);
  if (octets) return octets[0] === 127 || octets.every((n) => n === 0);
  const groups = ipv6Groups(value);
  if (!groups) return false;
  if (groups.every((group) => group === 0)) return true;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses
  if (groups.slice(0, 5).every((group) => group === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    const a = groups[6]! >> 8;
    const b = groups[6]! & 0xff;
    const c = groups[7]! >> 8;
    const d = groups[7]! & 0xff;
    return a === 127 || (a === 0 && b === 0 && c === 0 && d === 0);
  }
  return false;
}

/** Whether a sandboxHosts host (or host pattern) is loopback or unspecified */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  // Only an IP literal can be loopback: "127.example.com" is an ordinary host name.
  return isIP(h) !== 0 && isLoopbackIpAddress(h);
}
