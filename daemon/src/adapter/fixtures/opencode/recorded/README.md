# opencode serve recordings

Recorded by `scripts/record/record-opencode.ts` against `opencode-ai@1.19.6` (`opencode serve --hostname=127.0.0.1`),
DeepSeek `deepseek-flash` through `OPENCODE_CONFIG_CONTENT` (OpenAI-compatible provider, key from env), temp HOME / XDG dirs.
Every request carries `x-opencode-directory: encodeURIComponent(cwd)`. Temp paths are `<TMP>`, the home directory `<HOME>`.

Line 1 is `{"recorded":{cli, at, scenario, model}}`. Later lines, each with `t` = ms since the recorder started:

- `{dir:"spawn", argv, env}`: server launch (env lists only the variable names set).
- `{dir:"stdout", body}`: the `server listening on <url>` line.
- `{dir:"send", method, path, body?}` and `{dir:"recv", method, path, status, body}`: one HTTP call and its reply (`body` is parsed JSON, or null for 204).
- `{dir:"send", method:"GET", path:"/event"}` then `{dir:"event", body:{id,type,properties}}`: one SSE `data:` frame each.
- `{dir:"sse-end"}` / `{dir:"sse-error"}` / `{dir:"error"}`: stream end, stream failure, recorder failure.
- `{dir:"restart", sessionId}` (resume only): the first server was stopped; the second server starts after it.

`GET /provider` is trimmed to the `connected` providers (the real reply is the whole models.dev catalogue, ~9 MB).
Scenarios: turn-ok, think, permission (once, then reject, in two sessions), question, todos, steer, interrupt, resume, models.
