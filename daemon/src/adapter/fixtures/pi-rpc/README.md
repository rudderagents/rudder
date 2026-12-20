# pi RPC recordings

`recorded/<scenario>.jsonl` come from `scripts/record/record-pi-rpc.ts` (pi 1.5.2, `pi --mode rpc`, DeepSeek
`deepseek-flash`, temp `PI_CODING_AGENT_DIR` and `HOME`). Paths are `<TMP>` / `<HOME>`; keys and emails are scrubbed.

Line 1 is `{"recorded": {cli, at, scenario}}`. Every other line is one of:

- `{"dir":"spawn","argv":[...]}` the launch line (one per process; `resume` has two)
- `{"dir":"in","frame":{...}}` a JSON line written to pi's stdin (commands carry `id` except `prompt`; `extension_ui_response` answers by the request `id`)
- `{"dir":"out","frame":{...}}` a JSON line from pi's stdout (responses, events, `extension_ui_request`)
- `{"dir":"out","raw":"..."}` a stdout line that was not JSON; `{"dir":"err","text":"..."}` stderr

Scenarios: `turn-ok`, `think`, `approval` (Rudder's extension; write allowed, bash denied, bash exit code 3, edit allowed),
`steer` (prompt with `streamingBehavior:"steer"` during a bash tool), `interrupt` (queued steer, `clear_queue`, `abort`),
`resume` (`get_state.sessionFile`, new process, `switch_session`), `models`, `thinking-level`, `compaction`
(`compaction.keepRecentTokens` lowered to 150 in the temp settings so a manual `compact` has something to cut).

Facts the adapter relies on (all seen in these files):

- `message_update` carries `usage` (cumulative for the message; zeros until the last updates) and `assistantMessageEvent` `{type: text_start|text_delta|text_end|thinking_start|thinking_delta|thinking_end, contentIndex, delta?}`.
- `tool_execution_start` has `args`; `tool_execution_update` repeats `args` and has `partialResult`; `tool_execution_end` has `result`, `isError`, `durationMs` (absent when blocked).
- Bash exit code is `result.structuredContent.exit_code` (not `details.exitCode`); `edit` diff is `result.details.patch`.
- `extension_ui_request` (`confirm`) arrives after `tool_execution_start` of the gated call: `{id, method:"confirm", title, message}`.
- `agent_settled` is `{aborted}`; for `abort` it precedes the `abort` response.
