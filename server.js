import crypto from "node:crypto";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mountOAuth } from "./oauth.js";

const GITHUB_TOKEN  = process.env.GITHUB_TOKEN;
const SHARED_SECRET = process.env.MCP_SHARED_SECRET;
const GITHUB_OWNER  = process.env.GITHUB_OWNER || null; // optional: org name
const PORT          = process.env.PORT || 3000;
const PUBLIC_URL    = process.env.PUBLIC_URL || null; // e.g. https://host - inferred from the request if unset

// Optional pre-registered OAuth client. Setting both closes public client
// registration, so a caller needs the client secret as well as the shared one.
const OAUTH_CLIENT_ID     = process.env.OAUTH_CLIENT_ID || null;
const OAUTH_CLIENT_SECRET = process.env.OAUTH_CLIENT_SECRET || null;

// Where the client is allowed to be sent back to. Defaults to Claude's
// callbacks; override if you connect from somewhere else.
const DEFAULT_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback"
];
const OAUTH_REDIRECT_URIS = (process.env.OAUTH_REDIRECT_URIS || "")
  .split(/[\s,]+/).filter(Boolean);

if (!GITHUB_TOKEN)  { console.error("Missing GITHUB_TOKEN");  process.exit(1); }
if (!SHARED_SECRET) { console.error("Missing MCP_SHARED_SECRET"); process.exit(1); }
if (!!OAUTH_CLIENT_ID !== !!OAUTH_CLIENT_SECRET) {
  console.error("Set both OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET, or neither");
  process.exit(1);
}

// Override for testing against a mock, or for GitHub Enterprise Server.
const GH = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");

function safeEqual(a, b) {
  const ab = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

async function gh(path, { method = "GET", body } = {}) {
  const res = await fetch(GH + path, {
    method,
    headers: {
      "Authorization": `Bearer ${GITHUB_TOKEN}`,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "repo-creator-mcp"
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = data && data.message ? data.message : res.statusText;
    throw new Error(`GitHub ${res.status}: ${msg}`);
  }
  return data;
}

async function currentLogin() {
  const me = await gh("/user");
  return me.login;
}

function ok(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

function buildServer() {
  const server = new McpServer({ name: "repo-creator", version: "0.1.0" });

  server.tool(
    "whoami",
    "Return the GitHub account this server acts as, plus token scope sanity info.",
    {},
    async () => {
      const me = await gh("/user");
      return ok({ login: me.login, name: me.name, type: me.type, default_owner: GITHUB_OWNER || me.login });
    }
  );

  server.tool(
    "list_repos",
    "List repositories accessible to this server, newest first.",
    { limit: z.number().int().min(1).max(100).default(30) },
    async ({ limit }) => {
      const repos = await gh(`/user/repos?per_page=${limit}&sort=created&direction=desc`);
      return ok(repos.map(r => ({
        full_name: r.full_name, private: r.private, url: r.html_url,
        default_branch: r.default_branch, created_at: r.created_at
      })));
    }
  );

  server.tool(
    "create_repo",
    "Create a new GitHub repository. Returns full_name, clone URL and default branch.",
    {
      name: z.string().min(1),
      description: z.string().optional(),
      private: z.boolean().default(true),
      auto_init: z.boolean().default(true),
      owner: z.string().optional().describe("Org to create in. Omit for the authenticated user.")
    },
    async ({ name, description, private: isPrivate, auto_init, owner }) => {
      const org = owner || GITHUB_OWNER;
      const path = org ? `/orgs/${org}/repos` : "/user/repos";
      const repo = await gh(path, {
        method: "POST",
        body: { name, description, private: isPrivate, auto_init }
      });
      return ok({
        full_name: repo.full_name, html_url: repo.html_url,
        clone_url: repo.clone_url, default_branch: repo.default_branch, private: repo.private
      });
    }
  );

  server.tool(
    "put_files",
    "Create or update one or more files in a repo in a single commit (uses the git data API).",
    {
      repo: z.string().describe("owner/name or just name for the default owner"),
      branch: z.string().default("main"),
      message: z.string().default("Update files via repo-creator-mcp"),
      files: z.array(z.object({
        path: z.string(),
        content: z.string().describe("UTF-8 text content"),
        encoding: z.enum(["utf-8", "base64"]).default("utf-8")
      })).min(1)
    },
    async ({ repo, branch, message, files }) => {
      const full = repo.includes("/") ? repo : `${GITHUB_OWNER || await currentLogin()}/${repo}`;
      const [owner, name] = full.split("/");

      let baseSha = null, baseTree = null;
      try {
        const ref = await gh(`/repos/${owner}/${name}/git/ref/heads/${branch}`);
        baseSha = ref.object.sha;
        const commit = await gh(`/repos/${owner}/${name}/git/commits/${baseSha}`);
        baseTree = commit.tree.sha;
      } catch (e) {
        if (!String(e.message).includes("404")) throw e;
      }

      const blobs = [];
      for (const f of files) {
        const blob = await gh(`/repos/${owner}/${name}/git/blobs`, {
          method: "POST",
          body: { content: f.content, encoding: f.encoding === "base64" ? "base64" : "utf-8" }
        });
        blobs.push({ path: f.path.replace(/^\/+/, ""), mode: "100644", type: "blob", sha: blob.sha });
      }

      const tree = await gh(`/repos/${owner}/${name}/git/trees`, {
        method: "POST",
        body: baseTree ? { base_tree: baseTree, tree: blobs } : { tree: blobs }
      });

      const commit = await gh(`/repos/${owner}/${name}/git/commits`, {
        method: "POST",
        body: { message, tree: tree.sha, parents: baseSha ? [baseSha] : [] }
      });

      if (baseSha) {
        await gh(`/repos/${owner}/${name}/git/refs/heads/${branch}`, {
          method: "PATCH", body: { sha: commit.sha, force: false }
        });
      } else {
        await gh(`/repos/${owner}/${name}/git/refs`, {
          method: "POST", body: { ref: `refs/heads/${branch}`, sha: commit.sha }
        });
      }

      return ok({
        repo: full, branch, commit: commit.sha,
        files: blobs.map(b => b.path),
        url: `https://github.com/${full}/tree/${branch}`
      });
    }
  );

  server.tool(
    "get_file",
    "Read a text file from a repo.",
    { repo: z.string(), path: z.string(), ref: z.string().optional() },
    async ({ repo, path, ref }) => {
      const full = repo.includes("/") ? repo : `${GITHUB_OWNER || await currentLogin()}/${repo}`;
      const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const data = await gh(`/repos/${full}/contents/${encodeURIComponent(path).replace(/%2F/g, "/")}${q}`);
      const content = data.encoding === "base64"
        ? Buffer.from(data.content, "base64").toString("utf-8")
        : data.content;
      return { content: [{ type: "text", text: content }] };
    }
  );

  server.tool(
    "delete_repo",
    "Delete a repository. Irreversible - requires confirm to be the exact repo name.",
    { repo: z.string(), confirm: z.string().describe("Must exactly match the repo name") },
    async ({ repo, confirm }) => {
      const full = repo.includes("/") ? repo : `${GITHUB_OWNER || await currentLogin()}/${repo}`;
      const name = full.split("/")[1];
      if (confirm !== name) throw new Error(`Confirmation mismatch: expected "${name}"`);
      await gh(`/repos/${full}`, { method: "DELETE" });
      return ok({ deleted: full });
    }
  );

  return server;
}

const app = express();
app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: false })); // OAuth endpoints post form data

app.get("/health", (_req, res) => res.json({ ok: true, service: "repo-creator-mcp" }));

// claude.ai's connector dialog can only authenticate over OAuth, so the server
// is its own authorization server. Claude Code, which can send a static header,
// keeps working with the shared secret directly.
const oauthClient = OAUTH_CLIENT_ID
  ? {
      id: OAUTH_CLIENT_ID,
      secret: OAUTH_CLIENT_SECRET,
      redirectUris: OAUTH_REDIRECT_URIS.length ? OAUTH_REDIRECT_URIS : DEFAULT_REDIRECT_URIS
    }
  : null;

const oauth = mountOAuth(app, {
  sharedSecret: SHARED_SECRET,
  publicUrl: PUBLIC_URL,
  client: oauthClient
});

app.use("/mcp", (req, res, next) => {
  const auth = req.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : req.get("x-mcp-secret");
  if (token && (safeEqual(token, SHARED_SECRET) || oauth.verifyAccessToken(token))) {
    return next();
  }
  // Point unauthenticated clients at the metadata that starts the OAuth flow.
  res.set("WWW-Authenticate", oauth.challengeHeader(req));
  return res.status(401).json({ error: "unauthorized" });
});

app.post("/mcp", async (req, res) => {
  try {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP error:", err);
    if (!res.headersSent) res.status(500).json({ error: String(err.message || err) });
  }
});

// Stateless mode: there is no server-initiated stream and no session to end.
// Answer the SSE/session probes explicitly so clients get JSON-RPC, not an HTML 404.
app.all("/mcp", (_req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed. This server is stateless; use POST /mcp." },
    id: null
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`repo-creator-mcp listening on ${PORT}`);
  console.log(oauthClient
    ? `OAuth: pre-registered client "${OAUTH_CLIENT_ID}", public registration disabled`
    : "OAuth: dynamic client registration enabled");
});
