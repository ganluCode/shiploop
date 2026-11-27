/**
 * F-001 文档核验：`docs/phases/p02/p02-1-host-lifecycle-contract.md` 记录的 P01 放行基线与
 * P02-1 生命周期协议必须与仓库事实一致，避免「文档另立一套」与后续 F-002 ~ F-014
 * 各自发明协议。
 *
 * 定位：F-001 只交付基线核对与契约文档（+ 本守护）；Host/CLI 的真实实现由后续任务
 * 增量完成。本套件不新增业务实现，不扩大 P02-1 交付范围。后续任务改变 §1.5 记录的
 * 基线事实时（例如 F-006 把 Host 骨架换成真实入口），必须同步更新本守护与契约文档。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { currentHostDependencies, piSdkRuntimeFiles } from '../../helpers/current-host-contract.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CONTRACT_DOC_PATH = 'docs/phases/p02/p02-1-host-lifecycle-contract.md';
const contractDoc = readFileSync(resolve(REPO_ROOT, CONTRACT_DOC_PATH), 'utf-8');

function readJson(relativePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, relativePath), 'utf-8'));
}

function readText(relativePath: string): string {
  return readFileSync(resolve(REPO_ROOT, relativePath), 'utf-8');
}

/** 文档必须逐字记录的冻结事实（值变更必须走契约修订，不能静默漂移）。 */
const FROZEN_BASELINE_FACTS = [
  // 开工 HEAD、负责人放行基线、P01 受测产品 commit（完整 hash）。
  '24dcb7da41f2cb080c6b01c94a4cb24bddb8e4d3',
  '5a43a042b98bf2317db7501547def93a4f08f2fa',
  '0e96535cb2384f0b53911a154aedf477a04b52b7',
  // 工具版本。
  '22.19.0',
  '10.9.3',
  // 数据根身份算法。
  'dataRootIdentity = lower_hex(sha256(utf8Bytes(canonicalRoot)))',
  // 受保护文件布局。
  'host/discovery.json',
  'host/auth.token',
  'host/writer.lock',
  // 固定回环与体积预算。
  '127.0.0.1',
  '16 384',
] as const;

/** 生命周期协议三路由（方法 + 路径必须同时出现）。 */
const FROZEN_ROUTES = [
  'POST /v1/host/handshake',
  'GET /v1/host/status',
  'POST /v1/host/stop',
] as const;

/** 后续任务共用的关键契约概念，缺失即表示协议未被完整记录。 */
const FROZEN_CONCEPT_TERMS = [
  'schemaVersion',
  'protocolVersion',
  'hostInstanceId',
  'dataRootIdentity',
  'requestDigest',
  'commandId',
  'timingSafeEqual',
  'owner_active',
  'owner_unknown',
  'idle-only',
  'unsupported_platform',
  'bind_address_override_rejected',
  'stop_not_confirmed',
  'quiesce_not_confirmed',
  // CLI 四档退出码语义。
  '退出码',
  // 幂等矩阵关键分支。
  '同 commandId 不同摘要',
] as const;

/** 非目标必须显式写出，防止后续任务用占位冒充能力。 */
const NON_GOAL_TERMS = [
  '项目注册 / 配置 / 基线',
  'SSE',
  'Scheduler',
  'Runner',
  'Pi SDK',
  'command_receipts',
  '跨平台',
] as const;

describe('F-001 P02-1 Host 生命周期契约文档', () => {
  it('存在且为非空 Markdown', () => {
    expect(contractDoc.startsWith('# P02-1')).toBe(true);
    expect(contractDoc).toContain('F-001');
  });

  it.each(FROZEN_BASELINE_FACTS)('记录冻结基线事实：%s', (fact) => {
    expect(contractDoc).toContain(fact);
  });

  it.each(FROZEN_ROUTES)('冻结生命周期路由：%s', (route) => {
    expect(contractDoc).toContain(route);
  });

  it.each(FROZEN_CONCEPT_TERMS)('记录协议关键概念：%s', (term) => {
    expect(contractDoc).toContain(term);
  });

  it.each(NON_GOAL_TERMS)('明确写出非目标：%s', (term) => {
    expect(contractDoc).toContain(term);
  });

  it('记录 P01 负责人阶段放行依据（不代签、不自动合并）', () => {
    for (const fact of ['负责人阶段放行', 'ganlu', 'p01帮我修改一下，放行', '2026-10-05']) {
      expect(contractDoc).toContain(fact);
    }
    // 诚实记录：逐项清单空白仍为模板，阶段放行不冒充逐项验收。
    expect(contractDoc).toContain('原始审阅模板空白');
  });

  it('记录 T26 编号不一致并按行为给出映射与核对请求', () => {
    expect(contractDoc).toContain('T26命令幂等');
    expect(contractDoc).toContain('当前配置 CAS 冲突');
    expect(contractDoc).toContain('请求核对');
    // 只认领 stop 幂等子集，不扩建项目命令回执体系。
    expect(contractDoc).toContain('同一实例 stop 的进程内版本化');
  });

  it('不把开发机绝对路径或 Bearer 凭据样例写进运行文档', () => {
    expect(contractDoc).not.toMatch(/\/Users\//);
    // 允许 64 位全零占位身份（§5.1 示例），但不允许 Bearer 后携带任何疑似 token。
    expect(contractDoc).not.toMatch(/Bearer\s+[0-9a-fA-F]{16,}/);
  });
});

describe('F-001 契约文档与仓库基线一致', () => {
  it('根清单脚本与版本与文档记录一致（accept:p02 自 P02-4/F-011 起正式交付，指向本地控制器）', () => {
    const root = readJson('package.json');
    expect(root.engines).toEqual({ node: '^22.19.0 || ^24.14.1 || ^26.7.0', npm: '>=10.9.3 <12' });
    expect(root.packageManager).toBe('npm@10.9.3');
    // P05～P07 阶段入口、P08-1 pack:local/verify:artifacts/verify:ci-config 依次加入；清单与根 package.json 保持同步。
    expect(Object.keys(root.scripts as Record<string, string>).sort()).toEqual(
      ["accept:p01","accept:p02","accept:p03","accept:p03:clean-replay","accept:p04","accept:p04:live","accept:p05","accept:p06","accept:p07","accept:p08","accept:p08:live","build","check:boundaries","pack:local","test","typecheck","verify","verify:artifacts","verify:ci-config"].sort(),
    );
    // P02-4/F-011 起正式交付：必须是本地控制器脚本，不得经由 npx/全局工具。
    expect(root.scripts).toHaveProperty('accept:p02', 'node scripts/acceptance/p02-accept.ts');
  });

  it('F-011 增量：CLI 公共入口导出纯解析/帮助/输出面层，加载仍无副作用（文档 §1.5 事实）', () => {
    const source = readText('packages/cli/src/index.ts');
    // F-011 起 CLI 入口不再是 export {} 骨架，但仍只是纯面层的 re-export。
    expect(source).not.toContain('export {}');
    expect(source).toContain("from './host/index.js'");
    // 公共入口自身不直接引用 shiploop-host（经 src/host 面层）、不引用任何 node 内置模块。
    expect(source).not.toMatch(/from\s+['"]shiploop-host['"]/);
    expect(source).not.toMatch(/node:/);
    // 面层源码经包公共面复用 Host 契约（isUuidV4/错误码表/env 覆盖键表/启动预算）。
    const argsSource = readText('packages/cli/src/host/args.ts');
    expect(argsSource).toMatch(/from\s+['"]shiploop-host['"]/);
    expect(argsSource).toContain('isUuidV4');
    expect(argsSource).toContain('BIND_OVERRIDE_ENV_KEYS');
    expect(argsSource).toContain('DEFAULT_START_BUDGET_MS');
    // F-012：显式执行入口 bin.ts（shebang）与 package.json bin 字段已接线，
    // 公共入口仍只是纯面层 re-export（不 re-export execute/bin）。
    const binSource = resolve(REPO_ROOT, 'packages/cli/src/bin.ts');
    expect(existsSync(binSource)).toBe(true);
    expect(readText('packages/cli/src/bin.ts').startsWith('#!/usr/bin/env node')).toBe(true);
    // 公共 barrel 不得导入/重导出执行层（注释可以说明 F-012 边界）。
    expect(readText('packages/cli/src/index.ts')).not.toMatch(
      /(?:from|import)\s+['"][^'"]*(?:execute|bin)\.js['"]/,
    );
    const cliPkg = readJson('packages/cli/package.json');
    expect(cliPkg.bin).toEqual({ shiploop: './dist/bin.js' });
    expect(cliPkg.dependencies).toEqual({ 'shiploop-host': '0.0.0', yaml: '2.9.0' });
    // F-012 增量事实必须与契约 §1.5 同步。
    expect(contractDoc).toContain('F-012 增量');
    expect(contractDoc).toContain('runHostCli');
  });

  it('F-002~F-010 增量事实：Host 导出契约/存储/锁/启动装配/认证传输面/停止控制器/HostClient/启动器', () => {
    // F-002 把 host 入口从 `export {}` 骨架换成契约公共面；F-003 追加存储面；
    // F-004 追加直接 fd 锁；F-006 追加 runtime 启动装配与显式入口 start.ts
    // （docs §1.5 各增量记录）。F-007 以真实生命周期传输面替换 F-006 的 404
    // 占位监听器（握手/status 认证路由生效）；F-008 以停止控制器接线 stop
    // （§10.4 幂等矩阵、§10.5 收尾、§10.7 信号收尾）；F-009 追加 client/ 面
    // （connectToHost/probeDiscoveredHost，契约 §12）；F-010 追加 launcher/ 面
    // （ensureHostRunning，契约 §12.4 连接或启动编排与独立后台启动器）；
    // 公共入口加载仍不得有副作用。
    const hostIndex = readText('packages/host/src/index.ts');
    expect(hostIndex).toContain("from './contract/index.js'");
    expect(hostIndex).toContain("from './storage/index.js'");
    expect(hostIndex).toContain("from './locking/index.js'");
    expect(hostIndex).toContain("from './runtime/index.js'");
    expect(hostIndex).toContain("from './client/index.js'");
    expect(hostIndex).toContain("from './launcher/index.js'");
    expect(contractDoc).toContain('F-004 增量');
    expect(contractDoc).toContain('F-006 增量');
    expect(contractDoc).toContain('F-007 增量');
    expect(contractDoc).toContain('F-008 增量');
    expect(contractDoc).toContain('F-009 增量');
    expect(contractDoc).toContain('F-010 增量');
    expect(contractDoc).toContain('F-011 增量');
    // F-013 多进程集成回归与脱敏证据文档入档（文档 §1.5 事实）。
    expect(contractDoc).toContain('F-013 增量');
    expect(contractDoc).toContain('多进程集成回归');
    const evidencePath = 'docs/acceptance/evidence-p02-1/f013-regression-evidence.md';
    expect(existsSync(resolve(REPO_ROOT, evidencePath))).toBe(true);
    const evidenceDoc = readText(evidencePath);
    for (const term of ['FR-1', 'FR-2', 'T10', 'T15', 'T17', 'T23', 'T26', 'not_run']) {
      expect(evidenceDoc).toContain(term);
    }
    // 证据文档不得含开发机绝对路径或疑似凭据样例。
    expect(evidenceDoc).not.toMatch(/\/Users\//);
    expect(evidenceDoc).not.toMatch(/Bearer\s+[0-9a-fA-F]{16,}/);
    expect(existsSync(resolve(REPO_ROOT, 'test/modules/host/p02-1-integration-regression.test.ts'))).toBe(true);
    expect(contractDoc).toContain('createHostStopController');
    expect(contractDoc).toContain('wireHostSignalShutdown');
    expect(contractDoc).toContain('connectToHost');
    expect(contractDoc).toContain('ensureHostRunning');
    expect(contractDoc).toContain('probeDiscoveredHost');
    expect(contractDoc).toContain('flock(LOCK_EX | LOCK_NB)');
    expect(readText('docs/phases/p02/p02-1-writer-lock.md')).toContain('实际写入进程直接持 fd');
    expect((readJson('package.json').scripts as Record<string, string>).build).toContain('build-host-lock.ts');
    expect(hostIndex).not.toContain('export {}');

    // F-006 显式启动入口存在（契约 §13.1），且只经 runtime 公共面启动。
    const startEntry = readText('packages/host/src/start.ts');
    expect(startEntry).toContain('runHostStartEntry');

    // P04 adds pinned SDK packages at the Host adapter boundary; storage remains independent.
    const hostPkg = readJson('packages/host/package.json');
    expect(hostPkg.dependencies).toEqual(currentHostDependencies);

    // 契约面源码只允许相对导入与 node:crypto（确定性哈希），不允许网络/文件/进程/ORM/SDK。
    const contractDir = resolve(REPO_ROOT, 'packages/host/src/contract');
    const listTs = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const child = join(dir, entry.name);
        if (entry.isDirectory()) {
          return listTs(child);
        }
        return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [child] : [];
      });
    expect(statSync(contractDir).isDirectory()).toBe(true);
    expect(listTs(contractDir).length).toBeGreaterThanOrEqual(8);
    for (const file of listTs(contractDir)) {
      const source2 = readText(file);
      // 只匹配真实 import 语句，注释中描述「不导入 node:http」不误伤。
      expect(source2, file).not.toMatch(
        /\b(?:import|export)[^;]*?\bfrom\s+['"]node:(?:fs|os|net|http|https|dgram|child_process|cluster|worker_threads)['"]|\bimport\s+['"]node:(?:fs|os|net|http|https|dgram|child_process|cluster|worker_threads)['"]/,
      );
      expect(source2, file).not.toMatch(
        /from\s+['"](?:better-sqlite3|drizzle-orm|@earendil-works\/pi-coding-agent|electron|express|fastify|koa|hono)['"]/,
      );
    }

    // F-003 存储面允许 node:fs/crypto/path，但仍禁止网络/进程/ORM/SDK，
    // 也不得依赖 shiploop-core（默认根由调用方预推导，见 §13.4）。
    const storageDir = resolve(REPO_ROOT, 'packages/host/src/storage');
    expect(statSync(storageDir).isDirectory()).toBe(true);
    expect(listTs(storageDir).length).toBeGreaterThanOrEqual(3);
    for (const file of listTs(storageDir)) {
      const source2 = readText(file);
      expect(source2, file).not.toMatch(
        /\b(?:import|export)[^;]*?\bfrom\s+['"]node:(?:net|http|https|dgram|child_process|cluster|worker_threads)['"]|\bimport\s+['"]node:(?:net|http|https|dgram|child_process|cluster|worker_threads)['"]/,
      );
      expect(source2, file).not.toMatch(
        /from\s+['"](?:shiploop-core|better-sqlite3|drizzle-orm|@earendil-works\/pi-coding-agent|electron|express|fastify|koa|hono)['"]/,
      );
    }

    // F-006 runtime 面允许 node:http 与 shiploop-core 公共入口（含 ./assembly），
    // 但禁止其他网络/进程/线程内置模块与 ORM；SDK 仅允许显式 Pi 适配边界。
    const runtimeDir = resolve(REPO_ROOT, 'packages/host/src/runtime');
    expect(statSync(runtimeDir).isDirectory()).toBe(true);
    expect(listTs(runtimeDir).length).toBeGreaterThanOrEqual(3);
    for (const file of listTs(runtimeDir)) {
      const source2 = readText(file);
      const boundedSource = ['mcp-stdio.ts', 'production-command-tools.ts', 'production-project-documents.ts'].includes(basename(file))
        ? source2.replace(/from ['"]node:child_process['"]/g, "from 'managed-mcp-process'") : source2;
      expect(boundedSource, file).not.toMatch(
        /\b(?:import|export)[^;]*?\bfrom\s+['"]node:(?:net|https|dgram|tls|child_process|cluster|worker_threads)['"]|\bimport\s+['"]node:(?:net|https|dgram|tls|child_process|cluster|worker_threads)['"]/,
      );
      expect(source2, file).not.toMatch(
        /from\s+['"](?:better-sqlite3|drizzle-orm|electron|express|fastify|koa|hono)['"]/,
      );
      if (/(?:from\s*|import\s*\(\s*)['"]@earendil-works\//.test(source2)) {
        expect(piSdkRuntimeFiles.has(basename(file)), `${file}: SDK boundary`).toBe(true);
      }
      // argv 只属于显式入口 start.ts；剔除注释后 runtime 模块不得直接读 process.argv。
      const codeOnly = source2
        .replaceAll(/\/\*[\s\S]*?\*\//g, '')
        .replaceAll(/^\s*\/\/.*$/gm, '');
      if (basename(file) !== 'production-pi-runner.ts') expect(codeOnly, file).not.toContain('process.argv');
      else expect(codeOnly).toContain('fileURLToPath(import.meta.url)');
    }

    // F-009 client 面允许 node:http（仅回环）与 node:crypto，但禁止文件系统
    // （发现/凭据读取一律经 storage/）、其他网络、进程/线程内置模块、argv/env
    // 与 ORM/厂商 SDK/shiploop-core 直接绑定。
    const clientDir = resolve(REPO_ROOT, 'packages/host/src/client');
    expect(statSync(clientDir).isDirectory()).toBe(true);
    expect(listTs(clientDir).length).toBeGreaterThanOrEqual(3);
    for (const file of listTs(clientDir)) {
      const source2 = readText(file);
      expect(source2, file).not.toMatch(
        /\b(?:import|export)[^;]*?\bfrom\s+['"]node:(?:fs|os|net|https|dgram|tls|child_process|cluster|worker_threads|readline|path)['"]|\bimport\s+['"]node:(?:fs|os|net|https|dgram|tls|child_process|cluster|worker_threads|readline|path)['"]/,
      );
      expect(source2.replace(/^\s*import\s+type\b[^;]*;/gm, ''), file).not.toMatch(
        /from\s+['"](?:shiploop-core|better-sqlite3|drizzle-orm|@earendil-works\/pi-coding-agent|electron|express|fastify|koa|hono)['"]/,
      );
      const codeOnly = source2
        .replaceAll(/\/\*[\s\S]*?\*\//g, '')
        .replaceAll(/^\s*\/\/.*$/gm, '');
      expect(codeOnly, file).not.toContain('process.argv');
      expect(codeOnly, file).not.toContain('process.env');
    }

    // F-010 launcher 面承担 §12.4 连接或启动编排：唯一允许 spawn 的面
    // （node:child_process，detached 独立 argv）；允许 node:os（默认根推导缺省）、
    // node:url（默认入口路径）、node:path（形态校验）、node:timers/promises
    // （有界轮询）与 shiploop-core 纯契约入口（deriveDefaultDataRoot）；禁止
    // 文件系统（发现/凭据经 storage/）、网络直连（连接经 client/）、argv 与
    // Core 装配子路径（不打开 SQLite）。
    const launcherDir = resolve(REPO_ROOT, 'packages/host/src/launcher');
    expect(statSync(launcherDir).isDirectory()).toBe(true);
    expect(listTs(launcherDir).length).toBeGreaterThanOrEqual(2);
    for (const file of listTs(launcherDir)) {
      const source2 = readText(file);
      expect(source2, file).not.toMatch(
        /\b(?:import|export)[^;]*?\bfrom\s+['"]node:(?:fs|fs\/promises|net|http|https|dgram|tls|cluster|worker_threads|readline|crypto|perf_hooks)['"]|\bimport\s+['"]node:/,
      );
      expect(source2, file).not.toMatch(
        /from\s+['"](?:better-sqlite3|drizzle-orm|@earendil-works\/pi-coding-agent|electron|express|fastify|koa|hono)['"]/,
      );
      expect(source2, file).not.toContain('shiploop-core/assembly');
      const codeOnly = source2
        .replaceAll(/\/\*[\s\S]*?\*\//g, '')
        .replaceAll(/^\s*\/\/.*$/gm, '');
      expect(codeOnly, file).not.toContain('process.argv');
    }
  });

  it('shiploop-core 的两个公共入口与文档记录一致', () => {
    const corePkg = readJson('packages/core/package.json');
    const exportsMap = corePkg.exports as Record<string, { default: string }>;
    expect(exportsMap['.'].default).toBe('./dist/index.js');
    expect(exportsMap['./assembly'].default).toBe('./dist/adapters/composition.js');
    expect(readText('packages/core/src/adapters/composition.ts')).toContain(
      'export async function openCoreApplication',
    );
  });

  it('P01 放行记录文档实际存在且含负责人放线段落', () => {
    const results = readText('docs/acceptance/p01-review-results.md');
    const checklist = readText('docs/acceptance/p01-review-checklist.md');
    expect(results).toContain('人工放行记录（2026-10-05）');
    expect(results).toContain('5a43a04');
    expect(checklist).toContain('负责人阶段放行（2026-10-05）');
  });
});
