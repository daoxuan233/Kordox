# kordox-ctx-mcp

Local, read-only MCP tools over stdio. Start one process per card:

    kordox-ctx-mcp --worktree <absolute-dir> --audit <absolute-file-or-dir> [--bundle-root <absolute-dir>] [--baseline <commit-sha>] [--max-response-bytes <bytes>] [--max-repo-map-tokens <tokens>]

The controller supplies trusted, existing directories. The audit destination can
also be a directory (the file is then named context-mcp.jsonl). This is the only
file the server writes. Startup rejects audit destinations inside either readable
root. Successful calls record `"status":"ok"` and `"status_code":0`; failures
record `"status":"error"` and the numeric error code, without file content.
The Git repository
metadata and Git executable are controller-managed, not client inputs. With no
explicit baseline, the server pins the local worktree's HEAD at startup. A
directory without a commit still supports all tools except contract_diff.

Requests use JSON-RPC 2.0, one JSON object per line, or Content-Length framing.
Replies use the request's framing; notifications have no reply. A successful
tool call returns one MCP text content block. The response limit (default and
maximum 65,536 bytes) includes the serialized JSON-RPC success envelope, both
representations of structured data, and JSON escaping. Transport headers and
the line delimiter are not counted. Map and diff text are truncated on UTF-8
boundaries; an indivisible result or read with no room to make progress fails
with `-32001`. The repo map token ceiling defaults to 16,384 (four bytes per
token); larger client budgets are clamped. Startup flags can lower but not
raise either ceiling.

| Tool | Arguments | Result |
| --- | --- | --- |
| repo_map | token_budget (nonnegative integer) | Ranked file names and symbols, at most four UTF-8 bytes per budget unit |
| symbol_search | q | At most 50 matches, with path and one-based line |
| read_range | path, start, optional end | Half-open byte range, at most 65,536 bytes per page |
| callers_callees | symbol | Names of callers and callees; approximate is always true |
| contract_diff | optional since (local commit SHA) | Added and removed public signatures, at most 65,536 bytes |

Tool paths must be worktree-relative or use `bundle:<relative-path>`. Rooted
and absolute tool paths are denied even when they point inside a readable root.
Without `--bundle-root`, every `bundle:` request is denied. Either spelling
of a path inside an assigned embedded bundle uses the bundle handle and its
own ignore rules, not the worktree's `.gitignore`. Credential files, nested
`.kordox` directories and symlinks are still denied.

`read_range` exposes the same page as `result.structuredContent` and as JSON
in `result.content[0].text`, for example
`{"content":"@@ last hunk @@","encoding":"utf-8","nextOffset":null}`.
Append the UTF-8 bytes of `content`, or base64-decode it when `encoding` is
`"base64"`. Pass `nextOffset` as the next `start` with the same `end` until
it is null. Offsets and audit byte counts refer to original file bytes, not
encoded text. The two pagination fields are also mirrored in `_meta`.

Only `read_range` reads the bundle. Mapping, symbol lookup, call graphs and
both sides of a contract diff exclude the bundle and all `.kordox` subtrees.
Symbol discovery parses Rust, TypeScript/TSX, JavaScript/JSX, and Python.
Other UTF-8 text uses lexical matching. Discovery skips binary files and
sources over 8 MiB; signature comparison reports oversized source as an error
rather than claiming it was deleted. Direct paged reads have no such file-size
limit. Git history is read as local tree objects and raw blobs, without diff
drivers, text conversion, or fetching missing objects.

### Parser dependencies (P1)

The pinned direct packages all declare MIT: `tree-sitter 0.25.10`,
`tree-sitter-rust 0.24.0`, `tree-sitter-typescript 0.23.2`,
`tree-sitter-javascript 0.23.1`, and `tree-sitter-python 0.23.6`.
Relative to the integration lockfile, the only new transitive packages are
`tree-sitter-language 0.1.9` (MIT) and `streaming-iterator 0.1.9`
(MIT OR Apache-2.0). Existing build dependencies, including `cc`, can use
the locked versions without upgrades.
