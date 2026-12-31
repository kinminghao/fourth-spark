import { describe, expect, test } from "bun:test"
import {
  assertValidWslDistroName,
  buildWslInstallPowerShellArgs,
  buildWslUpgradePowerShellArgs,
  decodeWslOutput,
  detectWslEnvironment,
  type ExecWslFn,
  isSystemWslDistro,
  isValidWslDistroName,
  PS_ELEVATED_INSTALL_SCRIPT,
  PS_ELEVATED_SET_VERSION_SCRIPT,
  parseWslListVerbose,
  selectTargetWslDistro,
} from "../../src/engine/wsl-detector"

function encodeUtf16Le(text: string, withBom = false): Buffer {
  const body = Buffer.from(text, "utf16le")
  return withBom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body
}

function encodeUtf16BeWithBom(text: string): Buffer {
  const body = Buffer.from(text, "utf16le")
  body.swap16()
  return Buffer.concat([Buffer.from([0xfe, 0xff]), body])
}

function makeMockExecWsl(responses: {
  status: { stdout?: Buffer | string; stderr?: Buffer | string; exitCode: number | null; errorCode?: string }
  list?: { stdout?: Buffer | string; stderr?: Buffer | string; exitCode: number | null; errorCode?: string }
}): ExecWslFn {
  return async (args) => {
    const key = args[0] === "--status" ? responses.status : (responses.list ?? { exitCode: 0, stdout: "" })
    return {
      stdout: key.stdout ?? "",
      stderr: key.stderr ?? "",
      exitCode: key.exitCode,
      errorCode: key.errorCode,
    }
  }
}

describe("decodeWslOutput", () => {
  test("decodes UTF-16LE with BOM and normalizes CRLF", () => {
    const raw = encodeUtf16Le("  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n", true)
    expect(decodeWslOutput(raw)).toBe("  NAME      STATE           VERSION\n* Ubuntu    Running         2\n")
  })

  test("decodes BOM-less UTF-16LE (English and mixed CJK localized Windows)", () => {
    const en = encodeUtf16Le("  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n", false)
    expect(decodeWslOutput(en)).toBe("  NAME      STATE           VERSION\n* Ubuntu    Running         2\n")

    const zh = encodeUtf16Le("  名称            状态           版本\r\n* Ubuntu-24.04    正在运行       2\r\n", false)
    expect(decodeWslOutput(zh)).toBe("  名称            状态           版本\n* Ubuntu-24.04    正在运行       2\n")
  })

  test("decodes UTF-16BE with BOM and UTF-8 with BOM", () => {
    const be = encodeUtf16BeWithBom("Default Version: 2\r\n")
    expect(decodeWslOutput(be)).toBe("Default Version: 2\n")

    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("默认版本: 2\r\n", "utf-8")])
    expect(decodeWslOutput(utf8Bom)).toBe("默认版本: 2\n")
  })

  test("strips NUL bytes and handles empty buffer", () => {
    expect(decodeWslOutput(Buffer.alloc(0))).toBe("")
    expect(decodeWslOutput(Buffer.from("Ubuntu\u0000\r\n", "utf-8"))).toBe("Ubuntu\n")
  })
})

describe("parseWslListVerbose & isSystemWslDistro", () => {
  test("filters infrastructure distros case-insensitively and preserves user distros", () => {
    expect(isSystemWslDistro("docker-desktop")).toBe(true)
    expect(isSystemWslDistro("docker-desktop-data")).toBe(true)
    expect(isSystemWslDistro("DOCKER-DESKTOP")).toBe(true)
    expect(isSystemWslDistro("rancher-desktop")).toBe(true)
    expect(isSystemWslDistro("rancher-desktop-data")).toBe(true)
    expect(isSystemWslDistro("podman-machine-default")).toBe(true)
    expect(isSystemWslDistro("podman-machine-custom")).toBe(true)
    expect(isSystemWslDistro("orbstack")).toBe(true)
    expect(isSystemWslDistro("colima")).toBe(true)
    expect(isSystemWslDistro("colima-default")).toBe(true)
    expect(isSystemWslDistro("lima-k8s")).toBe(true)

    expect(isSystemWslDistro("Ubuntu")).toBe(false)
    expect(isSystemWslDistro("Ubuntu-24.04")).toBe(false)
    expect(isSystemWslDistro("Debian")).toBe(false)
  })

  test("parses English and Chinese wsl -l -v tables and skips headers/notices", () => {
    const zhOutput = [
      "  名称                   状态           版本",
      "* Ubuntu-24.04           正在运行       2",
      "  Debian                 已停止         1",
      "  docker-desktop         正在运行       2",
      "  docker-desktop-data    已停止         2",
      "  VeryLongCustomDistroNameWithoutExtraSpaces Stopped 2",
      "  --exec                 Running        2",
      "  -u                     Stopped        2",
      "Windows Subsystem for Linux has no installed distributions.",
      "Please upgrade to WSL 2",
    ].join("\n")

    const distros = parseWslListVerbose(zhOutput)
    expect(distros).toEqual([
      { name: "Ubuntu-24.04", state: "正在运行", version: 2, isDefault: true, isSystem: false },
      { name: "Debian", state: "已停止", version: 1, isDefault: false, isSystem: false },
      { name: "docker-desktop", state: "正在运行", version: 2, isDefault: false, isSystem: true },
      { name: "docker-desktop-data", state: "已停止", version: 2, isDefault: false, isSystem: true },
      {
        name: "VeryLongCustomDistroNameWithoutExtraSpaces",
        state: "Stopped",
        version: 2,
        isDefault: false,
        isSystem: false,
      },
    ])
  })
})

describe("detectWslEnvironment & selectTargetWslDistro", () => {
  test("classifies WSL_NOT_INSTALLED variants (ENOENT, virtualization, kernel, stub)", async () => {
    const missing = await detectWslEnvironment({
      execWslFn: makeMockExecWsl({ status: { exitCode: null, errorCode: "ENOENT" } }),
    })
    expect(missing.code).toBe("WSL_NOT_INSTALLED")
    expect(missing.reason).toBe("missing_binary")

    const virt = await detectWslEnvironment({
      execWslFn: makeMockExecWsl({
        status: {
          exitCode: 1,
          stdout: encodeUtf16Le("Error: 0x80370102 Virtual Machine Platform is not enabled in BIOS\r\n", true),
        },
      }),
    })
    expect(virt.code).toBe("WSL_NOT_INSTALLED")
    expect(virt.reason).toBe("virtualization_disabled")

    const kernel = await detectWslEnvironment({
      execWslFn: makeMockExecWsl({
        status: {
          exitCode: 1,
          stdout: "WSL 2 requires an update to its kernel component (0x800701bc).",
        },
      }),
    })
    expect(kernel.code).toBe("WSL_NOT_INSTALLED")
    expect(kernel.reason).toBe("kernel_update_required")
    expect(kernel.recommendedCommand).toBe("wsl --update")

    const stub = await detectWslEnvironment({
      execWslFn: makeMockExecWsl({
        status: { exitCode: 1, stdout: "Windows Subsystem for Linux is not installed." },
        list: { exitCode: 1, stdout: "Windows Subsystem for Linux is not installed." },
      }),
    })
    expect(stub.code).toBe("WSL_NOT_INSTALLED")
    expect(stub.reason).toBe("feature_disabled")
  })

  test("classifies WSL_NO_DISTRO when zero distros or only docker-desktop exist", async () => {
    const empty = await detectWslEnvironment({
      execWslFn: makeMockExecWsl({
        status: { exitCode: 0, stdout: "Default Version: 2\n" },
        list: { exitCode: 0, stdout: "Windows Subsystem for Linux has no installed distributions.\n" },
      }),
    })
    expect(empty.code).toBe("WSL_NO_DISTRO")
    expect(empty.recommendedCommand).toBe("wsl --install -d Ubuntu-24.04")

    const dockerOnly = await detectWslEnvironment({
      execWslFn: makeMockExecWsl({
        status: { exitCode: 0, stdout: "Default Version: 2\n" },
        list: {
          exitCode: 0,
          stdout: encodeUtf16Le(
            "  NAME                   STATE           VERSION\r\n" +
              "* docker-desktop         Running         2\r\n" +
              "  docker-desktop-data    Stopped         2\r\n",
            false,
          ),
        },
      }),
    })
    expect(dockerOnly.code).toBe("WSL_NO_DISTRO")
    expect(dockerOnly.allDistros).toHaveLength(2)
    expect(dockerOnly.userDistros).toHaveLength(0)
  })

  test("classifies WSL_VERSION_1_ONLY and generates recommended upgrade command", async () => {
    const res = await detectWslEnvironment({
      execWslFn: makeMockExecWsl({
        status: { exitCode: 0, stdout: "Default Version: 2\n" },
        list: {
          exitCode: 0,
          stdout: ["  NAME       STATE      VERSION", "  Debian     Stopped    1", "* Ubuntu     Running    1"].join(
            "\n",
          ),
        },
      }),
    })
    expect(res.code).toBe("WSL_VERSION_1_ONLY")
    expect(res.wsl1Distros.map((d) => d.name)).toEqual(["Debian", "Ubuntu"])
    expect(res.recommendedCommand).toBe("wsl --set-version Ubuntu 2")
  })

  test("selects target distro by priority: configured > default > running > first, with missing fallback", async () => {
    const listText = [
      "  NAME           STATE      VERSION",
      "  Alpine         Stopped    2",
      "  Debian         Running    2",
      "* Ubuntu-24.04   Stopped    2",
      "  docker-desktop Running    2",
    ].join("\n")

    const byConfigured = await detectWslEnvironment({
      configuredDistro: "Debian",
      execWslFn: makeMockExecWsl({
        status: { exitCode: 0, stdout: "Default Version: 2\n" },
        list: { exitCode: 0, stdout: listText },
      }),
    })
    expect(byConfigured.code).toBe("WSL_READY")
    expect(byConfigured.selectedDistro).toBe("Debian")
    expect(byConfigured.fallbackFromMissingDistro).toBeUndefined()

    const byDefaultFallback = await detectWslEnvironment({
      configuredDistro: "UninstalledDistro",
      execWslFn: makeMockExecWsl({
        status: { exitCode: 0, stdout: "Default Version: 2\n" },
        list: { exitCode: 0, stdout: listText },
      }),
    })
    expect(byDefaultFallback.code).toBe("WSL_READY")
    expect(byDefaultFallback.selectedDistro).toBe("Ubuntu-24.04")
    expect(byDefaultFallback.fallbackFromMissingDistro).toBe("UninstalledDistro")

    // When none is default, prefer Running over Stopped
    const noDefault = selectTargetWslDistro([
      { name: "Alpine", state: "Stopped", version: 2, isDefault: false, isSystem: false },
      { name: "Debian", state: "Running", version: 2, isDefault: false, isSystem: false },
    ])
    expect(noDefault.selectedDistro).toBe("Debian")

    // When none is default or running, pick first
    const allStopped = selectTargetWslDistro([
      { name: "Alpine", state: "Stopped", version: 2, isDefault: false, isSystem: false },
      { name: "Debian", state: "Stopped", version: 2, isDefault: false, isSystem: false },
    ])
    expect(allStopped.selectedDistro).toBe("Alpine")
  })
})

describe("PowerShell zero-injection elevation builders", () => {
  test("passes distro exclusively via envOverrides with static constant script", () => {
    const install = buildWslInstallPowerShellArgs("Ubuntu-24.04", { platform: "linux" })
    expect(install.args).toEqual(["-NoProfile", "-NonInteractive", "-Command", PS_ELEVATED_INSTALL_SCRIPT])
    expect(install.args.join(" ")).not.toContain("Ubuntu-24.04")
    expect(install.envOverrides).toEqual({ FOURTH_SPARK_WSL_DISTRO: "Ubuntu-24.04" })
    expect(install.displayCommand).toBe("wsl --install -d Ubuntu-24.04")

    const upgrade = buildWslUpgradePowerShellArgs("Ubuntu-22.04", {
      allowedWsl1Distros: ["Ubuntu-22.04"],
      platform: "linux",
    })
    expect(upgrade.args).toEqual(["-NoProfile", "-NonInteractive", "-Command", PS_ELEVATED_SET_VERSION_SCRIPT])
    expect(upgrade.args.join(" ")).not.toContain("Ubuntu-22.04")
    expect(upgrade.envOverrides).toEqual({ FOURTH_SPARK_WSL_DISTRO: "Ubuntu-22.04" })
    expect(upgrade.displayCommand).toBe("wsl --set-version Ubuntu-22.04 2")
  })

  test("rejects command injection, option injection, path traversal, and non-whitelisted distros", () => {
    const malicious = [
      "Ubuntu; calc.exe",
      "$(whoami)",
      'Ubuntu" -ArgumentList @("/c","calc")',
      "../foo",
      "-evil",
      "",
      "Ubuntu\nwhoami",
    ]
    for (const bad of malicious) {
      expect(() => buildWslInstallPowerShellArgs(bad)).toThrow()
      expect(() => buildWslUpgradePowerShellArgs(bad)).toThrow()
    }

    // Non-whitelisted distro rejected for install
    expect(() => buildWslInstallPowerShellArgs("kali-linux")).toThrow()
    // Distro not in detected WSL1 list rejected for upgrade
    expect(() => buildWslUpgradePowerShellArgs("Debian", { allowedWsl1Distros: ["Ubuntu"] })).toThrow()
  })

  test("P1-1: assertValidWslDistroName rejects option injection, control chars, and empty strings", () => {
    for (const valid of ["Ubuntu", "Ubuntu-24.04", "Debian_12", "Alpine3.20"]) {
      expect(isValidWslDistroName(valid)).toBe(true)
      expect(assertValidWslDistroName(valid)).toBe(valid)
    }

    for (const invalid of [
      "",
      "--exec",
      "-u",
      "-evil",
      "Ubuntu\n",
      "Ubuntu\r",
      "Ubuntu\x00",
      "Ubuntu\x1f",
      "Ubuntu\x7f",
      "Ubuntu; id",
      "../foo",
    ]) {
      expect(isValidWslDistroName(invalid)).toBe(false)
      expect(() => assertValidWslDistroName(invalid)).toThrow()
    }
  })
})
