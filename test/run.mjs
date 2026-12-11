// Boots the mock GitHub API and the MCP server on scratch ports, runs the
// end-to-end suite against them, then tears both down.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const MOCK_PORT = process.env.MOCK_PORT || "4100";
const MCP_PORT = process.env.MCP_PORT || "3200";
const MCP_CC_PORT = process.env.MCP_CC_PORT || String(Number(MCP_PORT) + 1);
const SECRET = "test-secret";
const CLIENT_ID = "test-client";
const CLIENT_SECRET = "test-client-secret";

const base = { ...process.env, NO_PROXY: "*", no_proxy: "*" };
const children = [];

function start(label, file, extraEnv) {
  const child = spawn(process.execPath, [file], {
    env: { ...base, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", d => process.stdout.write(`[${label}] ${d}`));
  child.stderr.on("data", d => process.stderr.write(`[${label}] ${d}`));
  children.push(child);
  return child;
}

const cleanup = () => { for (const c of children) c.kill(); };
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });

start("mock", join(here, "mock-github.mjs"), { MOCK_PORT });
start("server", join(here, "..", "server.js"), {
  GITHUB_TOKEN: "mock-token",
  MCP_SHARED_SECRET: SECRET,
  PORT: MCP_PORT,
  GITHUB_API_URL: `http://127.0.0.1:${MOCK_PORT}`
});

// A second instance with a pre-registered client, to cover that mode too.
start("server-cc", join(here, "..", "server.js"), {
  GITHUB_TOKEN: "mock-token",
  MCP_SHARED_SECRET: SECRET,
  PORT: MCP_CC_PORT,
  GITHUB_API_URL: `http://127.0.0.1:${MOCK_PORT}`,
  OAUTH_CLIENT_ID: CLIENT_ID,
  OAUTH_CLIENT_SECRET: CLIENT_SECRET
});

// wait for both listeners to accept connections
const deadline = Date.now() + 10000;
for (;;) {
  try {
    const a = await fetch(`http://127.0.0.1:${MCP_PORT}/health`);
    const b = await fetch(`http://127.0.0.1:${MCP_CC_PORT}/health`);
    if (a.ok && b.ok) break;
  } catch { /* not up yet */ }
  if (Date.now() > deadline) { console.error("servers did not start in time"); cleanup(); process.exit(1); }
  await new Promise(r => setTimeout(r, 200));
}

function runSuite(file, extraEnv) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [join(here, file)], {
      env: { ...base, ...extraEnv }, stdio: "inherit"
    });
    p.on("exit", code => resolve(code ?? 1));
  });
}

const toolsCode = await runSuite("e2e.mjs", {
  MCP_URL: `http://127.0.0.1:${MCP_PORT}/mcp`, MCP_SHARED_SECRET: SECRET
});
const oauthCode = await runSuite("oauth.mjs", {
  MCP_BASE: `http://127.0.0.1:${MCP_PORT}`, MCP_SHARED_SECRET: SECRET
});
const ccCode = await runSuite("oauth-client-creds.mjs", {
  MCP_BASE: `http://127.0.0.1:${MCP_CC_PORT}`, MCP_SHARED_SECRET: SECRET,
  OAUTH_CLIENT_ID: CLIENT_ID, OAUTH_CLIENT_SECRET: CLIENT_SECRET
});
cleanup();
process.exit(toolsCode || oauthCode || ccCode);
