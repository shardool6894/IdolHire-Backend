// Central place for cookie, origin and proxy settings, read from env at call time so tests can change them.
const list = (v) =>
  String(v || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);

// Frontend origins allowed by CORS and by the CSRF Origin check.
function allowedOrigins(env = process.env) {
  return [...new Set([...list(env.CLIENT_ORIGIN), ...list(env.CORS_ORIGIN), ...list(env.FRONTEND_URL)])];
}

// TRUST_PROXY_HOPS: number of proxies in front of the API (Render = 1, Cloudflare + Render = 2). 0 = none.
function trustProxyHops(env = process.env) {
  const raw = env.TRUST_PROXY_HOPS;
  if (raw === undefined || raw === "") return env.NODE_ENV === "production" ? 1 : 0;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 0 ? n : 1;
}

// COOKIE_SAMESITE: "lax" (default; frontend + API share a parent domain) | "strict" | "none" (separate sites only).
function cookieOptions(env = process.env) {
  const isProd = env.NODE_ENV === "production";
  const wanted = String(env.COOKIE_SAMESITE || "lax").toLowerCase();
  const sameSite = ["lax", "strict", "none"].includes(wanted) ? wanted : "lax";
  const opts = {
    httpOnly: true,
    // SameSite=None is rejected by browsers without Secure, so it forces it on.
    secure: isProd || sameSite === "none",
    sameSite,
    path: "/",
  };
  if (env.COOKIE_DOMAIN) opts.domain = env.COOKIE_DOMAIN.trim(); // e.g. ".example.com"
  return opts;
}

module.exports = { allowedOrigins, trustProxyHops, cookieOptions };
