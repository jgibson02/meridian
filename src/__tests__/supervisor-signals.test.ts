import { afterEach, describe, expect, it } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const SUPERVISOR = join(import.meta.dir, "../../bin/claude-proxy-supervisor.sh")

// Stands in for dist/cli.js with the same signal contract as bin/cli.ts: the
// first signal drains and exits 0, a second one exits 130 at once.
const FAKE_PROXY = `
const { appendFileSync } = require("node:fs")
const log = (line) => appendFileSync(process.env.FAKE_LOG, line + "\\n")
let stopping = false
const stop = (signal) => {
  log(signal)
  if (stopping) process.exit(130)
  stopping = true
  setTimeout(() => { log("drained"); process.exit(0) }, 500)
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
setInterval(() => {}, 1000)
log("start " + process.pid)
`

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function startSupervisor() {
  const root = mkdtempSync(join(tmpdir(), "meridian-supervisor-"))
  mkdirSync(join(root, "bin"))
  mkdirSync(join(root, "dist"))
  copyFileSync(SUPERVISOR, join(root, "bin/supervisor.sh"))
  writeFileSync(join(root, "dist/cli.js"), FAKE_PROXY)
  const logPath = join(root, "log")
  // Its own process group, so a test can signal the group as a terminal does.
  const child: ChildProcess = spawn("sh", [join(root, "bin/supervisor.sh")], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, FAKE_LOG: logPath },
  })
  const pid = child.pid
  if (pid === undefined) throw new Error("the supervisor did not start")
  let exitCode: number | null | undefined
  child.on("exit", (code) => { exitCode = code })
  cleanups.push(() => {
    try { process.kill(-pid, "SIGKILL") } catch (error) { if (exitCode === undefined) throw error }
    rmSync(root, { recursive: true, force: true })
  })
  const lines = () => existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n") : []
  const starts = () => lines().filter((line) => line.startsWith("start "))
  await until(() => starts().length === 1, "the proxy to start")
  return {
    pid,
    lines,
    starts,
    exited: async () => { await until(() => exitCode !== undefined, "the supervisor to exit"); return exitCode },
  }
}

describe.skipIf(process.platform === "win32")("claude-proxy-supervisor.sh signals", () => {
  it("passes SIGTERM on and waits for the proxy to drain", async () => {
    const supervisor = await startSupervisor()
    process.kill(supervisor.pid, "SIGTERM")
    expect(await supervisor.exited()).toBe(0)
    expect(supervisor.lines().slice(1)).toEqual(["SIGTERM", "drained"])
  }, 20_000)

  it("gives the proxy one signal, not two, on a terminal's Ctrl-C", async () => {
    const supervisor = await startSupervisor()
    process.kill(-supervisor.pid, "SIGINT")
    expect(await supervisor.exited()).toBe(0)
    expect(supervisor.lines().slice(1)).toEqual(["SIGINT", "drained"])
  }, 20_000)

  it("restarts a proxy that crashes, and SIGTERM reaches the new one", async () => {
    const supervisor = await startSupervisor()
    process.kill(Number(supervisor.starts()[0]?.split(" ")[1]), "SIGKILL")
    await until(() => supervisor.starts().length === 2, "the proxy to restart")
    process.kill(supervisor.pid, "SIGTERM")
    expect(await supervisor.exited()).toBe(0)
    expect(supervisor.lines().slice(-2)).toEqual(["SIGTERM", "drained"])
  }, 20_000)
})
