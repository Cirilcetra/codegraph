# CodeGraph MCP - Client Setup

This guide walks through hooking Claude Code, Cursor, and Windsurf up to a locally running
CodeGraph MCP server. Every example assumes the server is reachable at
`http://127.0.0.1:3748/mcp` and that you have a bearer token in `~/.codegraph/config.json`.

## 1. One-time prerequisites

CodeGraph runs entirely in-process. The graph is stored on disk via the embedded Kuzu
engine (a single folder under `~/.codegraph/graph`) and the tool-result cache is a
per-process in-memory LRU. No Docker, FalkorDB, or Redis required.

1. **Install (one of):**

   ```bash
   npm i -g @leanlabsinnov/codegraph
   # or, from this monorepo while developing:
   pnpm install && pnpm -r build
   ```

2. **Configure an LLM provider:**

   ```bash
   codegraph config llm set byo-openai      # or local-ollama / byo-anthropic / byo-google
   export OPENAI_API_KEY=sk-...
   codegraph config llm test                # verifies wire-up with a 5-token gen + 1 embed
   ```

3. **Index a repo** so the server has something to answer questions about:

   ```bash
   codegraph index ./fixtures/sample-app
   ```

   You should see something like `Indexed 142 nodes, 311 edges in 2.87s`.

4. **Boot the MCP server.** The first run generates and stores a fresh bearer token at
   `~/.codegraph/config.json`. Subsequent runs reuse it.

   ```bash
   codegraph serve
   ```

   Sample output:

   ```text
   codegraph mcp listening on http://127.0.0.1:3748/mcp
   ```

5. **Read the bearer token** so you can paste it into client config:

   ```bash
   codegraph config show | jq -r '.server.bearerToken'
   # -> 4f3a9d1c0b... (32 hex chars)
   ```

   Equivalent shell one-liner:

   ```bash
   jq -r '.mcpToken // .server.bearerToken' ~/.codegraph/config.json
   ```

## 2. Health check

Before configuring any client, confirm the server is reachable and authentication is
wired up correctly:

```bash
# Liveness (no auth required)
curl -sf http://127.0.0.1:3748/healthz
# -> {"ok":true}

# Authenticated SSE handshake - should not respond with 401/403
TOKEN=$(jq -r '.mcpToken // .server.bearerToken' ~/.codegraph/config.json)
curl -i -N -H "Authorization: Bearer ${TOKEN}" -H "Accept: text/event-stream" \
  http://127.0.0.1:3748/mcp | head -n 5
```

You should see `HTTP/1.1 200 OK` and `content-type: text/event-stream` followed by an
`event: endpoint` payload. Hit `Ctrl-C` to close the stream.

## 3. Claude Code

> Claude Code marks raw SSE as deprecated in favor of streamable HTTP, but the SSE
> transport still works against local servers. Use whichever is convenient.

### 3a. Per-project (`.mcp.json` checked into VCS)

Create `.mcp.json` at the project root:

```json
{
  "mcpServers": {
    "codegraph": {
      "type": "sse",
      "url": "http://127.0.0.1:3748/mcp",
      "headers": {
        "Authorization": "Bearer ${CODEGRAPH_TOKEN}"
      }
    }
  }
}
```

Export `CODEGRAPH_TOKEN` in your shell so the file stays free of secrets:

```bash
export CODEGRAPH_TOKEN=$(jq -r '.mcpToken // .server.bearerToken' ~/.codegraph/config.json)
```

### 3b. CLI shortcut (writes to `~/.claude.json`)

```bash
claude mcp add --transport sse codegraph http://127.0.0.1:3748/mcp \
  --header "Authorization: Bearer $(jq -r '.mcpToken // .server.bearerToken' ~/.codegraph/config.json)"
```

### 3c. Verify

Inside Claude Code:

```text
/mcp
```

You should see a `codegraph` entry listing **10 tools**:

- `search_symbol`
- `find_file`
- `search_semantic`
- `get_file_context`
- `find_callers`
- `get_component_tree`
- `affected_by`
- `get_dependencies`
- `blast_radius`
- `nl_query`

## 4. Cursor

Cursor reads `mcpServers` from `.cursor/mcp.json` (project) or `~/.cursor/mcp.json`
(global). Bearer-authenticated SSE servers use the `url` + `headers` shape:

```json
{
  "mcpServers": {
    "codegraph": {
      "url": "http://127.0.0.1:3748/mcp",
      "headers": {
        "Authorization": "Bearer ${CODEGRAPH_TOKEN}"
      }
    }
  }
}
```

After saving, open Cursor's "Settings → MCP" panel. `codegraph` should show as
**connected** with 10 tools. If you don't see it, click the refresh icon.

## 5. Windsurf

Windsurf's MCP config lives at `~/.codeium/windsurf/mcp_config.json` and follows the
same `mcpServers` shape as Cursor:

```json
{
  "mcpServers": {
    "codegraph": {
      "serverUrl": "http://127.0.0.1:3748/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TOKEN_HERE"
      }
    }
  }
}
```

Restart Windsurf (or run `/refresh-tools` in Cascade) after editing the file. The
Cascade chat view's tool drawer should list the same 10 tools.

## 6. Headless end-to-end smoke (no client required)

If you want to confirm the server is healthy without firing up a client, run the
bundled smoke script. It boots the server with fake Phase-1 deps and verifies the SSE
handshake, the bearer-auth middleware, `tools/list`, and a `tools/call` round-trip:

```bash
pnpm --filter @codegraph/mcp-server smoke:e2e
```

Expected output (port number will differ):

```text
[smoke] server bound to http://127.0.0.1:53452
[smoke] /healthz ok
[smoke] auth rejection ok
[smoke] MCP client connected
[smoke] tools/list -> 10 tools
[smoke] tools/call search_symbol -> 1 match
[smoke] OK
```

## 7. End-to-end smoke test (against `fixtures/sample-app`)

Once any client is connected, paste the following prompts and confirm a tool call is
made:

| Prompt | Expected tool | Sample answer shape |
|--------|---------------|---------------------|
| "What calls `useAuth` in this codebase?" | `find_callers` | List of callers with `path`+`line` |
| "Find files matching `routes/api`" | `find_file` | Paths under `app/api/**` |
| "Give me the file context for `src/lib/db.ts`." | `get_file_context` | Imports, exports, defined symbols |
| "Show me the component tree rooted at `App`." | `get_component_tree` | Nested `RENDERS` descendants |
| "What's the blast radius of changing `formatPrice`?" | `blast_radius` | `totalDependents` + sample |
| "Find symbols semantically similar to 'JWT auth helper'." | `search_semantic` | Top-k ranked symbols |
| "Using nl_query, list every Route node and its method." | `nl_query` | `accepted: true`, rows of routes |

The Phase-1 fixture (`fixtures/sample-app`) is shipped as a deterministic 30-file
Next.js + Express hybrid app, so the same prompts should produce consistent results
across machines.

## 8. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `/mcp` shows 0 tools | Wrong port or bearer token | Re-export `CODEGRAPH_TOKEN`; restart the client |
| `HTTP 401 Missing bearer token` | `Authorization` header missing | Make sure the client config has `headers` set, not `env` |
| `HTTP 403 Invalid bearer token` | Token rotated since config was written | Re-read `~/.codegraph/config.json` and update the client config |
| `connect ECONNREFUSED 127.0.0.1:3748` | Server not running | `codegraph serve` |
| `vector extension unavailable` (warning at startup) | Kuzu vector extension failed to load | Re-run `codegraph doctor`. Lexical tools still work; only `search_semantic` is disabled. |
| `nl_query` returns `accepted: false` | LLM produced a mutating Cypher | Inspect `rejectedCypher`; the allowlist (read-only `MATCH`/`WITH`/`RETURN`/`UNWIND`) is intentional. Reword the question. |
| Vector tool returns no rows | `embeddingNamespace` mismatch | Re-index with the LLM provider you want to query against (`codegraph index <repo>`). |
| Server crashes on boot with `@codegraph/graph-db` import error | Workspace not built (dev mode) | `pnpm -r build` from the repo root, then retry. |

## 9. Reference

- Server bearer token lives at `~/.codegraph/config.json` (`mcpToken` field).
- Default port: `3748`. Override with `--port` or `CODEGRAPH_PORT`.
- Default host: `127.0.0.1` (loopback only). Override with `--host` or `CODEGRAPH_HOST`.
- Default tool-result cache TTL: `30s`. Override with `--ttl` or `CODEGRAPH_CACHE_TTL`.
- `nl_query` Cypher allowlist is enforced in `packages/mcp-server/src/cypher-guard.ts`.
- Tool argument schemas live under `packages/mcp-server/src/tools/`.
