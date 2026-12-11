// Drives the MCP server over Streamable HTTP exactly as a real client would.
const URL_ = process.env.MCP_URL || "http://127.0.0.1:3200/mcp";
const SECRET = process.env.MCP_SHARED_SECRET || "test-secret";
let id = 0;
let failures = 0;

async function rpc(method, params) {
  const res = await fetch(URL_, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${SECRET}`,
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream"
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })
  });
  const text = await res.text();
  const line = text.split("\n").find(l => l.startsWith("data: "));
  if (!line) throw new Error(`no data frame (HTTP ${res.status}): ${text.slice(0, 300)}`);
  return JSON.parse(line.slice(6));
}

async function call(name, args = {}) {
  const r = await rpc("tools/call", { name, arguments: args });
  if (r.error) throw new Error(`${name} transport error: ${JSON.stringify(r.error)}`);
  const text = r.result.content.map(c => c.text).join("");
  if (r.result.isError) throw new Error(`${name} tool error: ${text}`);
  return text;
}

function check(label, cond, detail = "") {
  if (cond) { console.log(`  PASS  ${label}`); }
  else { console.log(`  FAIL  ${label}${detail ? " -> " + detail : ""}`); failures++; }
}

await rpc("initialize", {
  protocolVersion: "2024-11-05", capabilities: {},
  clientInfo: { name: "e2e", version: "1" }
});

console.log("\nwhoami");
const who = JSON.parse(await call("whoami"));
check("returns login", who.login === "mockuser", JSON.stringify(who));
check("default_owner falls back to login", who.default_owner === "mockuser");

console.log("\ncreate_repo");
const repo = JSON.parse(await call("create_repo", { name: "demo-app", description: "d" }));
check("full_name", repo.full_name === "mockuser/demo-app", repo.full_name);
check("private by default", repo.private === true);
check("default_branch main", repo.default_branch === "main");

console.log("\nlist_repos");
const list = JSON.parse(await call("list_repos", {}));
check("includes new repo", list.some(r => r.full_name === "mockuser/demo-app"));

console.log("\nput_files (first commit onto auto-init'd main)");
const put1 = JSON.parse(await call("put_files", {
  repo: "demo-app",
  message: "Add app files",
  files: [
    { path: "index.js", content: "console.log('hi');\n" },
    { path: "src/util.js", content: "export const x = 1;\n" },
    { path: "/leading-slash.txt", content: "stripped\n" }
  ]
}));
check("commit sha returned", !!put1.commit);
check("3 files reported", put1.files.length === 3, JSON.stringify(put1.files));
check("leading slash stripped", put1.files.includes("leading-slash.txt"), JSON.stringify(put1.files));
check("nested path kept", put1.files.includes("src/util.js"));

console.log("\nget_file (read back what was written)");
check("index.js round-trips", (await call("get_file", { repo: "demo-app", path: "index.js" })) === "console.log('hi');\n");
check("nested file round-trips", (await call("get_file", { repo: "demo-app", path: "src/util.js" })) === "export const x = 1;\n");
check("auto-init README survived", (await call("get_file", { repo: "demo-app", path: "README.md" })) === "# demo-app");

console.log("\nput_files (second commit, update + add, base_tree preserved)");
const put2 = JSON.parse(await call("put_files", {
  repo: "mockuser/demo-app",
  message: "Update index",
  files: [{ path: "index.js", content: "console.log('bye');\n" }]
}));
check("new commit differs", put2.commit !== put1.commit);
check("updated content", (await call("get_file", { repo: "demo-app", path: "index.js" })) === "console.log('bye');\n");
check("untouched file preserved", (await call("get_file", { repo: "demo-app", path: "src/util.js" })) === "export const x = 1;\n");

console.log("\nput_files (base64 encoding)");
await call("put_files", {
  repo: "demo-app",
  files: [{ path: "bin.txt", content: Buffer.from("binaryé").toString("base64"), encoding: "base64" }]
});
check("base64 decodes", (await call("get_file", { repo: "demo-app", path: "bin.txt" })) === "binaryé");

console.log("\nput_files (brand-new branch with no ref yet)");
const put3 = JSON.parse(await call("put_files", {
  repo: "demo-app", branch: "feature-x",
  files: [{ path: "only-here.txt", content: "branch content\n" }]
}));
check("branch created", put3.branch === "feature-x");
check("file readable on that ref",
  (await call("get_file", { repo: "demo-app", path: "only-here.txt", ref: "feature-x" })) === "branch content\n");

console.log("\ndelete_repo guard");
let guarded = false;
try { await call("delete_repo", { repo: "demo-app", confirm: "wrong" }); }
catch (e) { guarded = /Confirmation mismatch/.test(e.message); }
check("wrong confirm rejected", guarded);
const del = JSON.parse(await call("delete_repo", { repo: "demo-app", confirm: "demo-app" }));
check("correct confirm deletes", del.deleted === "mockuser/demo-app");
check("gone from list", !(JSON.parse(await call("list_repos", {}))).some(r => r.full_name === "mockuser/demo-app"));

console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
