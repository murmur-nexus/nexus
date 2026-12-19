// Decides whether a `--url` address nexus is about to connect to is loopback,
// and if not, builds the one-time startup warning shown for it. This never
// judges actual network reachability or safety — a loopback hostname can still
// be reached through a forwarded port, and a non-loopback address may be well
// firewalled. It only states what's checkable from the string itself: the
// capsule's door has no authentication on any method, so anyone who can reach
// a non-loopback address can read the event stream and cancel tasks.

interface UrlSafetyWarning {
  readonly title: string;
  readonly detail: string;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopbackHostname(hostname: string): boolean {
  if (LOOPBACK_HOSTNAMES.has(hostname)) return true;
  // IPv4 loopback range 127.0.0.0/8.
  const match = hostname.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (match) return match.slice(1).every((octet) => Number(octet) <= 255);
  return false;
}

// Returns null when `url`'s hostname is loopback (no warning needed), or a
// title/detail pair to show once via session.showWarning() otherwise. A URL
// that fails to parse is treated as non-loopback rather than thrown or
// skipped. An unparseable URL never reaches this function in practice:
// connect() rejects it first and doLaunch's catch goes to showError. The
// warning therefore depends on the address being normalised upstream (in
// App, via capsuleUrl) so a schemeless address parses here.
export function checkUrlSafety(url: string): UrlSafetyWarning | null {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    hostname = "";
  }

  if (hostname !== "" && isLoopbackHostname(hostname)) return null;

  return {
    title: "Connecting to a non-loopback address",
    detail:
      `${url} is not loopback, and the capsule's door has no authentication on any method — ` +
      "anyone who can reach that address can read the full event stream (including tool output, " +
      "which may contain file contents and command output) and cancel your tasks. Whether that " +
      "address is actually reachable from outside this machine is for you to judge.",
  };
}
