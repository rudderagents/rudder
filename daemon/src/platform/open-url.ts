import { windowsPowerShellEnv } from "./run"

type BrowserLaunch = { argv: string[]; environment?: Record<string, string> }

export function validateExternalUrl(url: string): string {
  if (/\p{Cc}/u.test(url)) throw new Error("MCP browser URL contains control characters")
  const parsed = new URL(url)
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("MCP browser URL must use HTTP(S) without embedded credentials")
  }
  return parsed.href
}

export function browserLaunch(url: string, platform: NodeJS.Platform = process.platform): BrowserLaunch {
  const normalized = validateExternalUrl(url)
  if (platform === "darwin") return { argv: ["open", normalized] }
  if (platform === "win32") return {
    argv: ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:RUDDER_OPEN_URL"],
    environment: { RUDDER_OPEN_URL: normalized },
  }
  return { argv: ["xdg-open", normalized] }
}

export async function openExternalUrl(url: string): Promise<void> {
  const launch = browserLaunch(url)
  const baseEnv = launch.argv[0] === "powershell.exe" ? windowsPowerShellEnv(process.env) : process.env
  const child = Bun.spawn(launch.argv, {
    stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true,
    timeout: 15_000, ...(launch.environment ? { env: { ...baseEnv, ...launch.environment } } : launch.argv[0] === "powershell.exe" ? { env: baseEnv } : {}),
  })
  const code = await child.exited
  if (code !== 0) throw new Error(`System browser launcher exited with code ${code}; open the authorization from the computer`)
}
