# Planner 测试登记

候选提交仍只声明测试意图和相对测试路径，不接受模型生成的命令。
批准候选时，Core 在同一事务中完成实际 Task ID 映射、可信检查登记、Task/Feature 检查绑定及检查政策摘要审批。

- `new_test` 复用项目已确认的绝对 Node 路径和 `scoped-check.js` 执行器，生成确定性检查键。测试文件允许尚不存在，由编码 Task 按 TDD 创建；本步骤不创建占位测试。
- `reuse` 只绑定已确认且适用于当前 Task/Feature 的必需检查。
- `static_review` 仍需已有显式检查绑定，不伪造自动通过。
- 缺少受信执行器、引用无效或生成检查键冲突时，在计划写入前返回明确原因及对应 `taskVerification` 字段。
- 检查命令不会因为候选提供的路径而增加 shell、下载步骤或项目全量检查。其他 Feature 的检查及已有 `fullFallback` 保持原义。
- 重复 commandId 回放原回执；检查政策和计划审批共享事务，登记不会使刚批准的计划立即因检查摘要变更失效。

## 已批准历史计划

已批准的历史候选不会被后台静默改写。可使用维护入口，通过 HostClient 预览并补登记：

```sh
node scripts/register-planning-tests.mjs \
  --project PROJECT_ID --feature FEATURE_ID --candidate CANDIDATE_ID \
  --data-root DATA_ROOT --yaml /absolute/path/shiploop.yaml
```

确认输出后追加 `--apply`。脚本需要先执行 `npm run build`。
它核对项目归属、候选状态、实际 Task 映射、全部 Task 未开始和无编码 Run 历史，使用设置 revision/CAS 写入，再通过正式计划审批接口绑定新检查政策。
YAML 只追加缺少的检查和当前 Feature 绑定，保留其他设置；写入前检查文件未被并发修改并以原子替换保存。
这两个正式命令不是跨请求事务；若登记完成而审批失败，输出的阶段和 commandId 应用于核对回执，不能据此启动执行。
脚本不启动模型、不修改原始候选、不直接读写 SQLite。已有执行历史需单独核对，不能套用该历史补登记入口。
