# repo-creator-mcp

A tiny MCP server that gives Claude the ability to create and populate GitHub
repositories, so that new projects can go straight from idea to a Railway
deployment without any manual repo wrangling.

## Tools

- `whoami` - which GitHub account the server acts as
- `list_repos` - recent repositories
- `create_repo` - create a repo (private by default, auto-initialised)
- `put_files` - create/update many files in one commit
- `get_file` - read a text file back
- `delete_repo` - delete a repo (requires exact-name confirmation)

## Environment variables

| Variable | Required | Notes |
| --- | --- | --- |
| `GITHUB_TOKEN` | yes | A GitHub PAT. See [Token scopes](#token-scopes) below. |
| `MCP_SHARED_SECRET` | yes | Any long random string. Callers must send it as `Authorization: Bearer <secret>`. |
| `GITHUB_OWNER` | no | Organisation to create repos under. Omit to use your personal account. |
| `PORT` | no | Railway sets this automatically. |
| `PUBLIC_URL` | no | Public base URL, e.g. `https://your-app.up.railway.app`. Only needed if the OAuth URLs come out wrong; otherwise inferred from the request. |
| `OAUTH_CLIENT_ID` | no | Pre-registered OAuth client. Set with `OAUTH_CLIENT_SECRET` to close public client registration. |
| `OAUTH_CLIENT_SECRET` | no | Secret for that client. Required at the token endpoint. |
| `OAUTH_REDIRECT_URIS` | no | Whitespace or comma separated. Defaults to Claude's callbacks (`https://claude.ai/api/mcp/auth_callback` and the `claude.com` equivalent). |
| `GITHUB_API_URL` | no | Override the API base URL. Defaults to `https://api.github.com`; used by the test suite and for GitHub Enterprise Server. |

## Token scopes

Either kind of PAT works.

**Classic token** - tick these scopes:

| Scope | Needed for |
| --- | --- |
| `repo` | Everything except deleting repos: `list_repos`, `create_repo`, `put_files`, `get_file`. Covers private repos. |
| `delete_repo` | The `delete_repo` tool only. `repo` does not include it - without this the tool returns 403. Leave it off if you would rather the server could not delete anything. |
| `workflow` | Writing files under `.github/workflows/`. GitHub rejects those pushes without it, so `put_files` fails on CI files. Only needed if the server should scaffold GitHub Actions. |

**Fine-grained token** - set Repository access to "All repositories" (otherwise it
cannot see repos it creates), and grant Administration (read/write) for creating
and deleting repos, Contents (read/write) for pushing files, and Workflows
(read/write) if you need `.github/workflows/` files.

Note that this token is what the *server* uses to act on GitHub. It is unrelated
to the Railway GitHub App, which is what lets Railway pull this repo to build it.

## Deploy on Railway

1. Push this folder to a GitHub repo.
2. New Project -> Deploy from GitHub repo.
3. Add the environment variables above.
4. Generate a domain. The MCP endpoint is `https://<your-domain>/mcp`.

## Connect to Claude

The two surfaces authenticate differently.

### Claude Code

Claude Code can send a static header, so the shared secret is enough:

    claude mcp add --transport http repo-creator https://<your-domain>/mcp \
      --header "Authorization: Bearer <your MCP_SHARED_SECRET>"

### claude.ai web, mobile and Desktop

The custom-connector dialog has no field for a bearer token or custom header -
it only speaks OAuth. So the server acts as its own OAuth 2.1 authorization
server, and there is nothing to configure beyond the URL:

Settings -> Connectors -> Add custom connector, URL `https://<your-domain>/mcp`.

Claude discovers the OAuth metadata, registers itself, and sends you to a page
asking for the shared secret. Enter `MCP_SHARED_SECRET` and it connects.

If `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET` are set, open the dialog's
**Advanced settings** and paste them in as the OAuth Client ID and Client
Secret. Public registration is refused in that mode, so a caller needs the
client secret *and* the shared secret.

Tokens are signed rather than stored, so a Railway redeploy does not sign you
out. Changing `MCP_SHARED_SECRET` invalidates every issued token, which is how
you revoke access.

## Who can use the server

Three things stand between a stranger and your GitHub account:

- **The shared secret.** Every route under `/mcp` requires either it or an
  access token derived from it. The authorize page is rate limited to 10 failed
  attempts per IP per 15 minutes, so it cannot be brute forced quickly.
- **The client secret**, when configured. Without it the token endpoint returns
  401, so an authorization code is useless on its own.
- **Redirect URI matching.** Codes are only ever sent to a registered URI, so
  an attacker cannot have one delivered to a host they control.

To revoke everything, rotate `MCP_SHARED_SECRET`: it is the key that signs
tokens, so every issued token stops verifying immediately.

## Local test

    npm install
    GITHUB_TOKEN=... MCP_SHARED_SECRET=test npm start
    curl -s localhost:3000/health

## Test suite

`npm test` boots a mock GitHub API and the server on scratch ports and runs two
suites against them. No GitHub token or network access needed.

The tool suite drives every tool over the real Streamable HTTP transport - repo
creation, multi-file commits, updating an existing tree, base64 content,
committing to a branch that does not exist yet, reading files back, and the
`delete_repo` confirmation guard.

The OAuth suite walks the flow the way claude.ai does - metadata discovery, the
401 challenge, dynamic client registration, PKCE authorization, code exchange,
using the token against `/mcp`, and refresh - plus the refusals: a wrong secret,
plain PKCE, a mismatched `code_verifier`, a replayed code, a forged token, and a
non-https redirect URI.

A third suite runs a second instance configured with a pre-registered client and
checks that registration is closed, that the token endpoint rejects a missing or
wrong client secret over both form and Basic auth, that an unknown `client_id`
or unregistered redirect URI is refused, and that repeated wrong secrets get
rate limited.

    npm test
