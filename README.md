# agh-dl-server

DLS — a persistent download queue for Agnes Harness. Large files are split into
ranges, written to a part directory, resumed after a pause or a host restart,
and kept downloading while the conversation moves on.

## Tools

| Tool | What it does |
| --- | --- |
| `download_enqueue` | Queue one file (or several via `items`) without blocking. Returns a job id such as `J#1042`. Accepts HTTP(S) file URLs, URLs that serve a `.torrent`, and `magnet:` links. |
| `download_status` | List jobs (newest first), or one job by id. `summary` trims the payload. |
| `download_wait` | Block until a job reaches completed / failed / canceled, or the timeout expires. |
| `download_pause` / `download_resume` / `download_cancel` | Control an in-flight job. Only the session that enqueued it may do this. |
| `download_cleanup` | Remove finished records and leftover part files. `scope: "all"` also deletes the downloaded files. |

## Storage and permissions

Job records are written per-record as JSON under `AGH_HOME/dl-jobs` (default
`~/.agh/dl-jobs`); `AGH_DL_DATA_DIR` overrides the location. Part files live in
`~/.dls/parts` unless `partsDir` is configured.

The plugin process writes files with the host user's own permissions, so the
destination must be writable by that user. `AGH_DL_ACCESS_MODE=workspace-write`
restricts destinations to `AGH_DL_WRITABLE_ROOTS` (comma separated, defaults to
the process working directory); the default `danger-full-access` accepts any
destination the caller names.

## Configuration

Any of the upstream keys may be set through plugin config: `connectionsPerJob`,
`maxConcurrentJobs`, `maxConnectionsTotal`, `channel` (`auto` | `aria2`),
`proxy` / `noProxy` (empty means honour `HTTPS_PROXY` / `HTTP_PROXY` /
`ALL_PROXY`), `speedLimitKbps`, `aria2Path`, `aria2Port`, `checkpointSeconds`,
`btMaxPeers`, `btWebseedWorkers`, `btDht` (`auto` | `off`), `sessionBootWaitMs`,
`engineLimits`, `partsDir`.

The `aria2` channel is an escape hatch: it needs an `aria2c` binary, and without
one the job falls back to the built-in segmented engine and says so in the log.
Torrent and magnet jobs use the bundled BitTorrent engine; a magnet link needs a
tracker (`tr=`) or a web seed (`ws=`), or a reachable DHT.

## Differences from upstream

The host services the upstream build relied on are implemented inside the
plugin instead: job persistence uses local per-record JSON files rather than the
host storage domain, write permission is decided from the environment variables
above rather than a host sandbox policy service, and the system-prompt
announcement is dropped because the plugin API has no prompt surface. Tool
names, arguments and behaviour are otherwise unchanged.
