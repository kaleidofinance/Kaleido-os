/**
 * X sign-in behind the Hostinger proxy. Run: npx tsx src/lib/auth/xOauthProxy.test.ts
 *
 * `req.url` is localhost there, so these requests carry the public host only in
 * the Host header, which is what the live server sees.
 */
import { publicOrigin } from "./publicOrigin";

process.env.NEXT_PUBLIC_TWITTER_CLIENT_ID = "test-client";
process.env.NEXT_PUBLIC_TWITTER_REDIRECT_URI =
  "https://kaleidofi.xyz/api/auth/callback";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = "") => {
  if (cond) pass++;
  else fail++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name} ${cond ? "" : detail}`);
};

const at = (headers: Record<string, string>, path = "/") =>
  new Request(`http://localhost:3009${path}`, { headers });

async function main() {
  check(
    "the proxied app host is the origin",
    publicOrigin(at({ host: "app.kaleidofi.xyz" })).origin ===
      "https://app.kaleidofi.xyz",
  );
  check(
    "x-forwarded-host wins over host",
    publicOrigin(
      at({ host: "localhost:3009", "x-forwarded-host": "app.kaleidofi.xyz" }),
    ).origin === "https://app.kaleidofi.xyz",
  );
  for (const bad of [
    "evil.com",
    "evilkaleidofi.xyz",
    "kaleidofi.xyz.evil.com",
    "evil.com/kaleidofi.xyz",
    "evil.com@app.kaleidofi.xyz",
  ])
    check(
      `a foreign host is ignored: ${bad}`,
      publicOrigin(at({ "x-forwarded-host": bad })).origin ===
        "http://localhost:3009",
    );

  const { GET } = await import("../../app/api/auth/twitter/route");
  const live = await GET(
    at({ host: "app.kaleidofi.xyz" }, "/api/auth/twitter?returnTo=/rewards"),
  );
  const cookies = live.headers.getSetCookie();
  const named = (n: string) => cookies.find((c) => c.startsWith(`${n}=`)) ?? "";
  for (const n of ["twitter_oauth_state", "twitter_code_verifier"])
    check(
      `${n} reaches the callback host`,
      /domain=\.?kaleidofi\.xyz/i.test(named(n)) && /secure/i.test(named(n)),
      named(n).replace(/=[^;]*/, "=…"),
    );
  check(
    "the user is sent back to the subdomain they started on",
    decodeURIComponent(named("twitter_return_to")).startsWith(
      "twitter_return_to=https://app.kaleidofi.xyz/rewards;",
    ),
    named("twitter_return_to"),
  );

  const local = await GET(at({ host: "localhost:3009" }, "/api/auth/twitter"));
  check(
    "local development keeps host-only cookies",
    local.headers.getSetCookie().every((c) => !/domain=|secure/i.test(c)),
  );

  console.log(`\n${pass} passed, ${fail} failed\n`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
