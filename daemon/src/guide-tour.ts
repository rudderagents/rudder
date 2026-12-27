import { createHash } from "node:crypto"
import type { ToolDiff } from "./adapter/types"
import { type AppLocale, appLocale } from "./app-locale"
import { snapshotPatch, type TurnChanges } from "./turn-changes"
import { gitDiff, gitStatus, WORKSPACE_ROOT } from "./workspace"

const GUIDE_TOUR_SCHEMA_V1 = "gt-v1"
const MAX_CACHE_ENTRIES = 64
const MAX_CACHE_BYTES = 4 * 1024 * 1024
const MAX_INPUT_DIFF_BYTES = 512 * 1024
const MAX_STEPS = 8
const PREFERRED_STEPS = 6
const MAX_SNIPPET_LINES = 16

export type GuideTourIntent = "guard" | "behavior" | "api" | "state" | "ui" | "config" | "test" | "docs" | "refactor" | "other"

export interface GuideTourLine {
  kind: "ctx" | "add" | "del"
  oldLine?: number
  newLine?: number
  text: string
}

export interface GuideTourSnippet {
  path: string
  startLine: number
  endLine: number
  added: number
  removed: number
  lines: GuideTourLine[]
}

export interface GuideTourStep {
  id: string
  index: number
  total: number
  intent: GuideTourIntent
  shortTitle: string
  title: string
  summary: string
  files: string[]
  snippet: GuideTourSnippet
}

export interface GuideTour {
  fingerprint: string
  locale: AppLocale
  cached: boolean
  steps: GuideTourStep[]
}

interface ParsedHunk {
  path: string
  oldStart: number
  newStart: number
  header: string
  lines: GuideTourLine[]
  added: number
  removed: number
  intent: GuideTourIntent
}

const cache = new Map<string, { tour: GuideTour; bytes: number }>()
let cacheBytes = 0

function cacheGet(key: string): GuideTour | undefined {
  const hit = cache.get(key)
  if (!hit) return undefined
  cache.delete(key)
  cache.set(key, hit)
  return { ...hit.tour, cached: true }
}

function cacheSet(key: string, tour: GuideTour): void {
  const bytes = JSON.stringify(tour).length * 2
  if (bytes > MAX_CACHE_BYTES / 2) return
  const existing = cache.get(key)
  if (existing) {
    cacheBytes -= existing.bytes
    cache.delete(key)
  }
  while (cache.size >= MAX_CACHE_ENTRIES || cacheBytes + bytes > MAX_CACHE_BYTES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    const dropped = cache.get(oldest)
    cache.delete(oldest)
    if (dropped) cacheBytes -= dropped.bytes
  }
  cache.set(key, { tour, bytes })
  cacheBytes += bytes
}

export function clearGuideTourCache(): void {
  cache.clear()
  cacheBytes = 0
}

function normalizeLocale(raw?: string): AppLocale {
  return appLocale(raw)
}

function classifyIntent(path: string, lines: GuideTourLine[]): GuideTourIntent {
  const p = path.toLowerCase()
  if (p.endsWith(".md") || p.startsWith("docs/")) return "docs"
  if (p.includes(".test.") || p.includes("_test.") || p.includes("spec.") || p.includes("/tests/") || p.includes("/test/") || p.startsWith("tests/")) return "test"
  if (p.endsWith(".json") || p.endsWith(".yml") || p.endsWith(".yaml") || p.endsWith(".toml") || p.endsWith(".xcstrings") || p.endsWith("build.gradle.kts")) return "config"
  if (p.includes("/views/") || p.includes("/screens/") || p.includes("/components/") || p.endsWith(".swiftui") || p.endsWith(".css") || p.endsWith(".html") || p.endsWith(".xml")) return "ui"
  const changed = lines.filter((l) => l.kind !== "ctx").map((l) => l.text).join("\n").toLowerCase()
  if (/\b(if\s*\(!|throw\b|guard\b|require\(|assert|validate|sanitize|startsWith|escapes|reject|forbidden|unsafe|status:\s*303|return\s+40[03])\b/.test(changed)) {
    return "guard"
  }
  if (/\b(route|router|endpoint|fetch\(|rpc|request|response|http|status|api|handler)\b/.test(changed)) return "api"
  if (/\b(state|store|cache|signal|observable|remember|mutex|lock|sqlite|meta)\b/.test(changed)) return "state"
  if (lines.some((l) => l.kind === "del") && lines.some((l) => l.kind === "add")) return "behavior"
  return "refactor"
}

const INTENT_ORDER: Record<GuideTourIntent, number> = {
  guard: 0,
  behavior: 1,
  api: 2,
  state: 3,
  ui: 4,
  refactor: 5,
  config: 6,
  test: 7,
  docs: 8,
  other: 9,
}

function parseUnifiedDiff(path: string, patch: string): ParsedHunk[] {
  const lines = patch.split("\n")
  const hunks: ParsedHunk[] = []
  let current: ParsedHunk | null = null
  let oldLine = 0
  let newLine = 0

  const flush = () => {
    if (!current || current.lines.length === 0) return
    current.intent = classifyIntent(path, current.lines)
    hunks.push(current)
    current = null
  }

  for (const raw of lines) {
    if (raw.startsWith("@@ ")) {
      flush()
      const m = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(raw)
      if (!m) continue
      oldLine = Number(m[1]) || 1
      newLine = Number(m[2]) || 1
      current = {
        path,
        oldStart: oldLine,
        newStart: newLine,
        header: (m[3] ?? "").trim(),
        lines: [],
        added: 0,
        removed: 0,
        intent: "other",
      }
      continue
    }
    if (!current) continue
    if (raw.startsWith("\\")) continue
    if (raw.startsWith("+")) {
      current.lines.push({ kind: "add", newLine: newLine++, text: raw.slice(1) })
      current.added += 1
    } else if (raw.startsWith("-")) {
      current.lines.push({ kind: "del", oldLine: oldLine++, text: raw.slice(1) })
      current.removed += 1
    } else if (raw.startsWith(" ")) {
      current.lines.push({ kind: "ctx", oldLine: oldLine++, newLine: newLine++, text: raw.slice(1) })
    }
  }
  flush()
  return hunks
}

function toolDiffToPatch(diff: ToolDiff): string {
  const oldLines = (diff.oldText ?? "").split("\n")
  const newLines = (diff.newText ?? "").split("\n")
  const body = [
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...(diff.oldText !== undefined && diff.oldText.length > 0 ? oldLines.map((l) => `-${l}`) : []),
    ...(diff.newText !== undefined && diff.newText.length > 0 ? newLines.map((l) => `+${l}`) : []),
  ]
  return body.join("\n")
}

function trimSnippet(hunk: ParsedHunk): GuideTourSnippet {
  let slice = hunk.lines
  if (slice.length > MAX_SNIPPET_LINES) {
    const firstChanged = slice.findIndex((l) => l.kind !== "ctx")
    const start = Math.max(0, firstChanged - 2)
    slice = slice.slice(start, start + MAX_SNIPPET_LINES)
  }
  const lineNums = slice.map((l) => l.newLine ?? l.oldLine).filter((n): n is number => typeof n === "number")
  const startLine = lineNums.length > 0 ? Math.min(...lineNums) : hunk.newStart
  const endLine = lineNums.length > 0 ? Math.max(...lineNums) : startLine
  return {
    path: hunk.path,
    startLine,
    endLine,
    added: slice.filter((l) => l.kind === "add").length,
    removed: slice.filter((l) => l.kind === "del").length,
    lines: slice,
  }
}

function copyForIntent(intent: GuideTourIntent, files: string[], snippet: GuideTourSnippet, locale: AppLocale): { shortTitle: string; title: string; summary: string } {
  const primary = files[0]?.split("/").pop() ?? "file"
  const delta = `+${snippet.added} −${snippet.removed}`
  const extraCount = files.length - 1
  const extraByLocale: Record<AppLocale, string> = {
    "zh-Hans": extraCount > 0 ? ` 等 ${files.length} 个文件` : "",
    "zh-Hant": extraCount > 0 ? ` 等 ${files.length} 個檔案` : "",
    en: extraCount > 0 ? ` (+${extraCount})` : "",
    ja: extraCount > 0 ? ` ほか ${extraCount} 件` : "",
    ko: extraCount > 0 ? ` 외 ${extraCount}개` : "",
    de: extraCount > 0 ? ` (+${extraCount})` : "",
    fr: extraCount > 0 ? ` (+${extraCount})` : "",
    "es-419": extraCount > 0 ? ` (+${extraCount})` : "",
  }
  const extra = extraByLocale[locale]
  const labelsByLocale: Record<AppLocale, Record<GuideTourIntent, [string, string, string]>> = {
    "zh-Hans": {
      guard: ["安全校验与边界", `收紧 ${primary} 的校验逻辑`, `优先确认 ${primary}${extra} 的拦截条件与错误回退，避免异常输入进入主流程。`],
      behavior: ["核心逻辑调整", `调整 ${primary} 的行为`, `直接影响 ${primary}${extra} 的分支结果（${delta}），建议核对边界条件。`],
      api: ["接口与路由变更", `更新 ${primary} 的调用契约`, `核对 ${primary}${extra} 的请求参数、状态码与返回字段是否一致。`],
      state: ["状态与缓存更新", `调整 ${primary} 的状态管理`, `关注 ${primary}${extra} 的状态写入、重置与并发读取，避免脏数据残留。`],
      ui: ["界面与交互更新", `更新 ${primary} 的展示细节`, `检查 ${primary}${extra} 的布局、文案与可点击状态。`],
      refactor: ["结构精简重构", `整理 ${primary} 的实现结构`, `模块整理或增量补充 ${primary}${extra}，确认行为等价。`],
      config: ["配置与文案变更", `更新 ${primary} 的配置项`, `核对 ${primary}${extra} 的键值与默认开关。`],
      test: ["回归测试补齐", `补充 ${primary} 的验证用例`, `查看 ${primary}${extra} 是否覆盖成功路径与异常边界。`],
      docs: ["文档记录更新", `同步 ${primary} 的说明文档`, `确认 ${primary}${extra} 与当前代码行为一致。`],
      other: ["其余文件变动", `检查 ${primary} 的相关修改`, `核对 ${primary}${extra} 的改动（${delta}）是否符合本轮目标。`],
    },
    "zh-Hant": {
      guard: ["安全檢查與邊界", `收緊 ${primary} 的檢查邏輯`, `優先確認 ${primary}${extra} 的攔截條件與錯誤回退，避免異常輸入進入主流程。`],
      behavior: ["核心邏輯調整", `調整 ${primary} 的行為`, `直接影響 ${primary}${extra} 的分支結果（${delta}），建議核對邊界條件。`],
      api: ["介面與路由變更", `更新 ${primary} 的呼叫契約`, `核對 ${primary}${extra} 的請求參數、狀態碼與回傳欄位是否一致。`],
      state: ["狀態與快取更新", `調整 ${primary} 的狀態管理`, `留意 ${primary}${extra} 的狀態寫入、重設與並行讀取，避免殘留舊資料。`],
      ui: ["介面與互動更新", `更新 ${primary} 的顯示細節`, `檢查 ${primary}${extra} 的版面、文案與可點選狀態。`],
      refactor: ["結構精簡重構", `整理 ${primary} 的實作結構`, `模組整理或增量補充 ${primary}${extra}，確認行為等價。`],
      config: ["設定與文案變更", `更新 ${primary} 的設定項目`, `核對 ${primary}${extra} 的鍵值與預設開關。`],
      test: ["回歸測試補齊", `補充 ${primary} 的驗證案例`, `確認 ${primary}${extra} 是否涵蓋成功路徑與異常邊界。`],
      docs: ["文件紀錄更新", `同步 ${primary} 的說明文件`, `確認 ${primary}${extra} 與目前程式碼行為一致。`],
      other: ["其他檔案變動", `檢查 ${primary} 的相關修改`, `核對 ${primary}${extra} 的改動（${delta}）是否符合本次目標。`],
    },
    en: {
      guard: ["Safety guards", `Tighten checks in ${primary}`, `Verify validation and fallback branches in ${primary}${extra} first to block invalid input.`],
      behavior: ["Core behavior", `Update logic in ${primary}`, `Review branch changes in ${primary}${extra} (${delta}) and check edge cases.`],
      api: ["API contract", `Adjust interface in ${primary}`, `Check request fields, status codes, and response shapes in ${primary}${extra}.`],
      state: ["State & cache", `Update state handling in ${primary}`, `Inspect writes, resets, and concurrent reads in ${primary}${extra} for stale state.`],
      ui: ["UI & interaction", `Refine presentation in ${primary}`, `Check layout, copy, and interactive states in ${primary}${extra}.`],
      refactor: ["Code structure", `Clean up ${primary}`, `Confirm structural edits in ${primary}${extra} preserve existing behavior.`],
      config: ["Config & copy", `Update config in ${primary}`, `Verify keys, defaults, and localized text in ${primary}${extra}.`],
      test: ["Test coverage", `Verify tests in ${primary}`, `Confirm ${primary}${extra} covers the main path and failure cases.`],
      docs: ["Documentation", `Sync docs in ${primary}`, `Confirm ${primary}${extra} matches current behavior.`],
      other: ["Other changes", `Inspect edits in ${primary}`, `Review edits in ${primary}${extra} (${delta}) against the goal.`],
    },
    ja: {
      guard: ["安全チェック", `${primary} の検証を強化`, `${primary}${extra} の検証条件とエラー時のフォールバックを先に確認し、不正な入力を防ぎます。`],
      behavior: ["コア動作", `${primary} の処理を更新`, `${primary}${extra} の分岐変更（${delta}）と境界条件を確認してください。`],
      api: ["API 契約", `${primary} のインターフェースを更新`, `${primary}${extra} のリクエスト項目、ステータスコード、レスポンス形式を確認してください。`],
      state: ["状態とキャッシュ", `${primary} の状態管理を更新`, `${primary}${extra} の更新・リセット・並列読み込みで古い状態が残らないか確認してください。`],
      ui: ["UI と操作", `${primary} の表示を調整`, `${primary}${extra} のレイアウト、文言、操作状態を確認してください。`],
      refactor: ["構造整理", `${primary} を整理`, `${primary}${extra} の構造変更で既存動作が変わっていないか確認してください。`],
      config: ["設定と文言", `${primary} の設定を更新`, `${primary}${extra} のキーと既定値を確認してください。`],
      test: ["テスト", `${primary} のテストを確認`, `${primary}${extra} が正常系と異常系を網羅しているか確認してください。`],
      docs: ["ドキュメント", `${primary} の説明を同期`, `${primary}${extra} が現在の動作と一致しているか確認してください。`],
      other: ["その他の変更", `${primary} の変更を確認`, `${primary}${extra} の変更（${delta}）が今回の目的に沿っているか確認してください。`],
    },
    ko: {
      guard: ["안전 검증", `${primary} 검증 강화`, `${primary}${extra}의 검증 조건과 오류 폴백을 먼저 확인하시기 바랍니다.`],
      behavior: ["핵심 동작", `${primary} 로직 수정`, `${primary}${extra}의 분기 변경(${delta})과 경계 조건을 확인하시기 바랍니다.`],
      api: ["API 계약", `${primary} 인터페이스 조정`, `${primary}${extra}의 요청 필드, 상태 코드, 응답 형식을 확인하시기 바랍니다.`],
      state: ["상태 및 캐시", `${primary} 상태 처리 수정`, `${primary}${extra}의 상태 저장, 초기화, 동시 읽기를 점검하시기 바랍니다.`],
      ui: ["UI 및 상호작용", `${primary} 화면 다듬기`, `${primary}${extra}의 레이아웃, 문구, 상호작용 상태를 확인하시기 바랍니다.`],
      refactor: ["구조 정리", `${primary} 정리`, `${primary}${extra}의 구조 변경이 기존 동작을 유지하는지 확인하시기 바랍니다.`],
      config: ["설정 및 문구", `${primary} 설정 수정`, `${primary}${extra}의 키와 기본값을 확인하시기 바랍니다.`],
      test: ["테스트", `${primary} 테스트 확인`, `${primary}${extra}가 정상 경로와 오류 경로를 모두 다루는지 확인하시기 바랍니다.`],
      docs: ["문서", `${primary} 문서 동기화`, `${primary}${extra}가 현재 동작과 일치하는지 확인하시기 바랍니다.`],
      other: ["기타 변경", `${primary} 수정 사항 확인`, `${primary}${extra}의 변경(${delta})이 목표에 맞는지 확인하시기 바랍니다.`],
    },
    de: {
      guard: ["Sicherheitsprüfungen", `Prüfungen in ${primary} verschärfen`, `Validierungs- und Fallback-Zweige in ${primary}${extra} zuerst prüfen, um ungültige Eingaben abzufangen.`],
      behavior: ["Kernverhalten", `Logik in ${primary} aktualisieren`, `Geänderte Verzweigungen in ${primary}${extra} (${delta}) und Randfälle prüfen.`],
      api: ["API-Vertrag", `Schnittstelle in ${primary} anpassen`, `Anfragefelder, Statuscodes und Antwortformate in ${primary}${extra} prüfen.`],
      state: ["Status & Cache", `Statusverwaltung in ${primary} anpassen`, `Schreibvorgänge, Resets und parallele Lesezugriffe in ${primary}${extra} prüfen.`],
      ui: ["UI & Interaktion", `Darstellung in ${primary} verfeinern`, `Layout, Texte und interaktive Zustände in ${primary}${extra} prüfen.`],
      refactor: ["Codestruktur", `${primary} aufräumen`, `Sicherstellen, dass die Strukturänderungen in ${primary}${extra} das Verhalten erhalten.`],
      config: ["Konfiguration & Texte", `Konfiguration in ${primary} aktualisieren`, `Schlüssel und Standardwerte in ${primary}${extra} prüfen.`],
      test: ["Testabdeckung", `Tests in ${primary} prüfen`, `Sicherstellen, dass ${primary}${extra} Erfolgs- und Fehlerpfade abdeckt.`],
      docs: ["Dokumentation", `Doku in ${primary} abgleichen`, `Sicherstellen, dass ${primary}${extra} dem aktuellen Verhalten entspricht.`],
      other: ["Weitere Änderungen", `Änderungen in ${primary} prüfen`, `Änderungen in ${primary}${extra} (${delta}) mit dem Ziel abgleichen.`],
    },
    fr: {
      guard: ["Contrôles", `Renforcer les vérifications dans ${primary}`, `Vérifier d’abord la validation et les replis dans ${primary}${extra} pour bloquer les entrées invalides.`],
      behavior: ["Comportement clé", `Mettre à jour la logique dans ${primary}`, `Examiner les branches modifiées dans ${primary}${extra} (${delta}) et les cas limites.`],
      api: ["Contrat API", `Ajuster l’interface dans ${primary}`, `Vérifier les champs de requête, codes d’état et réponses dans ${primary}${extra}.`],
      state: ["État et cache", `Mettre à jour l’état dans ${primary}`, `Contrôler les écritures, réinitialisations et lectures concurrentes dans ${primary}${extra}.`],
      ui: ["Interface", `Affiner l’affichage dans ${primary}`, `Vérifier la mise en page, les libellés et les états interactifs dans ${primary}${extra}.`],
      refactor: ["Structure", `Réorganiser ${primary}`, `Confirmer que les changements structurels dans ${primary}${extra} conservent le comportement.`],
      config: ["Configuration", `Mettre à jour la configuration dans ${primary}`, `Vérifier les clés et valeurs par défaut dans ${primary}${extra}.`],
      test: ["Tests", `Vérifier les tests dans ${primary}`, `Confirmer que ${primary}${extra} couvre le cas nominal et les erreurs.`],
      docs: ["Documentation", `Synchroniser ${primary}`, `Vérifier que ${primary}${extra} reflète le comportement actuel.`],
      other: ["Autres changements", `Examiner ${primary}`, `Vérifier les modifications dans ${primary}${extra} (${delta}) par rapport à l’objectif.`],
    },
    "es-419": {
      guard: ["Controles", `Reforzar validaciones en ${primary}`, `Revisa primero las validaciones y rutas de respaldo en ${primary}${extra} para bloquear entradas inválidas.`],
      behavior: ["Comportamiento clave", `Actualizar la lógica en ${primary}`, `Revisa los cambios en las ramas de ${primary}${extra} (${delta}) y los casos límite.`],
      api: ["Contrato de API", `Ajustar la interfaz en ${primary}`, `Verifica los campos de solicitud, códigos de estado y respuestas en ${primary}${extra}.`],
      state: ["Estado y caché", `Actualizar el estado en ${primary}`, `Inspecciona escrituras, reinicios y lecturas concurrentes en ${primary}${extra}.`],
      ui: ["Interfaz", `Ajustar la presentación en ${primary}`, `Verifica el diseño, los textos y los estados interactivos en ${primary}${extra}.`],
      refactor: ["Estructura", `Limpiar ${primary}`, `Confirma que los cambios estructurales en ${primary}${extra} mantengan el comportamiento.`],
      config: ["Configuración", `Actualizar la configuración en ${primary}`, `Verifica las claves y los valores predeterminados en ${primary}${extra}.`],
      test: ["Pruebas", `Verificar pruebas en ${primary}`, `Confirma que ${primary}${extra} cubra el flujo principal y los errores.`],
      docs: ["Documentación", `Sincronizar ${primary}`, `Confirma que ${primary}${extra} coincida con el comportamiento actual.`],
      other: ["Otros cambios", `Revisar cambios en ${primary}`, `Revisa los cambios en ${primary}${extra} (${delta}) frente al objetivo.`],
    },
  }
  const [shortTitle, title, summary] = labelsByLocale[locale][intent]
  return { shortTitle, title, summary }
}

function buildStepsFromHunks(hunks: ParsedHunk[], locale: AppLocale): GuideTourStep[] {
  const buckets = new Map<GuideTourIntent, ParsedHunk[]>()
  for (const hunk of hunks) {
    const list = buckets.get(hunk.intent) ?? []
    list.push(hunk)
    buckets.set(hunk.intent, list)
  }
  const sortedBuckets = [...buckets.entries()].sort((a, b) => INTENT_ORDER[a[0]] - INTENT_ORDER[b[0]])
  const groups: Array<{ intent: GuideTourIntent; hunks: ParsedHunk[] }> = []

  // Split large intent buckets across distinct files when we still have step headroom.
  for (const [intent, list] of sortedBuckets) {
    if (sortedBuckets.length <= 2 && list.length > 1 && groups.length + list.length <= PREFERRED_STEPS) {
      for (const hunk of list) groups.push({ intent, hunks: [hunk] })
    } else {
      groups.push({ intent, hunks: list })
    }
  }
  const capped = groups.slice(0, MAX_STEPS)
  const total = capped.length
  return capped.map((group, idx) => {
    const files = [...new Set(group.hunks.map((h) => h.path))]
    const lead = [...group.hunks].sort((a, b) => (b.added + b.removed) - (a.added + a.removed))[0]!
    const snippet = trimSnippet(lead)
    const copy = copyForIntent(group.intent, files, snippet, locale)
    return {
      id: `step-${idx + 1}-${group.intent}`,
      index: idx + 1,
      total,
      intent: group.intent,
      shortTitle: copy.shortTitle,
      title: copy.title,
      summary: copy.summary,
      files,
      snippet,
    }
  })
}

function fingerprintOf(parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)
}

export async function buildTurnGuideTour(
  changes: TurnChanges,
  options: { live?: boolean; locale?: string; workspaceRoot?: string } = {},
): Promise<GuideTour> {
  const locale = normalizeLocale(options.locale)
  const live = options.live === true
  const root = options.workspaceRoot ?? WORKSPACE_ROOT
  const fileSig = changes.files.map((f) => `${f.path}:${f.status}:${f.before ?? ""}:${f.after ?? ""}`).join("|")
  const fp = fingerprintOf([GUIDE_TOUR_SCHEMA_V1, "turn", changes.turnId, changes.base ?? "", changes.head ?? "", live ? "live" : "snap", locale, fileSig])
  if (!live) {
    const hit = cacheGet(fp)
    if (hit) return hit
  }

  const hunks: ParsedHunk[] = []
  let consumedBytes = 0
  for (const file of changes.files.slice(0, 24)) {
    if (file.binary || consumedBytes >= MAX_INPUT_DIFF_BYTES) continue
    if (changes.source === "tools") {
      const diffs = changes.diffs?.[file.path] ?? []
      for (const diff of diffs) {
        const patch = toolDiffToPatch(diff)
        consumedBytes += patch.length
        hunks.push(...parseUnifiedDiff(file.path, patch))
      }
      continue
    }
    const result = await snapshotPatch(changes, file.path, root, live).catch(() => null)
    if (!result || result.binary) continue
    for (const diff of result.diffs) {
      const patch = "patch" in diff && typeof diff.patch === "string"
        ? diff.patch
        : ("oldText" in diff || "newText" in diff ? toolDiffToPatch(diff) : "")
      consumedBytes += patch.length
      if (patch) hunks.push(...parseUnifiedDiff(file.path, patch))
    }
  }

  const steps = buildStepsFromHunks(hunks, locale)
  const tour: GuideTour = { fingerprint: fp, locale, cached: false, steps }
  if (!live && steps.length > 0) cacheSet(fp, tour)
  return tour
}

export async function buildGitGuideTour(
  input: { cwd: string; locale?: string },
  workspaceRoot = WORKSPACE_ROOT,
): Promise<GuideTour> {
  const locale = normalizeLocale(input.locale)
  const status = await gitStatus(input.cwd, workspaceRoot)
  const fileSig = status.files.map((f) => `${f.path}:${f.index}${f.worktree}:${f.added ?? 0}:${f.removed ?? 0}`).join("|")
  const fp = fingerprintOf([GUIDE_TOUR_SCHEMA_V1, "git", status.root, status.oid ?? "", locale, fileSig])
  const hit = cacheGet(fp)
  if (hit) return hit

  const hunks: ParsedHunk[] = []
  let consumedBytes = 0
  for (const file of status.files.slice(0, 24)) {
    if (file.binary || consumedBytes >= MAX_INPUT_DIFF_BYTES) continue
    const diff = await gitDiff(input.cwd, file.path, workspaceRoot).catch(() => null)
    if (!diff || diff.binary || !("patch" in diff) || !diff.patch) continue
    consumedBytes += diff.patch.length
    hunks.push(...parseUnifiedDiff(file.path, diff.patch))
  }

  const steps = buildStepsFromHunks(hunks, locale)
  const tour: GuideTour = { fingerprint: fp, locale, cached: false, steps }
  if (steps.length > 0) cacheSet(fp, tour)
  return tour
}
