// Minimal in-memory GitHub API stand-in: enough of /user, /user/repos,
// git blobs/trees/commits/refs and /contents to exercise the MCP server.
import express from "express";
import crypto from "node:crypto";

const app = express();
app.use(express.json({ limit: "25mb" }));

const LOGIN = "mockuser";
const repos = new Map();          // "owner/name" -> repo
const blobs = new Map();          // sha -> {content, encoding}
const trees = new Map();          // sha -> [entries]
const commits = new Map();        // sha -> {tree, parents, message}
const refs = new Map();           // "owner/name#branch" -> sha
const calls = [];

const sha = (s) => crypto.createHash("sha1").update(s).digest("hex");

app.use((req, _res, next) => { calls.push(`${req.method} ${req.path}`); next(); });

// auth check mirrors the real API closely enough to catch a missing header
app.use((req, res, next) => {
  if (!(req.get("authorization") || "").startsWith("Bearer ")) {
    return res.status(401).json({ message: "Bad credentials" });
  }
  next();
});

app.get("/user", (_req, res) => res.json({ login: LOGIN, name: "Mock User", type: "User" }));

app.get("/user/repos", (_req, res) => res.json([...repos.values()]));

function makeRepo(owner, name, body) {
  const repo = {
    full_name: `${owner}/${name}`, name, private: body.private !== false,
    html_url: `https://github.com/${owner}/${name}`,
    clone_url: `https://github.com/${owner}/${name}.git`,
    default_branch: "main", created_at: new Date().toISOString()
  };
  repos.set(repo.full_name, repo);
  if (body.auto_init) {
    const bSha = sha("# " + name);
    blobs.set(bSha, { content: "# " + name, encoding: "utf-8" });
    const tSha = sha("tree:" + bSha);
    trees.set(tSha, [{ path: "README.md", mode: "100644", type: "blob", sha: bSha }]);
    const cSha = sha("commit:" + tSha);
    commits.set(cSha, { tree: { sha: tSha }, parents: [], message: "Initial commit" });
    refs.set(`${repo.full_name}#main`, cSha);
  }
  return repo;
}

app.post("/user/repos", (req, res) => res.status(201).json(makeRepo(LOGIN, req.body.name, req.body)));
app.post("/orgs/:org/repos", (req, res) => res.status(201).json(makeRepo(req.params.org, req.body.name, req.body)));

app.get("/repos/:o/:r/git/ref/heads/:branch", (req, res) => {
  const key = `${req.params.o}/${req.params.r}#${req.params.branch}`;
  if (!refs.has(key)) return res.status(404).json({ message: "Not Found" });
  res.json({ ref: `refs/heads/${req.params.branch}`, object: { sha: refs.get(key) } });
});

app.get("/repos/:o/:r/git/commits/:sha", (req, res) => {
  const c = commits.get(req.params.sha);
  if (!c) return res.status(404).json({ message: "Not Found" });
  res.json({ sha: req.params.sha, tree: c.tree, parents: c.parents, message: c.message });
});

app.post("/repos/:o/:r/git/blobs", (req, res) => {
  const { content, encoding } = req.body;
  const s = sha(`${encoding}:${content}`);
  blobs.set(s, { content, encoding });
  res.status(201).json({ sha: s });
});

app.post("/repos/:o/:r/git/trees", (req, res) => {
  const { base_tree, tree } = req.body;
  const merged = new Map();
  if (base_tree) for (const e of (trees.get(base_tree) || [])) merged.set(e.path, e);
  for (const e of tree) merged.set(e.path, e);
  const entries = [...merged.values()];
  const s = sha("tree:" + JSON.stringify(entries));
  trees.set(s, entries);
  res.status(201).json({ sha: s, tree: entries });
});

app.post("/repos/:o/:r/git/commits", (req, res) => {
  const { message, tree, parents } = req.body;
  const s = sha("commit:" + tree + JSON.stringify(parents) + message);
  commits.set(s, { tree: { sha: tree }, parents, message });
  res.status(201).json({ sha: s, tree: { sha: tree }, parents, message });
});

app.patch("/repos/:o/:r/git/refs/heads/:branch", (req, res) => {
  refs.set(`${req.params.o}/${req.params.r}#${req.params.branch}`, req.body.sha);
  res.json({ object: { sha: req.body.sha } });
});

app.post("/repos/:o/:r/git/refs", (req, res) => {
  const branch = req.body.ref.replace("refs/heads/", "");
  refs.set(`${req.params.o}/${req.params.r}#${branch}`, req.body.sha);
  res.status(201).json({ object: { sha: req.body.sha } });
});

app.get("/repos/:o/:r/contents/*", (req, res) => {
  const path = req.params[0];
  const branch = req.query.ref || "main";
  const head = refs.get(`${req.params.o}/${req.params.r}#${branch}`);
  if (!head) return res.status(404).json({ message: "Not Found" });
  const entry = (trees.get(commits.get(head).tree.sha) || []).find(e => e.path === path);
  if (!entry) return res.status(404).json({ message: "Not Found" });
  const b = blobs.get(entry.sha);
  const raw = b.encoding === "base64" ? Buffer.from(b.content, "base64") : Buffer.from(b.content, "utf-8");
  res.json({ path, encoding: "base64", content: raw.toString("base64") });
});

app.delete("/repos/:o/:r", (req, res) => {
  repos.delete(`${req.params.o}/${req.params.r}`);
  res.status(204).end();
});

app.get("/__calls", (_req, res) => res.json(calls));
app.use((req, res) => res.status(404).json({ message: `Not Found: ${req.method} ${req.path}` }));

const PORT = Number(process.env.MOCK_PORT || 4100);
app.listen(PORT, "127.0.0.1", () => console.log(`mock github on ${PORT}`));
