// `rudder attach <short id> [--now]`: asks the running daemon, over its own socket, to hand a
// session to this terminal, runs the agent's own CLI there with the terminal's TTY, and gives the session back to
// the phone when it exits. Copy is zh / en by LANG.
import { homedir } from "node:os"
import type { LocalAnswer } from "../local"
import { supportsServiceCommands, type TerminalLocale } from "../qr"

export type AttachDeps = {
  request: (method: "GET" | "POST", route: string, body?: unknown) => Promise<LocalAnswer | null>
  /** Runs argv in cwd with this terminal's stdio; resolves to its exit code. */
  run: (argv: string[], cwd: string) => Promise<number>
  /** null when `command` is not on PATH. */
  which: (command: string) => string | null
  out: (line: string) => void
  err: (line: string) => void
  locale: TerminalLocale
  platform?: NodeJS.Platform
  tty: boolean
  pid: number
  sleep: (ms: number) => Promise<void>
  /** Called once Ctrl-C while waiting should cancel; returns a function that stops listening. */
  onInterrupt: (handler: () => void) => () => void
  claude: string
}

type Session = { id: string; title: string; agent: string; cwd: string }
type Ready = { state: "ready"; session: Session; argv: string[]; cwd: string; leaseId?: string }
type Waiting = { state: "waiting"; session: Session }

const COPY = {
  zh: {
    title: (title: string) => `「${title}」`,
    waiting: "手机上的当前轮次正在运行，等待完成…（按 Ctrl-C 取消，不影响手机端）",
    handed: "已交接至终端，手机上此会话将变为只读。",
    agent: "（Claude）",
    back: (count: number) => `已交还手机，并同步终端新增的 ${count} 条消息。`,
    notFound: (id: string) => `未找到会话 ${id}。请在手机上打开会话 → … → 回电脑继续，查看短号。`,
    notRunning: "Rudder 未运行。请先运行 rudder，或使用 rudder install 后台运行。",
    noClaude: "此电脑未找到 claude 命令。请安装 Claude Code 后重试。",
    ambiguous: (id: string) => `短号 ${id} 匹配多个会话，请多输入几位字符后重试。`,
    held: "此会话已在另一个终端中打开。",
    unsupported: "此会话的 Agent 暂不支持在终端继续，目前仅支持 Claude Code。",
    cancelled: "已取消，手机上的会话不受影响。",
  },
  "zh-Hant": {
    title: (title: string) => `「${title}」`,
    waiting: "手機上的目前輪次正在執行，等待完成…（按 Ctrl-C 取消，手機上的對話不受影響）",
    handed: "已交接至終端機，手機上這個對話變為唯讀。",
    agent: "（Claude）",
    back: (count: number) => `已交回手機，並同步終端機新增的 ${count} 則訊息。`,
    notFound: (id: string) => `找不到對話 ${id}。請在手機上開啟對話 → … → 回電腦繼續，查看短號。`,
    notRunning: "Rudder 尚未執行。請先執行 rudder，或用 rudder install 在背景執行。",
    noClaude: "這部電腦找不到 claude 指令。請安裝 Claude Code 後重試。",
    ambiguous: (id: string) => `短號 ${id} 對應多個對話，請多輸入幾個字元後重試。`,
    held: "這個對話已在另一個終端機中開啟。",
    unsupported: "此對話的 Agent 暫不支援在終端機繼續，目前僅支援 Claude Code。",
    cancelled: "已取消，手機上的對話不受影響。",
  },
  en: {
    title: (title: string) => `“${title}”`,
    waiting: "A turn is still running on the phone. Waiting for it… (Ctrl-C cancels; the phone is unaffected)",
    handed: "Handed to the terminal. This session is view only on the phone.",
    agent: "(Claude)",
    back: (count: number) => `Back on the phone: ${count === 1 ? "1 new message from the terminal is synced." : `${count} new messages from the terminal are synced.`}`,
    notFound: (id: string) => `Session ${id} not found. On your phone, open the session → … → Continue on computer to view its short ID.`,
    notRunning: "Rudder isn't running. Run rudder first, or rudder install to keep it running.",
    noClaude: "Can't find the claude command on this computer. Install Claude Code and try again.",
    ambiguous: (id: string) => `${id} matches more than one session. Type a few more characters.`,
    held: "This session is already open in another terminal.",
    unsupported: "Terminal handoff currently supports Claude Code only.",
    cancelled: "Cancelled. The session on the phone is unaffected.",
  },
}

const tilde = (path: string) => {
  const home = homedir()
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/** The argv as the design prints it: the native id cut after its second group (`7c1e9b2a-41d0-…`). */
export function shownCommand(argv: string[]): string {
  return argv
    .map((part, index) => (index > 0 && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(part) && part.length > 15 ? `${part.slice(0, 14)}…` : part))
    .map((part, index) => (index === 0 ? part.split("/").at(-1)! : part))
    .join(" ")
}

export async function attach(deps: AttachDeps, target: string, now: boolean): Promise<number> {
  const copy = COPY[deps.locale]
  const notRunning = supportsServiceCommands(deps.platform ?? process.platform)
    ? copy.notRunning
    : {
        en: "Rudder isn't running. Run rudder first.",
        zh: "Rudder 未运行。请先执行 rudder。",
        "zh-Hant": "Rudder 尚未執行。請先執行 rudder。",
      }[deps.locale]
  const dim = (text: string) => (deps.tty ? `\u001b[2m${text}\u001b[0m` : text)
  const fail = (line: string) => {
    deps.err(`✗ ${line}`)
    return 1
  }
  if (!deps.which(deps.claude)) return fail(copy.noClaude)
  let answer = await deps.request("POST", "/local/attach", { target, now, pid: deps.pid })
  if (answer === null) return fail(notRunning)
  let printedHeader = false
  const header = (session: Session) => {
    if (printedHeader) return
    printedHeader = true
    deps.out(`⎈ Rudder · ${copy.title(session.title)} · ${session.agent} · ${tilde(session.cwd)}`)
  }
  let interrupted = false
  const stop = deps.onInterrupt(() => {
    interrupted = true
  })
  try {
    let waited = false
    while (true) {
      if (answer === null) return fail(notRunning)
      const body = (answer.body ?? {}) as Partial<Ready | Waiting> & { code?: string; error?: string }
      if (answer.status !== 200) {
        if (body.code === "not_found") return fail(copy.notFound(target))
        if (body.code === "ambiguous") return fail(copy.ambiguous(target))
        if (body.code === "held_elsewhere") return fail(copy.held)
        if (body.code === "unsupported") return fail(copy.unsupported)
        const fallback =
          deps.locale === "zh-Hant"
            ? `Rudder 服務回傳錯誤（HTTP ${answer.status}）`
            : deps.locale === "zh"
              ? `Rudder 服务返回错误（HTTP ${answer.status}）`
              : `Rudder service returned HTTP ${answer.status}.`
        return fail(body.error ?? fallback)
      }
      if (body.session) header(body.session)
      if (body.state === "ready") break
      if (!waited) {
        deps.out(`  ${copy.waiting}`)
        waited = true
      }
      await deps.sleep(1000)
      if (interrupted) {
        deps.out(`  ${copy.cancelled}`)
        return 130
      }
      answer = await deps.request("POST", "/local/attach", { target, now: false, pid: deps.pid })
    }
  } finally {
    stop()
  }
  const ready = answer.body as Ready
  deps.out(`  ${copy.handed}`)
  deps.out(dim(`  → ${shownCommand(ready.argv)}`))
  const binary = deps.which(ready.argv[0]!)
  let code: number
  try {
    if (!binary) throw new Error("missing")
    code = await deps.run([binary, ...ready.argv.slice(1)], ready.cwd || process.cwd())
  } catch {
    await deps.request("POST", "/local/attach/done", { sessionId: ready.session.id, leaseId: ready.leaseId })
    return fail(copy.noClaude)
  }
  const done = await deps.request("POST", "/local/attach/done", { sessionId: ready.session.id, leaseId: ready.leaseId })
  const added = Number((done?.body as { added?: unknown } | undefined)?.added ?? 0)
  deps.out(`⎈ ${copy.back(Number.isFinite(added) ? added : 0)}`)
  return code
}

/** The real terminal: stdio inherited; Ctrl-C reaches Claude through the terminal's process group, not this one. */
export function terminalRun(argv: string[], cwd: string): Promise<number> {
  const ignore = () => {}
  process.on("SIGINT", ignore)
  const child = Bun.spawn(argv, { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" })
  return child.exited.finally(() => {
    process.off("SIGINT", ignore)
  })
}
