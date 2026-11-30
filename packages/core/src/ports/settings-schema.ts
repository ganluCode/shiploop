/**
 * F-002 / F-008 当前配置（global_settings / project_settings）Payload 的限定 Schema。
 *
 * 设计依据：core-design/06 §3（RuntimeStrategy / ProjectStrategies）与
 * core-design/11 §3.1（payload 必须通过有 schemaVersion 的结构校验；
 * 凭据只保存引用，不存明文；配置含 defaultStrategy/purposeStrategies/modelMap
 * 与 verification/executionLimits/securityPolicy 等政策段）。
 *
 * F-008 显式升级：schemaVersion 1 → 2（docs/phases/p01/p01-3-application-contract.md §5.1/§9-2）。
 * v2 在 v1 的 strategies 结构之上新增**本阶段确认的政策子集** `policies`；
 * v1 payload 一律拒绝（读取持久数据时为 corrupt），旧版本不被静默误读。
 *
 * 范围边界（本阶段明确不做）：
 * - 顶层仅允许 schemaVersion/strategies/policies/projectResources，未知键一律拒绝，
 *   任意 JSON 不能冒充可执行配置；
 * - 完整策略条目（RuntimeStrategy）必须同时具备 runtime/provider/model，
 *   缺字段即报错，不从其他条目补全（设计 06 §3）；
 * - 政策子集含 executionLimits/verification/securityPolicy/deliveryPolicy
 *   （P03-8 / F-001 起定义交付政策段）；memoryPolicy/Agent 职责模式等未定义段
 *   一律拒绝，不静默忽略；
 * - credentialRef/endpointRef 只按**引用字符串**校验（拒绝带凭据 URL、
 *   空白/控制字符与超长引用），不解析内容、不读环境/Keychain；
 * - 本模块只做结构与政策校验；runtime/provider 兼容性检查见
 *   ports/runtime-capabilities.ts（可信装配注入的窄能力描述，应用层组合）。
 */
import { StorageError } from './errors.js';
import { resolveWorkflowLocale, type WorkflowLocale } from './locale.js';
import { validatePiAgentPolicy, validatePiExecutionPolicy, validateFeishuNotificationPolicy } from './pi-production-policy.js';
import { validateProjectResourceSettings, type ProjectResourceSettings } from './project-resource-store.js';
import {
  TASK_MAX_CODE_ATTEMPTS_MAX,
  TASK_MAX_CODE_ATTEMPTS_MIN,
} from './execution-budget.js';
import {
  rejectUnknownKeys,
  requireNonEmptyString,
  requirePlainObject,
  requireSafeRecordKey,
  validateStableId,
  validationError,
} from './validation.js';
import type { ValidationContext } from './validation.js';
import {
  validateConfirmedTaskVerificationPolicy,
} from './task-verification-policy.js';
import {
  validateDeliveryPolicySection,
} from './delivery-policy.js';
import type {
  ConfirmedGitIdentity,
  DeliveryActionKind,
} from './delivery-policy.js';
import type {
  CheckDefinition,
  VerificationFullFallback,
  VerificationModuleDefinition,
} from './task-verification-policy.js';

/** 本版本 Core 唯一支持的配置 payload 结构版本（F-008 由 1 显式升级为 2）。 */
export const SETTINGS_SCHEMA_VERSION = 2;

/** 线上脱敏导出格式版本；业务服务与客户端共享。 */
export const SETTINGS_EXPORT_FORMAT_VERSION = 2;

/** 完整运行时策略条目：三个必备字段齐全才构成可执行策略。 */
export interface RuntimeStrategyV1 {
  readonly runtime: string;
  readonly provider: string;
  readonly model: string;
  /** 凭据引用（非明文秘密）；运行时由 CredentialProvider 临近执行解析。 */
  readonly credentialRef?: string;
  /** 端点引用（非带凭据 URL）；运行时由装配侧解析。 */
  readonly endpointRef?: string;
}

export type ModelComplexity = 'low' | 'medium' | 'high';
export type StrategyPurpose = 'planner' | 'judge' | 'review';

export interface ConfiguredRuntimeStrategy extends RuntimeStrategyV1 {
  readonly fallbacks?: readonly RuntimeStrategyV1[];
  readonly fallbackPolicy?: {
    readonly onQuotaBlocked?: 'switch' | 'stop';
    readonly onTransientConnection?: 'switch' | 'stop';
    readonly onTransientServer?: 'switch' | 'stop';
    readonly onAuthentication?: 'switch' | 'stop';
  };
}

export interface ProjectStrategiesV1 {
  readonly defaultStrategy?: ConfiguredRuntimeStrategy;
  readonly modelMap?: Partial<Record<ModelComplexity, ConfiguredRuntimeStrategy>>;
  readonly purposeStrategies?: Partial<Record<StrategyPurpose, ConfiguredRuntimeStrategy>>;
  readonly agentOverrides?: Record<string, ConfiguredRuntimeStrategy>;
}

/** P09-11 Harness 配置的规范化运行时策略扩展。运行时能力由可信注册目录核验。 */
export interface HarnessRetryPolicyV1 {
  readonly attempts: number;
  readonly backoffMs: number;
}
export interface HarnessFallbackPolicyV1 {
  readonly strategies: readonly RuntimeStrategyV1[];
  readonly policy?: 'on_transient' | 'on_quota' | 'on_authentication' | 'always';
}
export interface HarnessConfigurationV1 {
  /** 用户输入标识；pi_agent 与历史注册标识 pi 的解析由 RuntimeRegistry 完成。 */
  readonly runtime: string;
  readonly provider?: string;
  readonly model?: string;
  readonly credentialRef?: string;
  readonly sandbox?: string;
  readonly allowedCommands?: readonly string[];
  /** 规范化后的工作/工具超时（毫秒）；输入 timeout 的唯一规范化结果。 */
  readonly timeoutMs?: number;
  readonly retry?: HarnessRetryPolicyV1;
  readonly fallback?: HarnessFallbackPolicyV1;
  readonly codemode?: boolean;
  readonly locale?: WorkflowLocale;
}

/* ------------------------------------------------------------------ *
 * F-008 政策子集（非敏感政策；数值均为有界整数，越界/非法一律拒绝）。
 * 数值上限是 P01-3 实施契约值（设计未给定），见契约文档 §9-2 请求核对。
 * ------------------------------------------------------------------ */

/** maxConcurrentWorks 取值范围（P01 运行时为全局单并发，配置是上限政策）。 */
export const MAX_CONCURRENT_WORKS_MIN = 1;
export const MAX_CONCURRENT_WORKS_MAX = 16;
/** workTimeoutMs（Session/单次 Work 总时长上限）取值范围：1 秒 .. 24 小时。 */
export const WORK_TIMEOUT_MS_MIN = 1_000;
export const WORK_TIMEOUT_MS_MAX = 86_400_000;
/** toolTimeoutMs（单工具调用上限）取值范围：1 秒 .. 1 小时（与受控工具上限一致）。 */
export const TOOL_TIMEOUT_MS_MIN = 1_000;
export const TOOL_TIMEOUT_MS_MAX = 3_600_000;
/** maxAttemptsPerTask 取值范围。 */
export const MAX_ATTEMPTS_PER_TASK_MIN = 1;
export const MAX_ATTEMPTS_PER_TASK_MAX = 100;
/** envAllowlist 去重后数量上限。 */
export const ENV_ALLOWLIST_MAX_COUNT = 64;
/** credentialRef/endpointRef 引用字符串长度上限（Unicode 码点）。 */
export const SECRET_REFERENCE_MAX_LENGTH = 256;

/** 首版唯一支持的隔离模式：用户明确授权的可信项目模式（不等于强 OS 沙箱）。 */
export const TRUSTED_PROJECT_ISOLATION = 'trusted_project';

export interface ExecutionLimitsPolicyV2 {
  /** 并发 Work 上限政策（有界整数）。 */
  readonly maxConcurrentWorks?: number;
  /**
   * Session/单次 Work 总时长上限（毫秒，有界整数；旧字段语义保持不变）。
   * 该值是授权上限：实际 Session 仍会被 Run/Batch 持久截止时间收窄。
   */
  readonly workTimeoutMs?: number;
  /**
   * 单工具调用上限（毫秒，有界整数）。缺省时由装配使用有限缺省值；
   * 实际值不得超过所属 Session 的剩余额度，否则在启动前拒绝。
   */
  readonly toolTimeoutMs?: number;
  /** 每 Task 最大 Attempt 数（有界整数）。 */
  readonly maxAttemptsPerTask?: number;
  /**
   * 每 Task 代码尝试上限（含首次；P03-3 / F-001 新增，有界整数）。
   *
   * 语义与兼容（core-design/04 §6）：maxCodeAttempts 是「首次代码执行 + 最多
   * 两次代码修复」的新策略定义，缺省含首次共三次；现有 maxAttemptsPerTask
   * 保持**总 Attempt 上限**语义不变，两者同时生效按 min 解析（见
   * ports/execution-budget.ts resolveTaskAttemptCaps），旧配置不被重解释。
   *
   * 版本决策：schemaVersion 维持 2——本字段为 executionLimits 内可选新增键，
   * 旧 v2 payload（无该键）继续有效且语义不变；新 payload 含该键时旧版本
   * Core 因未知键 fail-closed 拒绝（不静默丢弃）。未知/未来版本仍一律拒绝
   * （validateSettingsPayload 的 schemaVersion 门槛不变）。
   */
  readonly maxCodeAttempts?: number;
  /**
   * 允许透传给执行环境的**非敏感环境变量名**允许列表（只含变量名，绝不含值；
   * 设计 06 §3「环境变量按允许列表，不继承整个 Host 环境」）。秘密形态名称
   * （SECRET/TOKEN/PASSWORD/CREDENTIAL/KEY/PRIVATE/AUTH 等分段）一律拒绝。
   */
  readonly envAllowlist?: readonly string[];
}

export interface VerificationPolicyV2 {
  readonly taskChecksByFeature?: import('./task-verification-policy.js').ConfirmedTaskVerificationPolicy['taskChecksByFeature'];
  /** External files which must exist before the selected Task starts a Runtime. */
  readonly inputPrerequisitesByTask?: Readonly<Record<string, readonly string[]>>;
  readonly phaseChecksByPhase?: Readonly<Record<string, readonly string[]>>;
  readonly featureChecks?: readonly string[];
  readonly featureChecksByFeature?: Readonly<Record<string, readonly string[]>>;
  /** 完成前是否必须通过检查（布尔；不含执行编排语义）。 */
  readonly requireChecksBeforeDone?: boolean;
  /** F-001 用户确认的项目内检查定义。 */
  readonly checkDefinitions?: readonly CheckDefinition[];
  /** F-001 用户确认的显式模块边界。 */
  readonly modules?: readonly VerificationModuleDefinition[];
  /** F-001 安全全量回退所引用的定义。 */
  readonly fullFallback?: VerificationFullFallback;
}

export interface SecurityPolicyV2 {
  /**
   * 隔离模式：首版仅支持 trusted_project。要求强隔离（strong_sandbox 等）
   * 一律明确拒绝，不静默降级为可信项目执行。
   */
  readonly isolation?: typeof TRUSTED_PROJECT_ISOLATION;
}

/**
 * P03-8 / F-001 交付政策段（获准的 Feature 最终提交政策与用户 Git 身份）。
 *
 * 语义与兼容：字段全部可选——空段 `{}` 与其他政策段一样表示不覆盖/继承全局；
 * 存在的字段全部经 ports/delivery-policy fail-closed 校验（唯一支持
 * commitMode=feature_final_only；姓名/邮箱必须用户明确配置并确认；push/PR/
 * 自动合并请求结构化拒绝）。段不完整时使用边界（提交意图固定）fail-closed
 * 拒绝，不存在默认提交政策。schemaVersion 维持 2：可选新增段，旧 v2 payload
 * （无该段）语义不变；未知/未来版本仍一律拒绝。
 */
export interface DeliveryPolicyV2 {
  readonly auto_push?: boolean;
  readonly push_remote?: string;
  /** 新策略 task_and_feature；历史名称不豁免逐 Task 本地提交。 */
  readonly commitMode?: 'feature_final_only' | 'task_and_feature';
  /** 用户明确配置并确认的提交身份（不回落到开发机全局身份或官方邮箱）。 */
  readonly gitIdentity?: ConfirmedGitIdentity;
  /** 显式声明的交付动作；首版仅支持 commit。 */
  readonly deliveryActions?: readonly DeliveryActionKind[];
}

/* ------------------------------------------------------------------ *
 * P07-3 / F-012 保留政策段（证据保留、备份上限与受控数据根磁盘阈值）。
 *
 * 语义与兼容（core-design/03 §6「会话保留、磁盘阈值和备份上限在发布前
 * 确认，当前不编造默认容量」；PRD p07-data-lifecycle §3.1 第 3 项）：
 * - 全部字段可选且必须由用户显式配置——未配置即未配置，不注入默认保留
 *   天数、默认磁盘容量或默认备份上限；配置本身不启动破坏性自动清理；
 * - 单位显式固定：天数按 86_400_000 毫秒滚动窗口计算到期；磁盘阈值为受控
 *   数据根的最低可用空间，字节或百分比可同时配置（任一触发即评估触发）；
 *   maxBackupCount 以完整备份包份数计（含最新一包）；
 * - 作用域与冲突值：diskMinFreeBytes/diskMinFreePercent 观测的是共享受控
 *   数据根，只允许出现在 global scope 配置中；project scope payload 携带
 *   即带字段定位拒绝（reason='global_only_field'），项目规则不能借磁盘
 *   阈值扩大跨项目治理权。保留/备份字段按既有政策段级整体覆盖继承（见
 *   effective-settings）；
 * - 阈值与上限只授权「评估与候选生成」，绝不授权删除被引用证据或清除
 *   唯一经验证可恢复的备份（maxBackupCount 下界 1；清理执行的引用保护与
 *   执行前复核见 F-013）；
 * - schemaVersion 维持 2：可选新增段，旧 v2 payload（无该段）语义不变；
 *   未知键与非法数值一律拒绝（有界整数，越界/小数/字符串不静默取整）。
 * ------------------------------------------------------------------ */

/** 保留期限（天）取值范围：1 天 .. 36_500 天（100 年）。 */
export const RETENTION_DAYS_MIN = 1;
export const RETENTION_DAYS_MAX = 36_500;
/** 备份份数上限取值范围：至少保留 1 包（0 不能授权清空全部备份）。 */
export const MAX_BACKUP_COUNT_MIN = 1;
export const MAX_BACKUP_COUNT_MAX = 1_000;
/** 受控数据根最低可用空间（字节）取值范围：1 MiB .. 1 TiB（实施契约值）。 */
export const DISK_MIN_FREE_BYTES_MIN = 1_048_576;
export const DISK_MIN_FREE_BYTES_MAX = 1_099_511_627_776;
/** 受控数据根最低可用百分比取值范围：(0,100) 开区间整数。 */
export const DISK_MIN_FREE_PERCENT_MIN = 1;
export const DISK_MIN_FREE_PERCENT_MAX = 99;

/** P07-3 / F-012 保留政策段（可选新增；详见上方段注释）。 */
export interface RetentionPolicyV2 {
  /** 受管证据保留期限（天；到期只是可清理候选，引用保护在清理执行时复核）。 */
  readonly evidenceRetentionDays?: number;
  readonly progressLogRetentionDays?: number;
  readonly progressLogCompressionDays?: number;
  readonly orphanArtifactRetentionDays?: number;
  /** 备份保留期限（天；到期备份进入轮换候选，最新一包始终保留）。 */
  readonly backupRetentionDays?: number;
  /** 完整备份包份数上限（含最新一包；超过部分为轮换候选）。 */
  readonly maxBackupCount?: number;
  /** 受控数据根最低可用空间（字节；仅 global scope）。 */
  readonly diskMinFreeBytes?: number;
  /** 受控数据根最低可用百分比 1..99（仅 global scope）。 */
  readonly diskMinFreePercent?: number;
}

/** 本阶段确认的政策子集；未列出的政策段（memoryPolicy/agentModes 等）未定义即非法。 */
export interface FeatureAutoFixPolicyV2 {
  readonly enabled?: boolean;
  /** Missing uses modelMap.high, never a silent provider/model substitution. */
  readonly strategy?: RuntimeStrategyV1;
  /** Defaults to three only when enabled; never resets on process restart. */
  readonly maxRepairs?: number;
  readonly maxTokenTotal?: number;
  readonly timeoutMs?: number;
  readonly maxTurns?: number;
}

export interface SettingsPoliciesV2 {
  /** Explicit opt-in; successful push alone never grants deletion authority. */
  readonly workspaceCleanup?: { readonly enabled?: boolean };
  readonly feishu?: import('./pi-production-policy.js').FeishuNotificationPolicy;
  readonly piAgent?: import('./pi-production-policy.js').PiAgentPolicy;
  readonly piExecution?: import('./pi-production-policy.js').PiExecutionPolicy;
  readonly featureAutoFix?: FeatureAutoFixPolicyV2;
  readonly executionLimits?: ExecutionLimitsPolicyV2;
  readonly verification?: VerificationPolicyV2;
  readonly securityPolicy?: SecurityPolicyV2;
  /** P03-8 / F-001 交付政策段（可选新增；详见 DeliveryPolicyV2）。 */
  readonly deliveryPolicy?: DeliveryPolicyV2;
  /** P07-3 / F-012 保留政策段（可选新增；详见 RetentionPolicyV2）。 */
  readonly retentionPolicy?: RetentionPolicyV2;
}

export interface SettingsObjectOverrideV1 {
  readonly strategies?: ProjectStrategiesV1;
  readonly harness?: HarnessConfigurationV1;
  readonly policies?: SettingsPoliciesV2;
}

export interface SettingsObjectOverridesV1 {
  readonly phase?: Readonly<Record<string, SettingsObjectOverrideV1>>;
  readonly feature?: Readonly<Record<string, SettingsObjectOverrideV1>>;
  readonly task?: Readonly<Record<string, SettingsObjectOverrideV1>>;
  readonly remove?: {
    readonly phase?: readonly string[];
    readonly feature?: readonly string[];
    readonly task?: readonly string[];
  };
}

export interface SettingsPayloadV2 {
  /** Global workflow language; omitted values resolve to en-US. */
  readonly locale?: WorkflowLocale;
  readonly schemaVersion: typeof SETTINGS_SCHEMA_VERSION;
  readonly strategies?: ProjectStrategiesV1;
  readonly harness?: HarnessConfigurationV1;
  readonly policies?: SettingsPoliciesV2;
  /** Project-only, Core-managed resource section. Generic settings writes cannot supply it. */
  readonly projectResources?: ProjectResourceSettings;
  /** Project-only object overrides; stored in this same project settings row/revision. */
  readonly objectOverrides?: SettingsObjectOverridesV1;
}

/** 当前唯一支持的 payload 形态；未来版本以判别联合扩展。 */
export type SettingsPayload = SettingsPayloadV2;

/**
 * 配置作用域（契约文档 §4.4）：global 为单例默认；project 携带稳定 projectId，
 * 每项目一条覆盖。scope 校验在写入/读取边界完成，非法 scope 先于任何 I/O 拒绝。
 */
export type SettingsScope =
  | { readonly kind: 'global' }
  | { readonly kind: 'project'; readonly projectId: string };

const PAYLOAD_KEYS = ['schemaVersion', 'locale', 'strategies', 'harness', 'policies', 'projectResources', 'objectOverrides'] as const;
const STRATEGIES_KEYS = ['defaultStrategy', 'modelMap', 'purposeStrategies', 'agentOverrides'] as const;
const STRATEGY_ENTRY_KEYS = ['runtime', 'provider', 'model', 'credentialRef', 'endpointRef'] as const;
const MODEL_MAP_KEYS = ['low', 'medium', 'high'] as const;
const PURPOSE_KEYS = ['planner', 'judge', 'review'] as const;
const POLICIES_KEYS = ['executionLimits', 'verification', 'securityPolicy', 'deliveryPolicy', 'retentionPolicy', 'featureAutoFix', 'piAgent', 'piExecution', 'feishu', 'workspaceCleanup'] as const;
const EXECUTION_LIMITS_KEYS = ['maxConcurrentWorks', 'workTimeoutMs', 'toolTimeoutMs', 'maxAttemptsPerTask', 'maxCodeAttempts', 'envAllowlist'] as const;
const SECURITY_POLICY_KEYS = ['isolation'] as const;
const RETENTION_POLICY_KEYS = ['evidenceRetentionDays', 'progressLogRetentionDays', 'progressLogCompressionDays', 'orphanArtifactRetentionDays', 'backupRetentionDays', 'maxBackupCount', 'diskMinFreeBytes', 'diskMinFreePercent'] as const;

/** 以 Unicode 码点计数（String.length 会把 emoji 记为 2）。 */
function codePointLength(value: string): number {
  return [...value].length;
}

/**
 * 凭据/端点引用字符串校验：非空、长度有界、不含空白与控制字符；
 * 拒绝带凭据的 URL（scheme://user[:pass]@host）——凭据只保存引用，
 * 绝不把明文或内嵌凭据当作引用存入（设计 11 §3.1）。
 * 错误不回显引用原文（details 只含 field/reason）。
 */
function validateSecretReference(value: unknown, context: ValidationContext, field: string): string {
  const reference = requireNonEmptyString(value, context, field);
  if (codePointLength(reference) > SECRET_REFERENCE_MAX_LENGTH) {
    throw validationError(
      context,
      field,
      `引用长度不得超过 ${SECRET_REFERENCE_MAX_LENGTH} 个字符（Unicode 码点）`,
    );
  }
  if (/[\s\u0000-\u001F\u007F]/.test(reference)) {
    throw validationError(context, field, '引用不允许包含空白或控制字符');
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(reference)) {
    let url: URL;
    try {
      url = new URL(reference);
    } catch {
      throw validationError(context, field, 'URL 形态的引用不是合法 URL');
    }
    if (url.username !== '' || url.password !== '') {
      throw new StorageError(
        'validation',
        context.operation,
        `${context.operation}: ${field} 不允许携带凭据的 URL（凭据只保存引用，不存明文/内嵌凭据）`,
        { entity: context.entity, details: { field, reason: 'credential_in_url' } },
      );
    }
  }
  return reference;
}

function validateCommandList(value: unknown, context: ValidationContext, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 64) throw validationError(context, field, '必须是最多 64 项的命令数组');
  const result = value.map((item, index) => {
    const command = requireNonEmptyString(item, context, `${field}[${index}]`);
    if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(command)) {
      throw validationError(context, `${field}[${index}]`, '命令只能包含安全标识字符');
    }
    return command;
  });
  if (new Set(result).size !== result.length) throw validationError(context, field, '命令数组不得重复');
  return result;
}

export function validateHarnessConfiguration(value: unknown, context: ValidationContext, field: string): HarnessConfigurationV1 {
  const raw = requirePlainObject(value, context, field);
  rejectUnknownKeys(raw, ['runtime', 'provider', 'model', 'credentialRef', 'sandbox', 'allowedCommands', 'timeout', 'timeoutMs', 'retry', 'fallback', 'codemode', 'locale'], context, field);
  const runtime = requireNonEmptyString(raw.runtime, context, `${field}.runtime`);
  const result: {
    runtime: string; provider?: string; model?: string; credentialRef?: string; sandbox?: string;
    allowedCommands?: readonly string[]; timeoutMs?: number; retry?: HarnessRetryPolicyV1;
    fallback?: HarnessFallbackPolicyV1; codemode?: boolean; locale?: WorkflowLocale;
  } = { runtime };
  for (const key of ['provider', 'model', 'sandbox'] as const) {
    if (raw[key] !== undefined) result[key] = requireNonEmptyString(raw[key], context, `${field}.${key}`);
  }
  if (raw.credentialRef !== undefined) result.credentialRef = validateSecretReference(raw.credentialRef, context, `${field}.credentialRef`);
  if (raw.allowedCommands !== undefined) result.allowedCommands = validateCommandList(raw.allowedCommands, context, `${field}.allowedCommands`);
  if (raw.timeout !== undefined && raw.timeoutMs !== undefined) throw validationError(context, field, 'timeout 与 timeoutMs 不得同时提供');
  if (raw.timeoutMs !== undefined) result.timeoutMs = validateBoundedInteger(raw.timeoutMs, context, `${field}.timeoutMs`, WORK_TIMEOUT_MS_MIN, WORK_TIMEOUT_MS_MAX);
  if (raw.timeout !== undefined) {
    const timeout = typeof raw.timeout === 'number' ? raw.timeout : requirePlainObject(raw.timeout, context, `${field}.timeout`);
    if (typeof timeout === 'number') result.timeoutMs = validateBoundedInteger(timeout, context, `${field}.timeout`, WORK_TIMEOUT_MS_MIN, WORK_TIMEOUT_MS_MAX);
    else {
      rejectUnknownKeys(timeout, ['ms'], context, `${field}.timeout`);
      result.timeoutMs = validateBoundedInteger(timeout.ms, context, `${field}.timeout.ms`, WORK_TIMEOUT_MS_MIN, WORK_TIMEOUT_MS_MAX);
    }
  }
  if (raw.retry !== undefined) {
    if (typeof raw.retry === 'number') result.retry = { attempts: validateBoundedInteger(raw.retry, context, `${field}.retry`, 0, 10), backoffMs: 0 };
    else {
      const retry = requirePlainObject(raw.retry, context, `${field}.retry`);
      rejectUnknownKeys(retry, ['attempts', 'backoffMs'], context, `${field}.retry`);
      result.retry = {
        attempts: validateBoundedInteger(retry.attempts, context, `${field}.retry.attempts`, 0, 10),
        backoffMs: validateBoundedInteger(retry.backoffMs, context, `${field}.retry.backoffMs`, 0, 60_000),
      };
    }
  }
  if (raw.fallback !== undefined) {
    const fallback = requirePlainObject(raw.fallback, context, `${field}.fallback`);
    rejectUnknownKeys(fallback, ['strategies', 'policy'], context, `${field}.fallback`);
    if (!Array.isArray(fallback.strategies) || fallback.strategies.length > 32) throw validationError(context, `${field}.fallback.strategies`, 'bounded_array_required');
    const seen = new Set<string>();
    const strategies = fallback.strategies.map((item, index) => {
      const strategy = validateRuntimeStrategy(item, context, `${field}.fallback.strategies[${index}]`);
      const identity = JSON.stringify([strategy.runtime, strategy.provider, strategy.model]);
      if (seen.has(identity)) throw validationError(context, `${field}.fallback.strategies[${index}]`, 'duplicate_fallback_strategy');
      seen.add(identity); return strategy;
    });
    if (fallback.policy !== undefined && !['on_transient', 'on_quota', 'on_authentication', 'always'].includes(String(fallback.policy))) {
      throw validationError(context, `${field}.fallback.policy`, 'unsupported_fallback_policy');
    }
    result.fallback = { strategies, ...(fallback.policy === undefined ? {} : { policy: fallback.policy as HarnessFallbackPolicyV1['policy'] }) };
  }
  if (raw.codemode !== undefined) {
    if (typeof raw.codemode !== 'boolean') throw validationError(context, `${field}.codemode`, '必须为布尔值');
    result.codemode = raw.codemode;
  }
  if (raw.locale !== undefined) result.locale = resolveWorkflowLocale(raw.locale, context);
  return result;
}

/**
 * 完整策略条目校验（F-003 起导出复用：Task 策略副本选择的 userOverride 与
 * execution_config 语义校验走同一套 schemaVersion=2 条目规则，不另立第二套）。
 */
export function validateRuntimeStrategy(
  value: unknown,
  context: ValidationContext,
  field: string,
): RuntimeStrategyV1 {
  const object = requirePlainObject(value, context, field);
  rejectUnknownKeys(object, STRATEGY_ENTRY_KEYS, context, field);
  const runtime = requireNonEmptyString(object.runtime, context, `${field}.runtime`);
  const provider = requireNonEmptyString(object.provider, context, `${field}.provider`);
  const model = requireNonEmptyString(object.model, context, `${field}.model`);
  const result: {
    runtime: string;
    provider: string;
    model: string;
    credentialRef?: string;
    endpointRef?: string;
  } = { runtime, provider, model };
  if (object.credentialRef !== undefined) {
    result.credentialRef = validateSecretReference(object.credentialRef, context, `${field}.credentialRef`);
  }
  if (object.endpointRef !== undefined) {
    result.endpointRef = validateSecretReference(object.endpointRef, context, `${field}.endpointRef`);
  }
  return result;
}

export function validateConfiguredRuntimeStrategy(value: unknown, context: ValidationContext, field: string): ConfiguredRuntimeStrategy {
  const raw = requirePlainObject(value, context, field);
  rejectUnknownKeys(raw, [...STRATEGY_ENTRY_KEYS, 'fallbacks', 'fallbackPolicy'], context, field);
  const { fallbacks, fallbackPolicy, ...primary } = raw;
  const result: { fallbacks?: RuntimeStrategyV1[]; fallbackPolicy?: ConfiguredRuntimeStrategy['fallbackPolicy'] } & RuntimeStrategyV1
    = validateRuntimeStrategy(primary, context, field);
  if (fallbacks !== undefined) {
    if (!Array.isArray(fallbacks) || fallbacks.length > 32) throw validationError(context, `${field}.fallbacks`, 'bounded_array_required');
    const identity = (s: RuntimeStrategyV1) => JSON.stringify([s.runtime, s.provider, s.model]);
    const seen = new Set([identity(result)]);
    result.fallbacks = fallbacks.map((item, i) => {
      const strategy = validateRuntimeStrategy(item, context, `${field}.fallbacks[${i}]`);
      if (seen.has(identity(strategy))) throw validationError(context, `${field}.fallbacks[${i}]`, 'duplicate_fallback_strategy');
      seen.add(identity(strategy)); return strategy;
    });
  }
  if (fallbackPolicy !== undefined) {
    const policy = requirePlainObject(fallbackPolicy, context, `${field}.fallbackPolicy`);
    rejectUnknownKeys(policy, ['onQuotaBlocked', 'onTransientConnection', 'onTransientServer', 'onAuthentication'], context, `${field}.fallbackPolicy`);
    for (const [key, action] of Object.entries(policy)) {
      if (action !== 'switch' && action !== 'stop') throw validationError(context, `${field}.fallbackPolicy.${key}`, 'switch_or_stop_required');
    }
    result.fallbackPolicy = { ...policy } as ConfiguredRuntimeStrategy['fallbackPolicy'];
  }
  return result;
}

function validateKeyedStrategies(
  value: unknown,
  allowedKeys: readonly string[],
  context: ValidationContext,
  field: string,
): Record<string, ConfiguredRuntimeStrategy> {
  const object = requirePlainObject(value, context, field);
  rejectUnknownKeys(object, allowedKeys, context, field);
  const result: Record<string, ConfiguredRuntimeStrategy> = {};
  for (const key of allowedKeys) {
    if (object[key] !== undefined) {
      result[key] = validateConfiguredRuntimeStrategy(object[key], context, `${field}.${key}`);
    }
  }
  return result;
}

function validateAgentOverrides(
  value: unknown,
  context: ValidationContext,
  field: string,
): Record<string, ConfiguredRuntimeStrategy> {
  const object = requirePlainObject(value, context, field);
  const result: Record<string, ConfiguredRuntimeStrategy> = {};
  for (const key of Object.keys(object)) {
    requireSafeRecordKey(key, context, `${field}.${key}`);
    result[key] = validateConfiguredRuntimeStrategy(object[key], context, `${field}.${key}`);
  }
  return result;
}

function validateProjectStrategies(
  value: unknown,
  context: ValidationContext,
  field: string,
): ProjectStrategiesV1 {
  const object = requirePlainObject(value, context, field);
  rejectUnknownKeys(object, STRATEGIES_KEYS, context, field);
  const result: {
    defaultStrategy?: ConfiguredRuntimeStrategy;
    modelMap?: Record<string, ConfiguredRuntimeStrategy>;
    purposeStrategies?: Record<string, ConfiguredRuntimeStrategy>;
    agentOverrides?: Record<string, ConfiguredRuntimeStrategy>;
  } = {};
  if (object.defaultStrategy !== undefined) {
    result.defaultStrategy = validateConfiguredRuntimeStrategy(object.defaultStrategy, context, `${field}.defaultStrategy`);
  }
  if (object.modelMap !== undefined) {
    result.modelMap = validateKeyedStrategies(object.modelMap, MODEL_MAP_KEYS, context, `${field}.modelMap`);
  }
  if (object.purposeStrategies !== undefined) {
    result.purposeStrategies = validateKeyedStrategies(
      object.purposeStrategies,
      PURPOSE_KEYS,
      context,
      `${field}.purposeStrategies`,
    );
  }
  if (object.agentOverrides !== undefined) {
    result.agentOverrides = validateAgentOverrides(object.agentOverrides, context, `${field}.agentOverrides`);
  }
  return result;
}

/** 有界整数政策值：整数且在 [min, max] 内，否则带字段定位拒绝。 */
function validateBoundedInteger(
  value: unknown,
  context: ValidationContext,
  field: string,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw validationError(context, field, `必须是 ${min}..${max} 的整数`, value);
  }
  return value;
}

/**
 * 秘密形态环境变量名分段（保守启发式）：按 _ 分段后命中任一分段即拒绝。
 * envAllowlist 只允许非敏感变量名（名称而非值）；宁可误拒（如 SSH_AUTH_SOCK）
 * 也不放行疑似秘密名称。
 */
const SENSITIVE_ENV_NAME_SEGMENTS = new Set([
  'SECRET',
  'TOKEN',
  'PASSWORD',
  'PASSWD',
  'CREDENTIAL',
  'CREDENTIALS',
  'APIKEY',
  'KEY',
  'PRIVATE',
  'AUTH',
]);

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validateEnvAllowlist(
  value: unknown,
  context: ValidationContext,
  field: string,
): readonly string[] {
  if (!Array.isArray(value)) {
    throw validationError(context, field, '必须是环境变量名字符串数组', value);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const [index, item] of value.entries()) {
    const itemField = `${field}[${index}]`;
    if (typeof item !== 'string' || !ENV_NAME_PATTERN.test(item)) {
      throw validationError(context, itemField, '必须是合法环境变量名（[A-Za-z_][A-Za-z0-9_]*）', item);
    }
    const sensitive = item
      .toUpperCase()
      .split('_')
      .some((segment) => SENSITIVE_ENV_NAME_SEGMENTS.has(segment));
    if (sensitive) {
      throw new StorageError(
        'validation',
        context.operation,
        `${context.operation}: ${itemField} 疑似秘密形态环境变量名，envAllowlist 只接受非敏感变量名`,
        { entity: context.entity, details: { field: itemField, reason: 'sensitive_env_name' } },
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  if (result.length > ENV_ALLOWLIST_MAX_COUNT) {
    throw validationError(context, field, `环境变量允许列表去重后不得超过 ${ENV_ALLOWLIST_MAX_COUNT} 项`);
  }
  return result;
}

function validateExecutionLimitsPolicy(
  value: unknown,
  context: ValidationContext,
  field: string,
): ExecutionLimitsPolicyV2 {
  const object = requirePlainObject(value, context, field);
  rejectUnknownKeys(object, EXECUTION_LIMITS_KEYS, context, field);
  const result: {
    maxConcurrentWorks?: number;
    workTimeoutMs?: number;
    toolTimeoutMs?: number;
    maxAttemptsPerTask?: number;
    maxCodeAttempts?: number;
    envAllowlist?: readonly string[];
  } = {};
  if (object.maxConcurrentWorks !== undefined) {
    result.maxConcurrentWorks = validateBoundedInteger(
      object.maxConcurrentWorks,
      context,
      `${field}.maxConcurrentWorks`,
      MAX_CONCURRENT_WORKS_MIN,
      MAX_CONCURRENT_WORKS_MAX,
    );
  }
  if (object.workTimeoutMs !== undefined) {
    result.workTimeoutMs = validateBoundedInteger(
      object.workTimeoutMs,
      context,
      `${field}.workTimeoutMs`,
      WORK_TIMEOUT_MS_MIN,
      WORK_TIMEOUT_MS_MAX,
    );
  }
  if (object.toolTimeoutMs !== undefined) {
    // P03-9 / F-004：单工具上限是与 Session 独立的层；旧 v2 payload 无该键
    // 仍有效，配置后由任务策略副本冻结。
    result.toolTimeoutMs = validateBoundedInteger(
      object.toolTimeoutMs,
      context,
      `${field}.toolTimeoutMs`,
      TOOL_TIMEOUT_MS_MIN,
      TOOL_TIMEOUT_MS_MAX,
    );
  }
  if (object.maxAttemptsPerTask !== undefined) {
    result.maxAttemptsPerTask = validateBoundedInteger(
      object.maxAttemptsPerTask,
      context,
      `${field}.maxAttemptsPerTask`,
      MAX_ATTEMPTS_PER_TASK_MIN,
      MAX_ATTEMPTS_PER_TASK_MAX,
    );
  }
  if (object.maxCodeAttempts !== undefined) {
    // P03-3 / F-001：代码尝试上限（含首次）复用同一有界整数校验；
    // 范围与 ports/execution-budget 的 Task 契约同源（1..100，缺省 3）。
    result.maxCodeAttempts = validateBoundedInteger(
      object.maxCodeAttempts,
      context,
      `${field}.maxCodeAttempts`,
      TASK_MAX_CODE_ATTEMPTS_MIN,
      TASK_MAX_CODE_ATTEMPTS_MAX,
    );
  }
  if (object.envAllowlist !== undefined) {
    result.envAllowlist = validateEnvAllowlist(object.envAllowlist, context, `${field}.envAllowlist`);
  }
  return result;
}

function validateVerificationPolicy(
  value: unknown,
  context: ValidationContext,
  field: string,
): VerificationPolicyV2 {
  const object = requirePlainObject(value, context, field);
  const confirmed = validateConfirmedTaskVerificationPolicy(object, context, field);
  return {
    ...confirmed,
    ...(object.requireChecksBeforeDone === undefined ? {} : { requireChecksBeforeDone: object.requireChecksBeforeDone as boolean }),
  };
}

function validateSecurityPolicy(
  value: unknown,
  context: ValidationContext,
  field: string,
): SecurityPolicyV2 {
  const object = requirePlainObject(value, context, field);
  rejectUnknownKeys(object, SECURITY_POLICY_KEYS, context, field);
  const result: { isolation?: typeof TRUSTED_PROJECT_ISOLATION } = {};
  if (object.isolation !== undefined) {
    if (object.isolation !== TRUSTED_PROJECT_ISOLATION) {
      throw new StorageError(
        'validation',
        context.operation,
        `${context.operation}: ${field}.isolation 首版仅支持 ${TRUSTED_PROJECT_ISOLATION}（可信项目模式）；` +
          '要求强隔离等未支持能力不会被静默降级',
        { entity: context.entity, details: { field: `${field}.isolation`, reason: 'unsupported_isolation' } },
      );
    }
    result.isolation = TRUSTED_PROJECT_ISOLATION;
  }
  return result;
}

/**
 * P07-3 / F-012 保留政策段校验：全部字段为有界整数（单位与语义见
 * RetentionPolicyV2）；磁盘阈值字段仅允许 global scope 配置——project
 * scope（entity.type='project_settings' 或携带 projectId）携带即拒绝，
 * 项目配置不能借共享数据根磁盘阈值扩大跨项目治理权。
 */
function validateRetentionPolicySection(
  value: unknown,
  context: ValidationContext,
  field: string,
): RetentionPolicyV2 {
  const object = requirePlainObject(value, context, field);
  rejectUnknownKeys(object, RETENTION_POLICY_KEYS, context, field);
  const projectScope = context.entity?.type === 'project_settings' || context.entity?.projectId !== undefined;
  const globalScope = context.entity?.type === 'global_settings';
  const result: {
    evidenceRetentionDays?: number;
    progressLogRetentionDays?: number;
    progressLogCompressionDays?: number;
    orphanArtifactRetentionDays?: number;
    backupRetentionDays?: number;
    maxBackupCount?: number;
    diskMinFreeBytes?: number;
    diskMinFreePercent?: number;
  } = {};
  if (object.evidenceRetentionDays !== undefined) {
    result.evidenceRetentionDays = validateBoundedInteger(
      object.evidenceRetentionDays,
      context,
      `${field}.evidenceRetentionDays`,
      RETENTION_DAYS_MIN,
      RETENTION_DAYS_MAX,
    );
  }
  if (object.backupRetentionDays !== undefined) {
    result.backupRetentionDays = validateBoundedInteger(
      object.backupRetentionDays,
      context,
      `${field}.backupRetentionDays`,
      RETENTION_DAYS_MIN,
      RETENTION_DAYS_MAX,
    );
  }
  for (const key of ['progressLogRetentionDays', 'progressLogCompressionDays', 'orphanArtifactRetentionDays'] as const) {
    if (object[key] === undefined) continue;
    if (!globalScope || projectScope) {
      throw new StorageError('validation', context.operation, 'Storage retention requires global scope', {
        entity: context.entity, details: { field: `${field}.${key}`, reason: 'global_only_field' },
      });
    }
    result[key] = validateBoundedInteger(object[key], context, `${field}.${key}`, RETENTION_DAYS_MIN, RETENTION_DAYS_MAX);
  }
  if (object.maxBackupCount !== undefined) {
    result.maxBackupCount = validateBoundedInteger(
      object.maxBackupCount,
      context,
      `${field}.maxBackupCount`,
      MAX_BACKUP_COUNT_MIN,
      MAX_BACKUP_COUNT_MAX,
    );
  }
  if (object.diskMinFreeBytes !== undefined) {
    if (!globalScope || projectScope) {
      throw new StorageError(
        'validation',
        context.operation,
        `${context.operation}: ${field}.diskMinFreeBytes 只允许在全局配置中设置（受控数据根是共享根，项目配置不能扩大跨项目治理）`,
        { entity: context.entity, details: { field: `${field}.diskMinFreeBytes`, reason: 'global_only_field' } },
      );
    }
    result.diskMinFreeBytes = validateBoundedInteger(
      object.diskMinFreeBytes,
      context,
      `${field}.diskMinFreeBytes`,
      DISK_MIN_FREE_BYTES_MIN,
      DISK_MIN_FREE_BYTES_MAX,
    );
  }
  if (object.diskMinFreePercent !== undefined) {
    if (!globalScope || projectScope) {
      throw new StorageError(
        'validation',
        context.operation,
        `${context.operation}: ${field}.diskMinFreePercent 只允许在全局配置中设置（受控数据根是共享根，项目配置不能扩大跨项目治理）`,
        { entity: context.entity, details: { field: `${field}.diskMinFreePercent`, reason: 'global_only_field' } },
      );
    }
    result.diskMinFreePercent = validateBoundedInteger(
      object.diskMinFreePercent,
      context,
      `${field}.diskMinFreePercent`,
      DISK_MIN_FREE_PERCENT_MIN,
      DISK_MIN_FREE_PERCENT_MAX,
    );
  }
  return result;
}

function validateFeatureAutoFixPolicy(value: unknown, context: ValidationContext, field: string): FeatureAutoFixPolicyV2 {
  const raw = requirePlainObject(value, context, field);
  rejectUnknownKeys(raw, ['enabled', 'strategy', 'maxRepairs', 'maxTokenTotal', 'timeoutMs', 'maxTurns'], context, field);
  const result: { enabled?: boolean; strategy?: RuntimeStrategyV1; maxRepairs?: number;
    maxTokenTotal?: number; timeoutMs?: number; maxTurns?: number } = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') throw validationError(context, `${field}.enabled`, '必须为布尔值');
    result.enabled = raw.enabled;
  }
  if (raw.strategy !== undefined) result.strategy = validateRuntimeStrategy(raw.strategy, context, `${field}.strategy`);
  const limits = { maxRepairs: [1, 3], maxTokenTotal: [1, 1_000_000_000],
    timeoutMs: [WORK_TIMEOUT_MS_MIN, WORK_TIMEOUT_MS_MAX], maxTurns: [1, 1000] } as const;
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
    if (raw[key] !== undefined) result[key] = validateBoundedInteger(raw[key], context, `${field}.${key}`, limits[key][0], limits[key][1]);
  }
  return result;
}

function validateSettingsPolicies(
  value: unknown,
  context: ValidationContext,
  field: string,
): SettingsPoliciesV2 {
  const object = requirePlainObject(value, context, field);
  rejectUnknownKeys(object, POLICIES_KEYS, context, field);
  const result: {
    workspaceCleanup?: SettingsPoliciesV2['workspaceCleanup'];
    feishu?: SettingsPoliciesV2['feishu'];
    piAgent?: SettingsPoliciesV2['piAgent'];
    piExecution?: SettingsPoliciesV2['piExecution'];
    featureAutoFix?: FeatureAutoFixPolicyV2;
    executionLimits?: ExecutionLimitsPolicyV2;
    verification?: VerificationPolicyV2;
    securityPolicy?: SecurityPolicyV2;
    deliveryPolicy?: DeliveryPolicyV2;
    retentionPolicy?: RetentionPolicyV2;
  } = {};
  if (object.workspaceCleanup !== undefined) {
    const cleanup = requirePlainObject(object.workspaceCleanup, context, `${field}.workspaceCleanup`);
    rejectUnknownKeys(cleanup, ['enabled'], context, `${field}.workspaceCleanup`);
    if (cleanup.enabled !== undefined && typeof cleanup.enabled !== 'boolean') throw validationError(context, `${field}.workspaceCleanup.enabled`, 'Expected boolean');
    result.workspaceCleanup = cleanup.enabled === undefined ? {} : { enabled: cleanup.enabled as boolean };
  }
  if (object.piAgent !== undefined) result.piAgent = validatePiAgentPolicy(object.piAgent, context, `${field}.piAgent`);
  if (object.feishu !== undefined) result.feishu = validateFeishuNotificationPolicy(object.feishu, context, `${field}.feishu`);
  if (object.piExecution !== undefined) result.piExecution = validatePiExecutionPolicy(object.piExecution, context, `${field}.piExecution`);
  if (object.featureAutoFix !== undefined) result.featureAutoFix = validateFeatureAutoFixPolicy(object.featureAutoFix, context, `${field}.featureAutoFix`);
  if (object.executionLimits !== undefined) {
    result.executionLimits = validateExecutionLimitsPolicy(object.executionLimits, context, `${field}.executionLimits`);
  }
  if (object.verification !== undefined) {
    result.verification = validateVerificationPolicy(object.verification, context, `${field}.verification`);
  }
  if (object.securityPolicy !== undefined) {
    result.securityPolicy = validateSecurityPolicy(object.securityPolicy, context, `${field}.securityPolicy`);
  }
  if (object.deliveryPolicy !== undefined) {
    result.deliveryPolicy = validateDeliveryPolicySection(
      object.deliveryPolicy,
      context,
      `${field}.deliveryPolicy`,
    );
  }
  if (object.retentionPolicy !== undefined) {
    result.retentionPolicy = validateRetentionPolicySection(
      object.retentionPolicy,
      context,
      `${field}.retentionPolicy`,
    );
  }
  return result;
}

function validateObjectOverrides(value: unknown, context: ValidationContext, field: string): SettingsObjectOverridesV1 {
  const raw = requirePlainObject(value, context, field);
  rejectUnknownKeys(raw, ['phase', 'feature', 'task', 'remove'], context, field);
  const result: { phase?: Record<string, SettingsObjectOverrideV1>; feature?: Record<string, SettingsObjectOverrideV1>; task?: Record<string, SettingsObjectOverrideV1>; remove?: SettingsObjectOverridesV1['remove'] } = {};
  for (const kind of ['phase', 'feature', 'task'] as const) {
    if (raw[kind] === undefined) continue;
    const entries = requirePlainObject(raw[kind], context, `${field}.${kind}`);
    if (Object.keys(entries).length > 1000) throw validationError(context, `${field}.${kind}`, 'object_override_limit');
    const out: Record<string, SettingsObjectOverrideV1> = {};
    for (const [id, item] of Object.entries(entries)) {
      validateStableId(id, context, `${field}.${kind}.${id}`);
      const override = requirePlainObject(item, context, `${field}.${kind}.${id}`);
      rejectUnknownKeys(override, ['strategies', 'harness', 'policies'], context, `${field}.${kind}.${id}`);
      const normalized: { strategies?: ProjectStrategiesV1; harness?: HarnessConfigurationV1; policies?: SettingsPoliciesV2 } = {};
      if (override.strategies !== undefined) normalized.strategies = validateProjectStrategies(override.strategies, context, `${field}.${kind}.${id}.strategies`);
      if (override.harness !== undefined) normalized.harness = validateHarnessConfiguration(override.harness, context, `${field}.${kind}.${id}.harness`);
      if (override.policies !== undefined) normalized.policies = validateSettingsPolicies(override.policies, context, `${field}.${kind}.${id}.policies`);
      out[id] = normalized;
    }
    result[kind] = out;
  }
  if (raw.remove !== undefined) {
    const remove = requirePlainObject(raw.remove, context, `${field}.remove`);
    rejectUnknownKeys(remove, ['phase', 'feature', 'task'], context, `${field}.remove`);
    const normalized: { phase?: string[]; feature?: string[]; task?: string[] } = {};
    for (const kind of ['phase', 'feature', 'task'] as const) {
      if (remove[kind] === undefined) continue;
      if (!Array.isArray(remove[kind]) || remove[kind].length > 1000) throw validationError(context, `${field}.remove.${kind}`, '必须是最多 1000 项稳定 ID 数组');
      const ids = (remove[kind] as unknown[]).map((id, index) => validateStableId(id, context, `${field}.remove.${kind}[${index}]`));
      if (ids.some(id => result[kind]?.[id] !== undefined)) throw validationError(context, `${field}.remove.${kind}`, 'object_override_set_remove_conflict');
      if (new Set(ids).size !== ids.length) throw validationError(context, `${field}.remove.${kind}`, 'ID 不得重复');
      normalized[kind] = ids;
    }
    result.remove = normalized;
  }
  return result;
}

/**
 * 校验外部输入是否为受支持的当前配置 payload（schemaVersion=2 限定结构）。
 * 返回规范化后的新对象（不与输入共享引用）；失败抛 StorageError(kind='validation')，
 * 错误携带操作与适用实体身份。
 */
export function validateSettingsPayload(value: unknown, context: ValidationContext): SettingsPayload {
  const object = requirePlainObject(value, context, 'payload');
  rejectUnknownKeys(object, PAYLOAD_KEYS, context, 'payload');
  if (object.schemaVersion !== SETTINGS_SCHEMA_VERSION) {
    throw validationError(
      context,
      'payload.schemaVersion',
      `未知或不支持的 schemaVersion（本版本仅支持 ${SETTINGS_SCHEMA_VERSION}）`,
      object.schemaVersion,
    );
  }
  const result: {
    schemaVersion: typeof SETTINGS_SCHEMA_VERSION;
    locale?: WorkflowLocale;
    strategies?: ProjectStrategiesV1;
    harness?: HarnessConfigurationV1;
    policies?: SettingsPoliciesV2;
    projectResources?: ProjectResourceSettings;
    objectOverrides?: SettingsObjectOverridesV1;
  } = {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
  };
  if (object.locale !== undefined) {
    if (context.entity?.type === 'project_settings' || context.entity?.projectId !== undefined) {
      throw validationError(context, 'payload.locale', 'global_only_field');
    }
    result.locale = resolveWorkflowLocale(object.locale, context);
  }
  if (object.strategies !== undefined) {
    result.strategies = validateProjectStrategies(object.strategies, context, 'payload.strategies');
  }
  if (object.harness !== undefined) {
    result.harness = validateHarnessConfiguration(object.harness, context, 'payload.harness');
  }
  if (object.policies !== undefined) {
    result.policies = validateSettingsPolicies(object.policies, context, 'payload.policies');
  }
  if (object.projectResources !== undefined) {
    result.projectResources = validateProjectResourceSettings(object.projectResources, context);
    if (context.entity?.type === 'global_settings'
      || (context.entity?.projectId !== undefined && context.entity?.projectId !== result.projectResources.projectId)) {
      throw validationError(context, 'payload.projectResources', 'Resources require the same project scope');
    }
  }
  if (object.objectOverrides !== undefined) {
    if (context.entity?.type === 'global_settings') throw validationError(context, 'payload.objectOverrides', 'object overrides require project scope');
    result.objectOverrides = validateObjectOverrides(object.objectOverrides, context, 'payload.objectOverrides');
  }
  return result;
}

/**
 * 读取路径校验：解析持久化 JSON 文本并重新做结构校验。
 * 非法 JSON 与未知/损坏结构都返回 StorageError(kind='corrupt')——
 * 持久层取出的数据不能未经校验就当作有效配置返回（core-design/11 §3.1）；
 * 旧版本（v1）持久数据同样以 corrupt 拒绝，不被新版本静默误读。
 */
export function parseStoredSettingsPayload(jsonText: string, context: ValidationContext): SettingsPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (cause) {
    throw new StorageError(
      'corrupt',
      context.operation,
      `${context.operation}: 持久化配置不是合法 JSON`,
      { entity: context.entity, details: { reason: 'invalid_json' }, cause },
    );
  }
  try {
    return validateSettingsPayload(parsed, context);
  } catch (error) {
    if (error instanceof StorageError && error.kind === 'validation') {
      throw new StorageError(
        'corrupt',
        context.operation,
        `${context.operation}: 持久化配置结构损坏或版本未知`,
        {
          entity: context.entity,
          details: { reason: 'schema_mismatch', field: error.details?.field },
          cause: error,
        },
      );
    }
    throw error;
  }
}

/**
 * 配置 scope 校验：global（单例默认）或 project（携带稳定 projectId）。
 * 未知 kind、project 缺 projectId、global 多带 projectId、未知键均拒绝。
 */
export function validateSettingsScope(value: unknown, context: ValidationContext): SettingsScope {
  const object = requirePlainObject(value, context, 'scope');
  rejectUnknownKeys(object, ['kind', 'projectId'], context, 'scope');
  if (object.kind === 'global') {
    if (object.projectId !== undefined) {
      throw validationError(context, 'scope.projectId', '全局 scope 不允许携带 projectId');
    }
    return { kind: 'global' };
  }
  if (object.kind === 'project') {
    if (object.projectId === undefined) {
      throw validationError(context, 'scope.projectId', '项目 scope 必须携带 projectId');
    }
    return { kind: 'project', projectId: validateStableId(object.projectId, context, 'scope.projectId') };
  }
  throw validationError(context, 'scope.kind', "必须是 'global' 或 'project'", object.kind);
}

/** 已校验 payload 中的一条策略条目及其字段路径（供兼容性检查/审计摘要使用）。 */
export interface StrategyEntryRef {
  /** payload 内字段路径，如 payload.strategies.modelMap.low。 */
  readonly field: string;
  readonly strategy: ConfiguredRuntimeStrategy;
}

/**
 * 枚举 payload.strategies 中**实际提供**的全部策略条目，顺序稳定
 * （defaultStrategy → modelMap → purposeStrategies → agentOverrides 键序）。
 * 无任何条目时返回空数组（未配置）。
 */
export function listStrategyEntries(strategies: ProjectStrategiesV1 | undefined, policies?: SettingsPoliciesV2): StrategyEntryRef[] {
  strategies ??= {};
  const entries: StrategyEntryRef[] = [];
  if (policies?.featureAutoFix?.strategy !== undefined) {
    entries.push({ field: 'payload.policies.featureAutoFix.strategy', strategy: policies.featureAutoFix.strategy });
  }
  if (strategies.defaultStrategy !== undefined) {
    entries.push({ field: 'payload.strategies.defaultStrategy', strategy: strategies.defaultStrategy });
  }
  for (const key of MODEL_MAP_KEYS) {
    const strategy = strategies.modelMap?.[key];
    if (strategy !== undefined) {
      entries.push({ field: `payload.strategies.modelMap.${key}`, strategy });
    }
  }
  for (const key of PURPOSE_KEYS) {
    const strategy = strategies.purposeStrategies?.[key];
    if (strategy !== undefined) {
      entries.push({ field: `payload.strategies.purposeStrategies.${key}`, strategy });
    }
  }
  for (const key of Object.keys(strategies.agentOverrides ?? {})) {
    const strategy = strategies.agentOverrides?.[key];
    if (strategy !== undefined) {
      entries.push({ field: `payload.strategies.agentOverrides.${key}`, strategy });
    }
  }
  return entries;
}
