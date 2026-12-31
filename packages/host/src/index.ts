/**
 * ShipLoop Host 公共入口（构建产物）。
 *
 * 阶段边界：
 * - P01-1：本文件为无副作用骨架；
 * - F-002（P02-1）：导出 Host 生命周期契约公共面（`./contract`）：发现/握手/
 *   status/stop 的类型、冻结常量、身份与摘要纯函数、运行时校验和结构化错误。
 *   契约模块只使用 node:crypto 的确定性哈希，不导入 node:http/net/fs/
 *   child_process，也不依赖 ORM/Pi SDK；
 * - F-003（P02-1）：导出受保护文件存储（`./storage`）：规范数据根解析、
 *   host/ 0700 目录与 0600 发现/凭据文件、原子发现发布、按实例清理。存储
 *   模块允许使用 node:fs/node:crypto/node:path，但不导入 node:http/net/
 *   child_process，不监听端口、不启动进程；
 * - F-004（P02-1）：导出 locking/，实际写入进程直接持 macOS flock fd；
 *   显式调用才加载原生适配器与获锁，关闭写入与清理失败保锁；无辅助进程。
 * - F-006（P02-1）：导出 runtime/ 启动装配（startHost）与受控 argv 入口逻辑
 *   （runHostStartEntry/parseHostStartArgv）：获锁 → 打开 Core（Schema 检查）→
 *   127.0.0.1:0 监听 → 新实例/凭据 → 原子发现发布；监听覆盖（选项/env/argv）
 *   零容忍。runtime 面允许 node:http 与 shiploop-core 公共入口（含
 *   ./assembly），但 import 本模块仍不监听端口、不读用户目录、不启动进程、
 *   不写文件；显式执行入口为 dist/start.js（见 src/start.ts）。
 *   HTTP 生命周期路由（handshake/status/stop）留给 F-007/F-008。
 * - F-007（P02-1）：runtime 面追加 http-transport.ts（createHostLifecycleServer）
 *   真实生命周期传输面，替换 F-006 的 404 占位监听器：握手与 status 认证路由按
 *   契约 §7.2/§8/§9 生效（Bearer timingSafeEqual、Host/Origin 校验、16 KiB 上限、
 *   有界 headers/request 超时、connection: close、无 CORS、结构化脱敏错误）；
 *   stop 路由在 F-008 接线前经完整传输与认证校验后返回 501 unsupported。
 * - F-009（P02-1）：导出 client/ 面（connectToHost / probeDiscoveredHost）：
 *   CLI 可复用的 HostClient——读取受保护发现/凭据 → 认证握手双向核验
 *   （协议/实例/数据根）后才允许 status/stop；不跟随重定向、错误按 §14
 *   精确分类、close() 只释放本地观察资源；允许 node:http（仅回环）与
 *   node:crypto，不读 argv/环境变量、不启动进程、不打开 SQLite。
 * - F-010（P02-1）：导出 launcher/ 面（ensureHostRunning）：契约 §12.4 的
 *   连接或启动编排——先发现→握手，有效实例直接返回同一 hostInstanceId；
 *   无实例/失效发现时才以独立 argv（无 shell）spawn detached 正式 Host
 *   入口候选，预算内轮询重新发现胜者；落选/失败候选由启动器有界回收核验，
 *   锁被占且无法核验时返回 owner_unknown，绝不绕过锁或按 PID 杀进程。
 *   launcher 面允许 node:child_process/os/url/path/timers；不读文件系统、
 *   不直连网络（经 client/）、不读 argv、不打开 SQLite。
 * - F-011（P02-2）：线消息 schemaVersion 升 2（§3.1），握手 capabilities 为
 *   §11.3 结构化视图；runtime/ 新增 app-transport.ts（§3.2 应用命令/回执/
 *   查询/快照路由）与 http-primitives.ts（传输面共享原语），startHost 装配
 *   固定 local-owner 主体的应用上下文；/v1/events 待 F-012。
 * - F-012（P02-2）：runtime/ 新增 sse-transport.ts（§9.4 /v1/events SSE 订阅
 *   Hub）：持久 state_events 为唯一事件来源（恢复解析/补读经 Core
 *   QueryService，每批重新核验授权），Last-Event-ID/?cursor 恢复、
 *   snapshot_required 下界拒绝、stream_overflow 有界背压与心跳；握手
 *   capabilities.events 升为结构化 SSE 视图；startHost 装配 Hub 并把
 *   closeAll 接入 §10.5 收尾；未装配 Hub 的传输面对该路由保持 501。
 * - 三个面加载本模块仍不监听端口、不读用户目录、不启动进程、不写文件；
 */
export * from './contract/index.js';
export {validateBatchRepairAuthorizationPayload,validateBatchRepairAuthorizationResult} from 'shiploop-core/protocol';
export type {BatchRepairAuthorizationPayload,BatchRepairAuthorizationResult} from 'shiploop-core/protocol';
export * from './storage/index.js';
export * from './locking/index.js';
export * from './runtime/index.js';
export * from './client/index.js';
export * from './launcher/index.js';
export async function runDataMigration(input: import('./runtime/data-migration.js').MigrationInput) {
  return (await import('./runtime/data-migration.js')).dataMigration(input);
}
export { DEFAULT_LOCALE, SUPPORTED_LOCALES, resolveWorkflowLocale, DEFAULT_TASK_MAX_CODE_ATTEMPTS } from 'shiploop-core';
export type { WorkflowLocale } from 'shiploop-core';
export { loginProductionProvider, logoutProductionProvider, providerAuthStatus, productionProviderModels } from './runtime/production-pi-auth.js';
export type { FeishuBotList, FeishuBotStatus, SetFeishuBotInput, RemoveFeishuBotInput } from './contract/feishu-bots.js';
export type { ProviderAuthStatus } from './runtime/production-pi-auth.js';
export type { AuthInteraction, AuthPrompt, AuthEvent } from '@earendil-works/pi-ai';
