// The same flow, but against a server configured with a pre-registered client:
// public registration must be closed and the token endpoint must demand the
// client secret.
import crypto from "node:crypto";

const BASE = process.env.MCP_BASE || "http://127.0.0.1:3300";
const SECRET = process.env.MCP_SHARED_SECRET || "test-secret";
const CLIENT_ID = process.env.OAUTH_CLIENT_ID || "test-client";
const CLIENT_SECRET = process.env.OAUTH_CLIENT_SECRET || "test-client-secret";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let failures = 0;

const b64u = b => Buffer.from(b).toString("base64url");
const form = o => new URLSearchParams(o).toString();
const postForm = (path, body, headers = {}) => fetch(BASE + path, {
  method: "POST", redirect: "manual",
  headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
  body: form(body)
});

function check(label, cond, detail = "") {
  if (cond) console.log(`  PASS  ${label}`);
  else { console.log(`  FAIL  ${label}${detail ? " -> " + detail : ""}`); failures++; }
}

console.log("\nconfidential client metadata");
const asm = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
check("registration endpoint withdrawn", asm.registration_endpoint === undefined,
  String(asm.registration_endpoint));
check("advertises client_secret auth",
  JSON.stringify(asm.token_endpoint_auth_methods_supported) === '["client_secret_post","client_secret_basic"]',
  JSON.stringify(asm.token_endpoint_auth_methods_supported));

console.log("\npublic registration closed");
const reg = await fetch(`${BASE}/register`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ redirect_uris: [REDIRECT] })
});
check("registration is refused", reg.status === 403, String(reg.status));

console.log("\nauthorization");
const verifier = b64u(crypto.randomBytes(32));
const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
const params = {
  response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT,
  code_challenge: challenge, code_challenge_method: "S256", state: "s1"
};

const unknown = await fetch(`${BASE}/authorize?${form({ ...params, client_id: "someone-else" })}`);
check("unknown client_id is rejected", unknown.status === 400, String(unknown.status));

const badRedirect = await fetch(`${BASE}/authorize?${form({ ...params, redirect_uri: "https://evil.example.com/cb" })}`);
check("unregistered redirect_uri is rejected", badRedirect.status === 400, String(badRedirect.status));

const granted = await postForm("/authorize", { ...params, secret: SECRET });
check("configured client can authorize", granted.status === 302, String(granted.status));
const code = new URL(granted.headers.get("location")).searchParams.get("code");
check("returns a code", !!code);

console.log("\ntoken endpoint requires the client secret");
const noSecret = await postForm("/token", {
  grant_type: "authorization_code", code, client_id: CLIENT_ID,
  redirect_uri: REDIRECT, code_verifier: verifier
});
check("missing client_secret is 401", noSecret.status === 401, String(noSecret.status));

const wrongSecret = await postForm("/token", {
  grant_type: "authorization_code", code, client_id: CLIENT_ID,
  client_secret: "wrong", redirect_uri: REDIRECT, code_verifier: verifier
});
check("wrong client_secret is 401", wrongSecret.status === 401, String(wrongSecret.status));

const good = await postForm("/token", {
  grant_type: "authorization_code", code, client_id: CLIENT_ID,
  client_secret: CLIENT_SECRET, redirect_uri: REDIRECT, code_verifier: verifier
});
check("correct client_secret succeeds", good.status === 200, String(good.status));
const tok = await good.json();
check("issues an access token", !!tok.access_token);

console.log("\nHTTP Basic client auth");
const verifier2 = b64u(crypto.randomBytes(32));
const challenge2 = b64u(crypto.createHash("sha256").update(verifier2).digest());
const granted2 = await postForm("/authorize", {
  ...params, code_challenge: challenge2, state: "s2", secret: SECRET
});
const code2 = new URL(granted2.headers.get("location")).searchParams.get("code");
const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
const viaBasic = await postForm("/token", {
  grant_type: "authorization_code", code: code2, redirect_uri: REDIRECT, code_verifier: verifier2
}, { Authorization: `Basic ${basic}` });
check("Basic auth is accepted", viaBasic.status === 200, String(viaBasic.status));

console.log("\ntoken works against /mcp");
const res = await fetch(`${BASE}/mcp`, {
  method: "POST",
  headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json",
             Accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
});
check("access token is accepted", res.status === 200 && (await res.text()).includes("create_repo"));

console.log("\nbrute-force protection");
let sawLimit = false;
for (let i = 0; i < 14; i++) {
  const r = await postForm("/authorize", { ...params, state: `b${i}`, secret: "wrong-guess" });
  if (r.status === 429) { sawLimit = true; break; }
}
check("repeated wrong secrets get rate limited", sawLimit);

console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
