import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { BrowserContext, Page } from "playwright";

export type DnsResolver = (host: string) => Promise<string[]>;

export interface NetworkPolicyOptions {
  /** Explicitly allow loopback for deterministic local fixtures. */
  allowLoopback?: boolean;
  /** Exact hostnames that bypass the restrictive policy (test fixtures). */
  allowHosts?: string[];
  /** Disable private-network blocking entirely (test-only escape hatch). */
  blockPrivateNetworks?: boolean;
  /** Bound for a single DNS lookup. */
  dnsTimeoutMs?: number;
  /** Test-only resolver injection for deterministic DNS outcomes. */
  dnsResolver?: DnsResolver;
}

export interface NetworkPolicy {
  readonly allowLoopback: boolean;
  readonly allowHosts: ReadonlySet<string>;
  readonly blockPrivateNetworks: boolean;
  readonly dnsTimeoutMs: number;
  readonly dnsResolver?: DnsResolver;
}

export interface NetworkCheckResult {
  allowed: boolean;
  reason?:
    | "invalid_url"
    | "unsupported_scheme"
    | "credentials"
    | "missing_host"
    | "blocked_host"
    | "blocked_address"
    | "blocked_resolved_address"
    | "dns_failed"
    | "dns_timeout"
    | "dns_unresolved";
}

export const DEFAULT_NETWORK_POLICY: Readonly<NetworkPolicy> = {
  allowLoopback: false,
  allowHosts: new Set<string>(),
  blockPrivateNetworks: true,
  dnsTimeoutMs: 2_000,
};

export function createNetworkPolicy(
  options: NetworkPolicyOptions = {},
): NetworkPolicy {
  const allowHosts = new Set(
    (options.allowHosts ?? []).map((host) => normalizeHostname(host)),
  );
  return {
    allowLoopback: options.allowLoopback ?? false,
    allowHosts,
    blockPrivateNetworks: options.blockPrivateNetworks ?? true,
    dnsTimeoutMs: options.dnsTimeoutMs ?? 2_000,
    ...(options.dnsResolver ? { dnsResolver: options.dnsResolver } : {}),
  };
}

export function normalizeHostname(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

const ipv4BlockList = new BlockList();
ipv4BlockList.addSubnet("0.0.0.0", 8, "ipv4");
ipv4BlockList.addSubnet("10.0.0.0", 8, "ipv4");
ipv4BlockList.addSubnet("100.64.0.0", 10, "ipv4");
ipv4BlockList.addSubnet("127.0.0.0", 8, "ipv4");
ipv4BlockList.addSubnet("169.254.0.0", 16, "ipv4");
ipv4BlockList.addSubnet("172.16.0.0", 12, "ipv4");
ipv4BlockList.addSubnet("192.0.0.0", 24, "ipv4");
ipv4BlockList.addSubnet("192.0.2.0", 24, "ipv4");
ipv4BlockList.addSubnet("192.168.0.0", 16, "ipv4");
ipv4BlockList.addSubnet("198.18.0.0", 15, "ipv4");
ipv4BlockList.addSubnet("198.51.100.0", 24, "ipv4");
ipv4BlockList.addSubnet("203.0.113.0", 24, "ipv4");
ipv4BlockList.addSubnet("224.0.0.0", 4, "ipv4");
ipv4BlockList.addSubnet("240.0.0.0", 4, "ipv4");

const ipv6BlockList = new BlockList();
ipv6BlockList.addAddress("::", "ipv6");
ipv6BlockList.addAddress("::1", "ipv6");
ipv6BlockList.addSubnet("fc00::", 7, "ipv6");
ipv6BlockList.addSubnet("fe80::", 10, "ipv6");
ipv6BlockList.addSubnet("ff00::", 8, "ipv6");
ipv6BlockList.addSubnet("2001:db8::", 32, "ipv6");

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "metadata.azure.internal",
]);

function mappedIpv4(address: string): string | null {
  const lower = address.toLowerCase().split("%")[0] ?? "";

  const dotted = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted?.[1]) {
    return dotted[1];
  }

  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex?.[1] && hex[2]) {
    const high = Number.parseInt(hex[1], 16);
    const low = Number.parseInt(hex[2], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }

  // IPv4-compatible and NAT64 embedded IPv4 forms.
  const compat = lower.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
  if (compat?.[1]) {
    return compat[1];
  }

  const nat64 = lower.match(/^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/);
  if (nat64?.[1]) {
    return nat64[1];
  }

  return null;
}

export function isLoopbackAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return address.startsWith("127.");
  }
  if (family === 6) {
    const lower = address.toLowerCase().split("%")[0] ?? "";
    if (lower === "::1") {
      return true;
    }
    const mapped = mappedIpv4(lower);
    return mapped !== null && mapped.startsWith("127.");
  }
  return false;
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return ipv4BlockList.check(address, "ipv4");
  }
  if (family === 6) {
    const mapped = mappedIpv4(address);
    if (mapped) {
      return ipv4BlockList.check(mapped, "ipv4");
    }
    return ipv6BlockList.check(address, "ipv6");
  }
  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) {
    return true;
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    BLOCKED_HOSTNAMES.has(host)
  ) {
    return true;
  }
  if (isIP(host)) {
    return isBlockedAddress(host);
  }
  return false;
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) {
    return true;
  }
  if (isIP(host)) {
    return isLoopbackAddress(host);
  }
  return false;
}

const DNS_CACHE_TTL_MS = 60_000;
const DNS_CACHE_MAX = 500;
const dnsCache = new Map<
  string,
  { expiresAt: number; addresses: string[] }
>();

type TimeoutOutcome<T> =
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; error: unknown }
  | { status: "timeout" };

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<TimeoutOutcome<T>> {
  return new Promise<TimeoutOutcome<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (outcome: TimeoutOutcome<T>): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve(outcome);
    };

    timer = setTimeout(
      () => finish({ status: "timeout" }),
      Math.max(0, timeoutMs),
    );
    promise.then(
      (value) => finish({ status: "fulfilled", value }),
      (error) => finish({ status: "rejected", error }),
    );
  });
}

type DnsResolution =
  | { status: "resolved"; addresses: string[] }
  | { status: "invalid" }
  | { status: "failed" }
  | { status: "timeout" };

async function defaultDnsResolver(host: string): Promise<string[]> {
  const records = await lookup(host, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

async function resolveHostAddresses(
  host: string,
  timeoutMs: number,
  resolver: DnsResolver,
): Promise<DnsResolution> {
  const now = Date.now();
  const cached = dnsCache.get(host);
  if (cached && cached.expiresAt > now) {
    return { status: "resolved", addresses: cached.addresses };
  }

  // Invoke through a promise chain so synchronous resolver throws are treated
  // as DNS failures, not unhandled exceptions.
  const outcome = await withTimeout(
    Promise.resolve().then(() => resolver(host)),
    timeoutMs,
  );

  if (outcome.status === "timeout") {
    return { status: "timeout" };
  }
  if (outcome.status === "rejected") {
    return { status: "failed" };
  }

  let addresses: string[];
  try {
    if (!Array.isArray(outcome.value)) {
      return { status: "failed" };
    }
    addresses = outcome.value.filter(
      (address): address is string =>
        typeof address === "string" && isIP(address) !== 0,
    );
  } catch {
    return { status: "failed" };
  }

  if (addresses.length === 0) {
    return { status: "invalid" };
  }

  if (dnsCache.size >= DNS_CACHE_MAX) {
    dnsCache.clear();
  }
  dnsCache.set(host, {
    expiresAt: Date.now() + DNS_CACHE_TTL_MS,
    addresses,
  });

  return { status: "resolved", addresses };
}

/**
 * Check whether a URL is acceptable under the configured policy. Only absolute
 * HTTP(S) URLs are allowed. Hostnames are resolved and every resolved address
 * is checked; a hostname resolving to any prohibited address is rejected.
 * DNS failures, timeouts and empty/invalid results are fail-closed.
 */
export async function checkUrlAllowed(
  value: string,
  policy: NetworkPolicy = DEFAULT_NETWORK_POLICY,
): Promise<NetworkCheckResult> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { allowed: false, reason: "invalid_url" };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { allowed: false, reason: "unsupported_scheme" };
  }

  if (url.username !== "" || url.password !== "") {
    return { allowed: false, reason: "credentials" };
  }

  const host = normalizeHostname(url.hostname);
  if (!host) {
    return { allowed: false, reason: "missing_host" };
  }

  if (policy.allowHosts.has(host)) {
    return { allowed: true };
  }

  if (policy.allowLoopback && isLoopbackHost(host)) {
    return { allowed: true };
  }

  if (!policy.blockPrivateNetworks) {
    return { allowed: true };
  }

  if (isBlockedHostname(host)) {
    return { allowed: false, reason: "blocked_host" };
  }

  if (isIP(host)) {
    return isBlockedAddress(host)
      ? { allowed: false, reason: "blocked_address" }
      : { allowed: true };
  }

  const resolution = await resolveHostAddresses(
    host,
    policy.dnsTimeoutMs,
    policy.dnsResolver ?? defaultDnsResolver,
  );

  if (resolution.status === "failed") {
    return { allowed: false, reason: "dns_failed" };
  }
  if (resolution.status === "timeout") {
    return { allowed: false, reason: "dns_timeout" };
  }
  if (resolution.status === "invalid") {
    return { allowed: false, reason: "dns_unresolved" };
  }

  for (const address of resolution.addresses) {
    if (policy.allowLoopback && isLoopbackAddress(address)) {
      continue;
    }
    if (isBlockedAddress(address)) {
      return { allowed: false, reason: "blocked_resolved_address" };
    }
  }

  return { allowed: true };
}

const pagePolicies = new WeakMap<Page, NetworkPolicy>();

function registerPage(page: Page, policy: NetworkPolicy): void {
  pagePolicies.set(page, policy);
}

export function getNetworkPolicy(page: Page): NetworkPolicy | undefined {
  return pagePolicies.get(page);
}

function shouldBypassRoute(url: URL): boolean {
  return (
    url.protocol === "data:" ||
    url.protocol === "blob:" ||
    url.protocol === "about:"
  );
}

/**
 * Install context-level request and WebSocket safeguards. Redirects and
 * subresources are checked because Playwright routes each request. Service
 * workers must be blocked by the context creator to avoid bypassing routes.
 */
export function installNetworkPolicy(
  context: BrowserContext,
  policy: NetworkPolicy = DEFAULT_NETWORK_POLICY,
): void {
  void context.route("**/*", async (route) => {
    let url: URL;
    try {
      url = new URL(route.request().url());
    } catch {
      await route.abort("blockedbyclient").catch(() => {});
      return;
    }

    if (shouldBypassRoute(url)) {
      await route.continue().catch(() => {});
      return;
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      await route.abort("blockedbyclient").catch(() => {});
      return;
    }

    const result = await checkUrlAllowed(url.toString(), policy);
    if (!result.allowed) {
      await route.abort("blockedbyclient").catch(() => {});
      return;
    }

    await route.continue().catch(() => {});
  });

  if (typeof context.routeWebSocket === "function") {
    void context.routeWebSocket(/.*/, async (webSocket) => {
      const result = await checkUrlAllowed(webSocket.url(), policy);
      if (!result.allowed) {
        await webSocket
          .close({ code: 1008, reason: "Blocked by network policy" })
          .catch(() => {});
        return;
      }
      try {
        webSocket.connectToServer();
      } catch {
        // The socket may already have closed.
      }
    });
  }

  for (const page of context.pages()) {
    registerPage(page, policy);
  }
  context.on("page", (page) => {
    registerPage(page, policy);
  });
}
