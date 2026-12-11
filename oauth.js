// OAuth 2.1 authorization server, just enough of it for claude.ai to connect.
//
// claude.ai's custom-connector dialog has no field for a static bearer token,
// so a shared secret alone cannot be used from the web and mobile apps. It
// speaks OAuth instead: discover metadata, register itself dynamically, run an
// authorization-code flow with PKCE, then send the resulting access token.
//
// There is one user here - whoever knows MCP_SHARED_SECRET - so the "login"
// step is simply entering that secret. Everything the server issues is a
// signed, self-describing token rather than a row in a table, because Railway
// restarts the container on every deploy and in-memory state would log you out
// each time.

import crypto from "node:crypto";

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const unb64u = (s) => Buffer.from(s, "base64url");

const MINUTE = 60 * 1000;
const CODE_TTL = 2 * MINUTE;
const ACCESS_TTL = 60 * MINUTE;
const REFRESH_TTL = 30 * 24 * 60 * MINUTE;

function makeSigner(secret) {
  const key = crypto.createHash("sha256").update(`repo-creator-oauth:${secret}`).digest();
  return {
    sign(payload) {
      const body = b64u(JSON.stringify(payload));
      const sig = b64u(crypto.createHmac("sha256", key).update(body).digest());
      return `${body}.${sig}`;
    },
    verify(token) {
      if (typeof token !== "string") return null;
      const dot = token.indexOf(".");
      if (dot < 1) return null;
      const body = token.slice(0, dot);
      const sig = token.slice(dot + 1);
      const expected = b64u(crypto.createHmac("sha256", key).update(body).digest());
      const got = Buffer.from(sig), want = Buffer.from(expected);
      if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
      let payload;
      try { payload = JSON.parse(unb64u(body).toString("utf-8")); } catch { return null; }
      if (typeof payload.exp === "number" && Date.now() > payload.exp) return null;
      return payload;
    }
  };
}

function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function loginPage({ params, error }) {
  const hidden = Object.entries(params)
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("\n      ");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to repo-creator-mcp</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, -apple-system, sans-serif; margin: 0;
         min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; }
  form { width: 100%; max-width: 22rem; }
  h1 { font-size: 1.15rem; margin: 0 0 .25rem; }
  p { margin: 0 0 1.25rem; opacity: .7; font-size: .9rem; }
  label { display: block; font-size: .85rem; margin-bottom: .35rem; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: .6rem .7rem;
    font: inherit; border: 1px solid rgba(128,128,128,.5); border-radius: .4rem;
    background: transparent; color: inherit; }
  button { width: 100%; margin-top: .9rem; padding: .6rem; font: inherit;
    font-weight: 600; border: 0; border-radius: .4rem; cursor: pointer;
    background: #2563eb; color: #fff; }
  .err { color: #dc2626; font-size: .85rem; margin: .6rem 0 0; }
</style></head>
<body>
  <form method="POST" action="/authorize">
    <h1>Connect to repo-creator-mcp</h1>
    <p>Enter the server's shared secret to authorise this client.</p>
    <label for="secret">Shared secret</label>
    <input id="secret" name="secret" type="password" autocomplete="current-password"
           autofocus required>
    ${error ? `<p class="err">${esc(error)}</p>` : ""}
    <button type="submit">Authorise</button>
    ${hidden}
  </form>
</body></html>`;
}

export function mountOAuth(app, { sharedSecret, publicUrl, client: staticClient = null }) {
  const signer = makeSigner(sharedSecret);
  // With a pre-registered client, open registration is closed off and the
  // token endpoint demands the client secret as well as the user's.
  const dcrEnabled = !staticClient;
  // Authorization codes are single-use. They live ~2 minutes, so losing this
  // set on restart is not a meaningful replay window.
  const spentCodes = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [code, exp] of spentCodes) if (exp < now) spentCodes.delete(code);
  }, MINUTE).unref?.();

  // The authorize page is the one place an outsider can guess the shared
  // secret, so cap how fast they can try.
  const FAIL_WINDOW = 15 * MINUTE;
  const FAIL_LIMIT = 10;
  const failures = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [ip, rec] of failures) if (rec.resetAt < now) failures.delete(ip);
  }, MINUTE).unref?.();

  const clientIp = (req) =>
    (req.get("x-forwarded-for") || "").split(",")[0].trim() || req.ip || "unknown";

  function rateLimited(ip) {
    const rec = failures.get(ip);
    return !!rec && rec.resetAt > Date.now() && rec.count >= FAIL_LIMIT;
  }
  function recordFailure(ip) {
    const now = Date.now();
    const rec = failures.get(ip);
    if (!rec || rec.resetAt < now) failures.set(ip, { count: 1, resetAt: now + FAIL_WINDOW });
    else rec.count++;
  }

  const baseUrl = (req) => publicUrl
    || `${req.get("x-forwarded-proto") || req.protocol}://${req.get("x-forwarded-host") || req.get("host")}`;

  const asMetadata = (req) => {
    const base = baseUrl(req);
    return {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      ...(dcrEnabled ? { registration_endpoint: `${base}/register` } : {}),
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: staticClient
        ? ["client_secret_post", "client_secret_basic"]
        : ["none"],
      scopes_supported: ["mcp"]
    };
  };

  // Clients probe both the bare well-known path and one suffixed with the
  // resource path, so answer either.
  for (const p of ["/.well-known/oauth-authorization-server",
                   "/.well-known/oauth-authorization-server/mcp"]) {
    app.get(p, (req, res) => res.json(asMetadata(req)));
  }

  for (const p of ["/.well-known/oauth-protected-resource",
                   "/.well-known/oauth-protected-resource/mcp"]) {
    app.get(p, (req, res) => {
      const base = baseUrl(req);
      res.json({
        resource: `${base}/mcp`,
        authorization_servers: [base],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp"]
      });
    });
  }

  // Dynamic client registration. The client_id is itself a signed token
  // carrying the redirect URIs, so no registry has to survive a restart.
  app.post("/register", (req, res) => {
    if (!dcrEnabled) {
      return res.status(403).json({
        error: "registration_not_supported",
        error_description: "This server uses a pre-registered client. Configure the connector with its client ID and secret."
      });
    }
    const body = req.body || {};
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (redirectUris.length === 0) {
      return res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "redirect_uris is required and must list at least one URI"
      });
    }
    for (const uri of redirectUris) {
      let parsed;
      try { parsed = new URL(uri); } catch {
        return res.status(400).json({ error: "invalid_redirect_uri", error_description: `Not a valid URI: ${uri}` });
      }
      const isLoopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
      if (parsed.protocol !== "https:" && !isLoopback) {
        return res.status(400).json({
          error: "invalid_redirect_uri",
          error_description: "Redirect URIs must use https, except on loopback"
        });
      }
    }
    const clientId = signer.sign({
      t: "client",
      redirect_uris: redirectUris,
      name: typeof body.client_name === "string" ? body.client_name.slice(0, 200) : undefined,
      iat: Date.now()
    });
    res.status(201).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: body.client_name
    });
  });

  // A configured client is matched by its ID; otherwise the ID is itself a
  // signed token carrying the redirect URIs it registered with.
  function resolveClient(clientId) {
    if (staticClient) {
      if (!clientId || !timingSafeEqualStr(clientId, staticClient.id)) return null;
      return { t: "client", redirect_uris: staticClient.redirectUris };
    }
    const client = signer.verify(clientId);
    return client && client.t === "client" ? client : null;
  }

  function validateAuthzRequest(q) {
    const client = resolveClient(q.client_id);
    if (!client) return { error: "Unknown or malformed client_id." };
    // An invalid redirect_uri must never be redirected to - show it here instead.
    const redirectUri = q.redirect_uri || client.redirect_uris[0];
    if (!client.redirect_uris.includes(redirectUri)) {
      return { error: "redirect_uri does not match this client's registration." };
    }
    if (q.response_type !== "code") {
      return { redirectUri, oauthError: "unsupported_response_type" };
    }
    if (q.code_challenge_method !== "S256" || !q.code_challenge) {
      return { redirectUri, oauthError: "invalid_request",
               desc: "PKCE with code_challenge_method=S256 is required" };
    }
    return { client, redirectUri };
  }

  const carriedParams = (src) => ({
    client_id: src.client_id, redirect_uri: src.redirect_uri,
    response_type: src.response_type, code_challenge: src.code_challenge,
    code_challenge_method: src.code_challenge_method, state: src.state,
    scope: src.scope, resource: src.resource
  });

  function redirectWithError(res, redirectUri, state, error, desc) {
    const u = new URL(redirectUri);
    u.searchParams.set("error", error);
    if (desc) u.searchParams.set("error_description", desc);
    if (state) u.searchParams.set("state", state);
    res.redirect(302, u.toString());
  }

  app.get("/authorize", (req, res) => {
    const v = validateAuthzRequest(req.query);
    if (v.error) return res.status(400).type("html").send(loginPage({ params: {}, error: v.error }));
    if (v.oauthError) return redirectWithError(res, v.redirectUri, req.query.state, v.oauthError, v.desc);
    res.type("html").send(loginPage({ params: carriedParams(req.query) }));
  });

  app.post("/authorize", (req, res) => {
    const body = req.body || {};
    const ip = clientIp(req);
    if (rateLimited(ip)) {
      return res.status(429).type("html").send(loginPage({
        params: carriedParams(body),
        error: "Too many failed attempts. Try again in a few minutes."
      }));
    }
    const v = validateAuthzRequest(body);
    if (v.error) return res.status(400).type("html").send(loginPage({ params: {}, error: v.error }));
    if (v.oauthError) return redirectWithError(res, v.redirectUri, body.state, v.oauthError, v.desc);

    if (!timingSafeEqualStr(body.secret || "", sharedSecret)) {
      recordFailure(ip);
      return res.status(401).type("html").send(
        loginPage({ params: carriedParams(body), error: "That secret is not correct." }));
    }
    failures.delete(ip);

    const code = signer.sign({
      t: "code",
      client_id: body.client_id,
      redirect_uri: v.redirectUri,
      code_challenge: body.code_challenge,
      resource: body.resource,
      scope: body.scope,
      nonce: crypto.randomBytes(8).toString("hex"),
      exp: Date.now() + CODE_TTL
    });

    const u = new URL(v.redirectUri);
    u.searchParams.set("code", code);
    if (body.state) u.searchParams.set("state", body.state);
    res.redirect(302, u.toString());
  });

  // Credentials arrive either in the form body or as HTTP Basic, per RFC 6749.
  function clientCredentials(req) {
    const body = req.body || {};
    let id = body.client_id, secret = body.client_secret;
    const auth = req.get("authorization") || "";
    if (auth.startsWith("Basic ")) {
      const decoded = Buffer.from(auth.slice(6), "base64").toString("utf-8");
      const sep = decoded.indexOf(":");
      if (sep > -1) {
        id = decodeURIComponent(decoded.slice(0, sep));
        secret = decodeURIComponent(decoded.slice(sep + 1));
      }
    }
    return { id, secret };
  }

  app.post("/token", (req, res) => {
    const body = req.body || {};
    const fail = (error, desc, status = 400) =>
      res.status(status).json({ error, error_description: desc });

    const creds = clientCredentials(req);
    if (staticClient) {
      const ok = creds.id && creds.secret
        && timingSafeEqualStr(creds.id, staticClient.id)
        && timingSafeEqualStr(creds.secret, staticClient.secret);
      if (!ok) {
        res.set("WWW-Authenticate", 'Basic realm="repo-creator-mcp"');
        return fail("invalid_client", "Client authentication failed", 401);
      }
    }

    if (body.grant_type === "authorization_code") {
      const code = signer.verify(body.code);
      if (!code || code.t !== "code") return fail("invalid_grant", "Code is invalid or expired");
      if (spentCodes.has(body.code)) return fail("invalid_grant", "Code has already been used");
      if (creds.id && code.client_id !== creds.id) {
        return fail("invalid_grant", "Code was issued to another client");
      }
      if (body.redirect_uri && body.redirect_uri !== code.redirect_uri) {
        return fail("invalid_grant", "redirect_uri does not match the authorization request");
      }
      if (!body.code_verifier) return fail("invalid_request", "code_verifier is required");
      const challenge = b64u(crypto.createHash("sha256").update(body.code_verifier).digest());
      if (!timingSafeEqualStr(challenge, code.code_challenge)) {
        return fail("invalid_grant", "PKCE verification failed");
      }
      spentCodes.set(body.code, code.exp);
      return res.json(issueTokens(code));
    }

    if (body.grant_type === "refresh_token") {
      const refresh = signer.verify(body.refresh_token);
      if (!refresh || refresh.t !== "refresh") return fail("invalid_grant", "Refresh token is invalid or expired");
      if (creds.id && refresh.client_id !== creds.id) {
        return fail("invalid_grant", "Refresh token was issued to another client");
      }
      return res.json(issueTokens(refresh));
    }

    return fail("unsupported_grant_type", `Unsupported grant_type: ${body.grant_type}`);
  });

  function issueTokens(ctx) {
    const now = Date.now();
    const common = { client_id: ctx.client_id, resource: ctx.resource, scope: ctx.scope };
    return {
      access_token: signer.sign({ ...common, t: "access", exp: now + ACCESS_TTL }),
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TTL / 1000),
      refresh_token: signer.sign({ ...common, t: "refresh", exp: now + REFRESH_TTL }),
      scope: ctx.scope || "mcp"
    };
  }

  return {
    // True for a token this server issued, so /mcp can accept OAuth clients
    // alongside the static shared secret that Claude Code uses.
    verifyAccessToken(token) {
      const payload = signer.verify(token);
      return !!payload && payload.t === "access";
    },
    challengeHeader(req) {
      return `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource"`;
    }
  };
}
