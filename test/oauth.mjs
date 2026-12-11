// Walks the OAuth 2.1 flow exactly as claude.ai does: discover metadata,
// register dynamically, authorize with PKCE, exchange the code, then call the
// MCP endpoint with the resulting access token.
import crypto from "node:crypto";

const BASE = process.env.MCP_BASE || "http://127.0.0.1:3200";
const SECRET = process.env.MCP_SHARED_SECRET || "test-secret";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let failures = 0;

const b64u = b => Buffer.from(b).toString("base64url");

function check(label, cond, detail = "") {
  if (cond) console.log(`  PASS  ${label}`);
  else { console.log(`  FAIL  ${label}${detail ? " -> " + detail : ""}`); failures++; }
}

const form = (o) => new URLSearchParams(o).toString();
const postForm = (path, body) => fetch(BASE + path, {
  method: "POST", redirect: "manual",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: form(body)
});

console.log("\ndiscovery");
const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource`)).json();
check("protected-resource names the mcp endpoint", prm.resource.endsWith("/mcp"), prm.resource);
check("advertises an authorization server", Array.isArray(prm.authorization_servers) && prm.authorization_servers.length === 1);
const asm = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
check("authorize endpoint", asm.authorization_endpoint === `${BASE}/authorize`, asm.authorization_endpoint);
check("token endpoint", asm.token_endpoint === `${BASE}/token`);
check("registration endpoint", asm.registration_endpoint === `${BASE}/register`);
check("requires PKCE S256", JSON.stringify(asm.code_challenge_methods_supported) === '["S256"]');
check("path-suffixed well-known also served",
  (await fetch(`${BASE}/.well-known/oauth-authorization-server/mcp`)).status === 200);

console.log("\n401 challenge");
const unauth = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
check("unauthenticated /mcp is 401", unauth.status === 401);
check("WWW-Authenticate points at resource metadata",
  (unauth.headers.get("www-authenticate") || "").includes("/.well-known/oauth-protected-resource"),
  unauth.headers.get("www-authenticate") || "(absent)");

console.log("\ndynamic client registration");
const reg = await fetch(`${BASE}/register`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Claude" })
});
check("registration returns 201", reg.status === 201, String(reg.status));
const client = await reg.json();
check("issues a client_id", typeof client.client_id === "string" && client.client_id.length > 0);
check("public client with PKCE", client.token_endpoint_auth_method === "none");

const badReg = await fetch(`${BASE}/register`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ redirect_uris: ["http://evil.example.com/cb"] })
});
check("rejects non-https redirect_uri", badReg.status === 400, String(badReg.status));

console.log("\nauthorization with PKCE");
const verifier = b64u(crypto.randomBytes(32));
const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
const authzParams = {
  response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT,
  code_challenge: challenge, code_challenge_method: "S256", state: "xyz", resource: `${BASE}/mcp`
};

const page = await fetch(`${BASE}/authorize?${form(authzParams)}`);
check("authorize renders a login page", page.status === 200 && (await page.text()).includes("Shared secret"));

const wrongSecret = await postForm("/authorize", { ...authzParams, secret: "nope" });
check("wrong secret is rejected", wrongSecret.status === 401, String(wrongSecret.status));

const noPkce = await fetch(`${BASE}/authorize?${form({ ...authzParams, code_challenge: "", code_challenge_method: "plain" })}`, { redirect: "manual" });
check("plain PKCE is refused", noPkce.status === 302 && (noPkce.headers.get("location") || "").includes("error=invalid_request"),
  noPkce.headers.get("location") || String(noPkce.status));

const granted = await postForm("/authorize", { ...authzParams, secret: SECRET });
check("correct secret redirects back", granted.status === 302, String(granted.status));
const loc = new URL(granted.headers.get("location"));
check("redirects to the registered URI", loc.origin + loc.pathname === REDIRECT, loc.origin + loc.pathname);
check("state is echoed", loc.searchParams.get("state") === "xyz");
const code = loc.searchParams.get("code");
check("returns an authorization code", !!code);

console.log("\ntoken exchange");
const wrongVerifier = await postForm("/token", {
  grant_type: "authorization_code", code, client_id: client.client_id,
  redirect_uri: REDIRECT, code_verifier: b64u(crypto.randomBytes(32))
});
check("wrong code_verifier is rejected", wrongVerifier.status === 400, String(wrongVerifier.status));

const tokRes = await postForm("/token", {
  grant_type: "authorization_code", code, client_id: client.client_id,
  redirect_uri: REDIRECT, code_verifier: verifier
});
check("token exchange succeeds", tokRes.status === 200, String(tokRes.status));
const tok = await tokRes.json();
check("returns a bearer access token", tok.token_type === "Bearer" && !!tok.access_token);
check("returns a refresh token", !!tok.refresh_token);

const replay = await postForm("/token", {
  grant_type: "authorization_code", code, client_id: client.client_id,
  redirect_uri: REDIRECT, code_verifier: verifier
});
check("code cannot be replayed", replay.status === 400, String(replay.status));

console.log("\nusing the access token");
async function toolsList(bearer) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json",
               Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
  });
  const text = await res.text();
  return { status: res.status, text };
}
const withToken = await toolsList(tok.access_token);
check("access token is accepted by /mcp", withToken.status === 200 && withToken.text.includes("create_repo"),
  withToken.text.slice(0, 120));

const withSecret = await toolsList(SECRET);
check("static shared secret still works (Claude Code)", withSecret.status === 200 && withSecret.text.includes("create_repo"),
  String(withSecret.status));

const forged = await toolsList("not-a-real-token");
check("forged token is rejected", forged.status === 401, String(forged.status));

console.log("\nrefresh");
const refreshed = await postForm("/token", {
  grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: client.client_id
});
check("refresh returns a new token", refreshed.status === 200);
const rt = await refreshed.json();
const afterRefresh = await toolsList(rt.access_token);
check("refreshed token works", afterRefresh.status === 200 && afterRefresh.text.includes("create_repo"));

console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
