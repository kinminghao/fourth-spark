import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  isSensitivePath,
  listRepoFiles,
  readRepoFile,
  resolveSafeRepoPath,
  searchRepoCode,
} from "../../../src/lib/repo-fs"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir })
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir })
  Bun.spawnSync(["git", "config", "user.name", "Test User"], { cwd: dir })
}

function gitCommitAll(dir: string, message: string): void {
  Bun.spawnSync(["git", "add", "."], { cwd: dir })
  Bun.spawnSync(["git", "commit", "-m", message], { cwd: dir })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("isSensitivePath", () => {
  test("blocks secrets, env files, keys, and sensitive directories", () => {
    expect(isSensitivePath(".env")).toBe(true)
    expect(isSensitivePath(".env.local")).toBe(true)
    expect(isSensitivePath("apps/api/.env.production")).toBe(true)
    expect(isSensitivePath(".git/config")).toBe(true)
    expect(isSensitivePath(".ssh/id_ed25519")).toBe(true)
    expect(isSensitivePath("certs/server.pem")).toBe(true)
    expect(isSensitivePath("tls/private.key")).toBe(true)
    expect(isSensitivePath("credentials.json")).toBe(true)
    expect(isSensitivePath("secrets.yaml")).toBe(true)
    expect(isSensitivePath(".npmrc")).toBe(true)
  })

  test("allows templates, examples, and ordinary source files", () => {
    expect(isSensitivePath(".env.example")).toBe(false)
    expect(isSensitivePath(".env.sample")).toBe(false)
    expect(isSensitivePath(".env.template")).toBe(false)
    expect(isSensitivePath("secrets.example.yaml")).toBe(false)
    expect(isSensitivePath("src/credentials-service.ts")).toBe(false)
    expect(isSensitivePath("README.md")).toBe(false)
  })
})

describe("resolveSafeRepoPath", () => {
  test("rejects traversal, absolute paths, sensitive files, and escaping symlinks", () => {
    const repo = makeTempDir("fs-safe-repo-")
    const outside = makeTempDir("fs-safe-outside-")
    writeFileSync(join(outside, "secret.txt"), "outside-secret")
    writeFileSync(join(repo, ".env"), "TOKEN=abc")
    writeFileSync(join(repo, "ok.txt"), "hello")
    symlinkSync(join(outside, "secret.txt"), join(repo, "escape-link.txt"))
    symlinkSync(join(repo, ".env"), join(repo, "env-link.txt"))

    expect(() => resolveSafeRepoPath(repo, "../etc/passwd")).toThrow(/traversal/i)
    expect(() => resolveSafeRepoPath(repo, "/etc/passwd")).toThrow(/relative/i)
    expect(() => resolveSafeRepoPath(repo, ".env")).toThrow(/protected|sensitive/i)
    expect(() => resolveSafeRepoPath(repo, "escape-link.txt")).toThrow(/symlink escapes/i)
    expect(() => resolveSafeRepoPath(repo, "env-link.txt")).toThrow(/protected|sensitive/i)

    const ok = resolveSafeRepoPath(repo, "./ok.txt")
    expect(ok.relPath).toBe("ok.txt")
  })
})

describe("listRepoFiles & readRepoFile", () => {
  test("browses directories, filters tracked files, and paginates file reads", () => {
    const repo = makeTempDir("fs-read-repo-")
    initGitRepo(repo)

    mkdirSync(join(repo, "src", "routes"), { recursive: true })
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true })
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "ignored")
    writeFileSync(join(repo, ".env"), "API_KEY=secret")
    writeFileSync(join(repo, "README.md"), "# Demo\n")
    writeFileSync(
      join(repo, "src", "routes", "users.ts"),
      Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n"),
    )
    writeFileSync(join(repo, "src", "binary.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    gitCommitAll(repo, "init")

    const browse = listRepoFiles(repo, { maxDepth: 2 })
    const paths = browse.entries.map((e) => e.path)
    expect(paths).toContain("src")
    expect(paths).toContain("src/routes")
    expect(paths).toContain("README.md")
    expect(paths).not.toContain(".env")
    expect(paths).not.toContain("node_modules")

    const filtered = listRepoFiles(repo, { query: "users" })
    expect(filtered.entries).toEqual([{ path: "src/routes/users.ts", type: "file" }])

    const page1 = readRepoFile(repo, "src/routes/users.ts", { startLine: 1, maxLines: 5 })
    expect(page1.startLine).toBe(1)
    expect(page1.endLine).toBe(5)
    expect(page1.totalLines).toBe(12)
    expect(page1.truncated).toBe(true)
    expect(page1.nextStartLine).toBe(6)
    expect(page1.content).toBe("line 1\nline 2\nline 3\nline 4\nline 5")

    const page2 = readRepoFile(repo, "src/routes/users.ts", { startLine: 11, maxLines: 5 })
    expect(page2.endLine).toBe(12)
    expect(page2.truncated).toBe(false)
    expect(page2.nextStartLine).toBeNull()
    expect(page2.content).toBe("line 11\nline 12")

    expect(() => readRepoFile(repo, "src/binary.bin")).toThrow(/binary/i)
    expect(() => readRepoFile(repo, "src")).toThrow(/directory/i)
    expect(() => readRepoFile(repo, ".env")).toThrow(/protected|sensitive/i)
  })
})

describe("searchRepoCode", () => {
  test("searches code across multiple git repositories while respecting filters and redacting sensitive files", () => {
    const repoA = makeTempDir("fs-grep-a-")
    const repoB = makeTempDir("fs-grep-b-")
    initGitRepo(repoA)
    initGitRepo(repoB)

    mkdirSync(join(repoA, "src"), { recursive: true })
    writeFileSync(join(repoA, "src", "auth.ts"), "export function verifyJwtToken() {\n  return true\n}\n")
    writeFileSync(join(repoA, ".env"), "verifyJwtToken=secret\n")
    gitCommitAll(repoA, "add auth")

    mkdirSync(join(repoB, "web"), { recursive: true })
    writeFileSync(join(repoB, "web", "client.ts"), "const ok = verifyJwtToken()\n")
    writeFileSync(join(repoB, "web", "notes.md"), "Mentions verifyJwtToken in docs\n")
    gitCommitAll(repoB, "add client")

    const targets = [
      { id: "a", name: "org/api", localPath: repoA },
      { id: "b", name: "org/web", localPath: repoB },
    ]

    const allMatches = searchRepoCode(targets, "verifyJwtToken")
    expect(allMatches.reposSearched).toBe(2)
    expect(allMatches.matches.some((m) => m.repoId === "a" && m.filePath === "src/auth.ts")).toBe(true)
    expect(allMatches.matches.some((m) => m.repoId === "b" && m.filePath === "web/client.ts")).toBe(true)
    // Sensitive file .env must never leak even if tracked in git
    expect(allMatches.matches.some((m) => m.filePath === ".env")).toBe(false)

    const tsOnly = searchRepoCode(targets, "verifyJwtToken", { fileGlob: "*.ts" })
    expect(tsOnly.matches.every((m) => m.filePath.endsWith(".ts"))).toBe(true)
    expect(tsOnly.matches).toHaveLength(2)

    const caseSensitiveMiss = searchRepoCode(targets, "VERIFYJWTTOKEN", { caseSensitive: true })
    expect(caseSensitiveMiss.totalMatches).toBe(0)
  })
})
