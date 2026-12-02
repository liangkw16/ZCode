import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  hostTarget,
  outputBinaryName,
} from "../apps/zcode-cli/packages/cli/scripts/sea-targets.mjs";
import { resolveDesktopDataDirSegment } from "../packages/desktop/scripts/desktop-product-identity.mjs";
import { runCommand } from "./spawn-command.mjs";

// KCode CLI 命令行档：把 zcode-cli 以 KCode 身份构建为 SEA 单文件可执行（kcode 命令）。
// 为什么需要独立入口：这条构建的身份与后端靠环境变量区分（ZCODE_DATA_DIR_SEGMENT 经
// esbuild define 编译期折叠、ZCODE_ENV 选内置 provider 配置），手工拼 pnpm 命令漏带
// 任何一个，就会产出一份读 ~/.zcode 或连 test 后端的 "kcode"，装上后与桌面端 KCode
// 数据互串，且要到首次使用才暴露。本脚本把两个变量固定死，并在产物上断言折叠常量，
// 让「构建成功」等价于「身份正确」。设计与验收见
// docs/desktop/zcode-preview-packaging.md 追记 2026-12-02（ZKCODE-009）。

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPackageDir = resolve(repoRoot, "apps/zcode-cli/packages/cli");
const kcodeBinaryName = "kcode";

const usage = `Usage:
  node scripts/build-kcode-cli.mjs
  node scripts/build-kcode-cli.mjs --install
  node scripts/build-kcode-cli.mjs --install --force
  node scripts/build-kcode-cli.mjs --install --install-dir <dir>

Options:
  --install             Build, then install the artifact as <install-dir>/kcode
  --force               Allow replacing an existing kcode that differs (old file is backed up)
  --install-dir <dir>   Installation directory (default: ~/.local/bin)
`;

export function resolveKcodeCliBuildEnv(baseEnv = process.env) {
  const env = {
    ...baseEnv,
    // 身份走桌面端同一条事实源：这里强制 kcode flavor，ambient 的 ZCODE_KCODE_IDENTITY=0
    // 或无效拼写都不允许把命令行档打回 .zcode；ZCODE_PREVIEW_IDENTITY 低于 kcode，
    // 同时设置也不影响结果。
    ZCODE_KCODE_IDENTITY: "1",
    // 内置 provider 配置固定 production：与已安装的 KCode 桌面端同一后端。ambient 缺省时
    // resolveBuiltinProviderBuildEnvironment 会回落 test，做出的 CLI 连不上自用后端。
    ZCODE_ENV: "production",
    // apps/zcode-cli 子 workspace 的 pnpm run 前自动 install 解析不了根 workspace 包
    // （原因见 scripts/build-desktop-agent-cli.mjs 同名条目）。
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
  };
  const segment = resolveDesktopDataDirSegment(env);
  if (segment !== ".kcode") {
    throw new Error(`[build-kcode-cli] expected kcode data dir segment ".kcode", got "${segment}"`);
  }
  return { ...env, ZCODE_DATA_DIR_SEGMENT: segment };
}

// dist/zcode.cjs 里 contracts 的全局 segment 声明被 define 折叠成
// `ZCODE_DATA_DIR_SEGMENT = true ? "<segment>" : ".zcode"`（每个声明模块一处，名字可能带
// 数字后缀）。必须用带上下文的模式而不是裸找 ".kcode"：bundle 里既有折叠常量也有
// ".zcode" 字面量（工作区路径、缺省值），裸 grep 分不清身份。
const foldedSegmentPattern = /ZCODE_DATA_DIR_SEGMENT\d* = true \? "(\.[a-z]+)" : "\.zcode"/g;

export function scanFoldedDataDirSegments(source) {
  return [...source.matchAll(foldedSegmentPattern)].map((match) => match[1]);
}

export function assertKcodeSeaIdentity(binaryContents) {
  const segments = scanFoldedDataDirSegments(binaryContents);
  if (segments.length === 0) {
    // 上游重构掉折叠声明时宁可构建失败：扫描点消失后静默通过等于身份断言失效。
    throw new Error(
      "[build-kcode-cli] no folded ZCODE_DATA_DIR_SEGMENT declaration found in the artifact; " +
        "the upstream bundle shape changed and this assertion needs updating",
    );
  }
  const foreignSegments = [...new Set(segments.filter((segment) => segment !== ".kcode"))];
  if (foreignSegments.length > 0) {
    throw new Error(
      `[build-kcode-cli] artifact is not KCode-identity: folded segments ${JSON.stringify(
        foreignSegments,
      )} (want ".kcode"). The bundle was built without the kcode data dir segment.`,
    );
  }
  return segments.length;
}

export function resolveInstallAction({ artifactSha256, force = false, installedSha256 }) {
  if (installedSha256 === undefined) {
    return "install";
  }
  if (installedSha256 === artifactSha256) {
    return "up-to-date";
  }
  return force ? "replace" : "reject";
}

export function parseKcodeCliArgs(argv) {
  const options = {
    force: false,
    install: false,
    installDir: join(homedir(), ".local", "bin"),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    // `pnpm build:kcode-cli -- --install` 会把字面 "--" 也透传进来（pnpm 10 实测），
    // 不跳过它会在第一次真实安装就报 Unknown argument。
    if (arg === "--") {
      continue;
    }
    if (arg === "--install") {
      options.install = true;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--install-dir") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--install-dir requires a directory path");
      }
      options.installDir = value;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}\n\n${usage}`);
    }
  }
  return options;
}

const sha256Of = (buffer) => createHash("sha256").update(buffer).digest("hex");

async function readInstalledSha256(destination) {
  try {
    return sha256Of(await readFile(destination));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function installArtifact({ artifactPath, artifactSha256, force, installDir }) {
  await mkdir(installDir, { recursive: true });
  const destination = join(installDir, kcodeBinaryName);
  const installedSha256 = await readInstalledSha256(destination);
  const action = resolveInstallAction({ artifactSha256, force, installedSha256 });

  if (action === "up-to-date") {
    console.log(
      `[build-kcode-cli] ${destination} is already up to date (${artifactSha256.slice(0, 12)}…)`,
    );
    return destination;
  }
  if (action === "reject") {
    throw new Error(
      `[build-kcode-cli] ${destination} exists with different content (${installedSha256.slice(
        0,
        12,
      )}…); pass --force to replace it (the old file is backed up first)`,
    );
  }
  if (action === "replace") {
    const backup = `${destination}.bak.${new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "")}`;
    await rename(destination, backup);
    console.log(`[build-kcode-cli] backed up previous binary to ${backup}`);
  }

  // 先拷到同目录临时文件再 rename，中断不会在 PATH 里留下半个可执行文件。
  const staging = `${destination}.new-${process.pid}`;
  await copyFile(artifactPath, staging);
  await chmod(staging, 0o755);
  await rename(staging, destination);
  console.log(`[build-kcode-cli] installed ${destination} (${artifactSha256.slice(0, 12)}…)`);
  return destination;
}

export const main = async (argv = process.argv.slice(2)) => {
  const options = parseKcodeCliArgs(argv);
  if (options.help) {
    console.log(usage);
    return;
  }

  const env = resolveKcodeCliBuildEnv();
  const target = hostTarget();

  runCommand("pnpm", ["run", "build:sea:prepare"], { cwd: repoRoot, env });
  // --node-binary 复用当前 Node 做 SEA 宿主，避免为已在本机的目标下载 node release；
  // 宿主目标上 SEA 链自带 --version 冒烟。
  runCommand(
    "pnpm",
    ["--filter", "@zcode/cli", "sea", "--node-binary", `${target}=${process.execPath}`],
    {
      cwd: repoRoot,
      env,
    },
  );

  const artifactPath = resolve(cliPackageDir, "dist", outputBinaryName(target));
  const artifactBuffer = await readFile(artifactPath);
  const foldedCount = assertKcodeSeaIdentity(artifactBuffer.toString("latin1"));
  const artifactSha256 = sha256Of(artifactBuffer);
  console.log(
    `[build-kcode-cli] artifact ${artifactPath} (${artifactBuffer.length} bytes, ` +
      `${foldedCount} folded segment declarations, sha256 ${artifactSha256})`,
  );

  if (options.install) {
    await installArtifact({
      artifactPath,
      artifactSha256,
      force: options.force,
      installDir: options.installDir,
    });
  }
};

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
