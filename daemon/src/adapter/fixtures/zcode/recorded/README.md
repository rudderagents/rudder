# ZCode recorded fixtures

Frames are `{direction, frame}` NDJSON as seen on `zcode app-server --stdio` (paths replaced with `<TMP>`, no credentials).
`text` / `approval` were recorded on ZCode v3.18.2 (CLI 0.17.1). `ask` / `plan` / `image` / `mode-*` were recorded on
ZCode v4.0.0 (CLI 0.18.0, macOS arm64 ZIP, SHA256 64fbb25b...64da) with the BYOK `deepseek-flash` (Anthropic interface,
`reasoningLevel=disabled`), a temp `ZCODE_DATA_BASE_DIR`, `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` and
`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` pointing into the bundle. The probe answered `session/requestRuntimePreferences` with
`askUserQuestionAutoResolutionEnabled: false` and left `interaction/requestPermission` pending.

Vendor schema: zai-org/ZCode v4.0.0, `packages/shared/src/zcode-protocol-v4/{submission,session-config,create-session-config,command,attachment-ref}.ts`
and `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/interaction-broker.ts`.

## User input: `interaction/requestUserInput` (reverse request, has an `id`)

Params: `{ input, prompt, questions[], requestId, schema, sessionId, toolCallId, toolName, turnId, origin? }`.
- `AskUserQuestion`: `schema: {toolName}`, `questions[] = {header, question, multiSelect, options[{label, description, value}]}`; `input.questions` is the raw tool input.
- `ExitPlanMode` (plan approval): `schema: {interaction: "plan_approval", toolName: "ExitPlanMode"}`, `input.plan` is the markdown plan, one question `"Review this implementation plan."` with a single option `{label: "Approve", value: "approve"}`.
- The same request also appears in v4 state as `pendingInteractions[] = {interactionId (== requestId), kind: "userInput", payload: {kind: "userInput", freeText: true, toolName, input, ...}}`.

Result (`zcodeUserInputResponseSchema`): `{ action: "accept" | "decline" | "cancel", content?: { answers: { [questionText]: label }, annotations? } }`.
`accept` with `content.answers` keyed by the question text is what `ask.jsonl` / `plan.jsonl` record. The v4 alternative is
`resolveInteraction {interactionId, answer: {freeText | optionId | action, content}}`; `freeText` maps to `content.answer`.

## Mode enum

`submissionModeSchema = z.enum(["build", "edit", "plan", "yolo", "guarded"])` (`auto` is runtime-internal, not submittable).
`createSession.payload.config.mode` is a free `string` (optional); `sendText.payload.mode` takes the enum; `planEnabled?: boolean` is separate
(state shows `planEnabled: true` in plan mode). Recorded: `mode-build|edit|yolo|guarded.jsonl` (one no-tool turn each, session
created and sent with that mode; snapshot `config.mode` echoes it) and `plan.jsonl` (plan mode through ExitPlanMode approval;
state mode returns to `build` afterwards).

## Images

`sendText.payload.attachments?: AttachmentRef[]`, `AttachmentRef = {ref, fileName, mime, bytes, sourceKind?, messageCount?, previewRef?}` (strict).
`ref` is either an absolute local path (desktop style, read by core) or a `scheme://` URI from the chunked attachment upload
(`zcode-artifact://`); video/PDF use the same field. `image.jsonl` sends a local-path PNG; `deepseek-flash` accepts image input and answers "Red".
No inline base64 field exists on the command. `createSession` and `editUserQuery` accept the same `attachments` shape.
