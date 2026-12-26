/**
 * The origin the visitor's browser is on, for a request that came through a proxy.
 *
 * On the VPS, nginx terminates TLS and `next start` builds `req.url` from its own
 * listen address, so `new URL(req.url).hostname` is "localhost" there. On Vercel
 * it was the public host. The X sign-in routes scoped their cookies to
 * `.kaleidofi.xyz` from that hostname, so after the move the cookies became
 * host-only: a flow started on app.kaleidofi.xyz reached the fixed callback on
 * kaleidofi.xyz with no state cookie, and every link failed.
 *
 * The forwarded host is a client-supplied header, so it is believed only when it
 * names one of our own hosts; anything else falls back to `req.url`.
 */
export const isKaleidoHost = (host: string): boolean =>
  host === "kaleidofi.xyz" || host.endsWith(".kaleidofi.xyz");

export function publicOrigin(req: Request): URL {
  for (const name of ["x-forwarded-host", "host"]) {
    const host = req.headers.get(name)?.split(",")[0]?.trim().toLowerCase();
    // A bare hostname only: no port, path or credentials can ride along.
    if (host && /^[a-z0-9.-]+$/.test(host) && isKaleidoHost(host))
      return new URL(`https://${host}`);
  }
  return new URL(new URL(req.url).origin);
}
