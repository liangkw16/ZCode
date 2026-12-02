import { expect, test } from "vitest";

import {
  assertKcodeSeaIdentity,
  parseKcodeCliArgs,
  resolveInstallAction,
  resolveKcodeCliBuildEnv,
  scanFoldedDataDirSegments,
} from "../build-kcode-cli.mjs";

// build-kcode-cli 的构建环境与产物身份断言是纯函数，这里锁住三类回归：
// 1. ambient 环境变量不能把命令行档打回 .zcode 或 test 后端（手工拼命令的主要隐患）；
// 2. 折叠常量扫描必须能区分身份，且扫描点消失时断言失败而不是静默通过；
// 3. --install 对内容不同的既有 kcode 默认拒绝覆盖。

const kcodeBundleSnippet = [
  'var ZCODE_DATA_DIR_SEGMENT = true ? ".kcode" : ".zcode";',
  'var ZCODE_DATA_DIR_SEGMENT2 = true ? ".kcode" : ".zcode";',
  'join(workingDirectory, ".zcode", "settings.json");',
].join("\n");

const zcodeBundleSnippet = 'var ZCODE_DATA_DIR_SEGMENT = true ? ".zcode" : ".zcode";';

test("构建环境固定 kcode 身份与 production 后端，ambient 变量不能翻转", () => {
  const env = resolveKcodeCliBuildEnv({
    PATH: "/usr/bin:/bin",
    ZCODE_ENV: "test",
    ZCODE_KCODE_IDENTITY: "0",
    ZCODE_PREVIEW_IDENTITY: "1",
    ZCODE_DATA_DIR_SEGMENT: ".zcode",
  });
  expect(env.ZCODE_KCODE_IDENTITY).toBe("1");
  expect(env.ZCODE_DATA_DIR_SEGMENT).toBe(".kcode");
  expect(env.ZCODE_ENV).toBe("production");
  expect(env.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN).toBe("false");
  // ambient 无关变量原样保留，构建链还能找到 PATH。
  expect(env.PATH).toBe("/usr/bin:/bin");
});

test("ambient 缺省时同样得到 kcode 身份与 production 后端", () => {
  const env = resolveKcodeCliBuildEnv({});
  expect(env.ZCODE_DATA_DIR_SEGMENT).toBe(".kcode");
  expect(env.ZCODE_ENV).toBe("production");
});

test("折叠常量扫描区分身份：裸 .zcode 字面量不算折叠点", () => {
  expect(scanFoldedDataDirSegments(kcodeBundleSnippet)).toEqual([".kcode", ".kcode"]);
  expect(scanFoldedDataDirSegments(zcodeBundleSnippet)).toEqual([".zcode"]);
  // 只有工作区路径或缺省值字面量时扫不到折叠声明，不能误判为已带身份。
  expect(scanFoldedDataDirSegments('join(cwd, ".zcode", "plugins");'.repeat(3))).toEqual([]);
});

test("产物身份断言：全 .kcode 通过并返回扫描点数量", () => {
  expect(assertKcodeSeaIdentity(kcodeBundleSnippet)).toBe(2);
});

test("产物身份断言：出现 .zcode 折叠点即失败并指明原因", () => {
  expect(() => assertKcodeSeaIdentity(`${kcodeBundleSnippet}\n${zcodeBundleSnippet}`)).toThrow(
    /not KCode-identity.*\.zcode/s,
  );
});

test("产物身份断言：扫描点消失（上游改了 bundle 形状）时失败而不是静默通过", () => {
  expect(() => assertKcodeSeaIdentity('join(cwd, ".zcode", "plugins");')).toThrow(
    /no folded ZCODE_DATA_DIR_SEGMENT declaration found/,
  );
});

test("安装决策：缺失即装、一致跳过、不同默认拒绝、--force 才替换", () => {
  expect(resolveInstallAction({ artifactSha256: "aaa" })).toBe("install");
  expect(resolveInstallAction({ artifactSha256: "aaa", installedSha256: "aaa" })).toBe(
    "up-to-date",
  );
  expect(resolveInstallAction({ artifactSha256: "aaa", installedSha256: "bbb" })).toBe("reject");
  expect(resolveInstallAction({ artifactSha256: "aaa", force: true, installedSha256: "bbb" })).toBe(
    "replace",
  );
});

test("参数解析接受 pnpm 透传的字面 --，未知参数报错", () => {
  expect(parseKcodeCliArgs(["--", "--install", "--force"])).toEqual({
    force: true,
    install: true,
    installDir: expect.any(String),
  });
  expect(() => parseKcodeCliArgs(["--wedge"])).toThrow(/Unknown argument/);
});
