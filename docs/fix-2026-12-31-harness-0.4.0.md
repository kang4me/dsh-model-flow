# 修复日志：Harness 0.4.0 流式中途断流续切失效与插件安装故障

- 日期：2026-12-31
- 插件版本：ModelFlow v0.0.6（本地工作区未提交状态）
- 宿主环境：DeepSeek Harness Desktop `0.4.0-rc.2`（Node `24.22.3`、Cordis `4.3.0`、`dsh-llm 0.4.0-rc.2`）
- Git 状态：仅保留本地未提交改动，未 commit、未 push GitHub

---

## 一、流式输出中途失败后无法切换下一个模型

### 现象与影响

插件挂载成功、常规失败切换正常，但在**已输出部分内容之后**发生断流、空闲超时或上游报错时，任务不会切到下一个候选继续生成，而是以错误结束当前轮次。

### 根因

1. ModelFlow 在 `src/index.ts` 监听 `agent/request-error` 事件来处理流式已输出后的跨模型重入（`ROUTER_FAILOVER`）。
2. 根据 Harness 自带官方升级指南 `docs/upgrade-guide/v0.3.0-rc.4/agent-request-finish-event/guide.zh.md`：
   - `agent/request-error` 在 `0.3.0-rc.4` 已被移除，替换为 waterfall 事件 `agent/request-finish`；旧事件监听器在新版**永远不会被调用**。
   - payload 中 `provider` 字段移至 `config.provider`（`LlmCallConfig`），`failure` 改为 `reason: FinishReason`（失败时 `reason.kind` 为 `error` 或 `aborted`，`reason.failure` 才存在）。
   - 动作类型 `RequestFinishAction` 为 `{ kind: 'retry'; beforeResend?: () => Promise<void> } | undefined`；未处理的情况应返回 `next()`。
3. 核对 `dsh-agent-loop/src/agent.ts` 源码确认：
   - 每次尝试结束后都会派发 `agent/request-finish`，其中 `payload.signal` 为整个 turn 的 `AbortSignal`。
   - 收到 `{ kind: 'retry' }` 时，失败尝试按 `assistant/attempt` 落盘，循环在 `while (true)` 内**复用同一个 `signal`** 重新 `prepareCall` 并重发请求。因此 ModelFlow 原有 `WeakMap<AbortSignal, ...>`（保存 `tried`、`trace`、`next`）的续切机制无需改动即可继续工作。
4. 测试盲区：`npm test` 原先 105 项全绿，但测试直接调用 `router.canRetry(signal)` 与消费 stream，没有走宿主事件派发；`Host` 接口手写了旧事件名，TypeScript 也无法拦截宿主事件移除。

### 修改内容

- `src/index.ts`：
  - `Host.on` 类型改为 `'agent/request-finish'`，info 结构为 `{ config: { provider }, reason: { kind, failure? }, signal }`。
  - 监听器逻辑：
    1. `reason.kind !== 'error' && reason.kind !== 'aborted'` → 直接 `next()`（成功或达到 token 上限绝不重发）；
    2. 非 `config.provider === 'dsh-model-flow'` 或非 `ROUTER_FAILOVER` → `next()`；
    3. `signal.aborted` 或 `!router.canRetry(signal)`（无待续切状态）→ `next()`；
    4. 全部满足才返回 `{ kind: 'retry' }`。
- 同时补充后端 HTTP 路由的异常日志：非 `InputError`/`SyntaxError` 的意外异常在返回脱敏 500 前调用 `console.error('[dsh-model-flow] 接口处理异常:', error)` 输出服务端堆栈。
- 全量复查追加修复（`src/Panel.tsx`）：`GroupName` 的 `locked` 由 `!!draft && !!group.id` 改为 `!!draft`，防止新建组草稿（`id` 为空）在编辑未保存时被组名下拉切换静默丢弃。修复后已重新执行 `npm run build` 并确认 108/108 测试通过。

### 新增验证（`test/requestFinish.test.ts`，3 条）

测试通过真实 `Context` 加载 `src/index.ts` 的 `apply()`，用 `ctx.waterfall('agent/request-finish', ...)` 驱动完整的模拟宿主循环：

1. **正向全链路**：A 输出「A 的半截输出」后 503 → 返回 `ROUTER_FAILOVER` → `request-finish` 返回 `{ kind: 'retry' }` → 同一 `signal` 重入后 B 返回 404 在内部循环跳过 → C 返回完整回复并成功结束。断言上游调用顺序严格为 `['A', 'B', 'C']`，A 未重复调用，最终只输出 C 的完整结果。
2. **负向不误重试**：已建立待续切状态后主动 `controller.abort()` 的 turn 信号、正常 `{ kind: 'stop' }` 成功结果、其他厂商 provider 的同名 `ROUTER_FAILOVER`、非 `ROUTER_FAILOVER` 错误码，全部返回 `next()` 结果而不重发。
3. **异常日志与脱敏**：模拟宿主内部抛出含敏感串的异常，验证 HTTP 返回 500 且响应体不含敏感细节，`console.error` 被准确调用一次。

验证结果：
- `npm run build`（含 `tsc --noEmit`）：通过。
- `npm test`：**108/108 通过**。
- 构建产物 `dist/index.js` 已重新生成，包含 `agent/request-finish` 监听且不再引用 `agent/request-error`。

---

## 二、附带记录：安装报 `MODULE_NOT_FOUND` 的环境根因（同日早些时候已处理）

- 报错缺失文件为 `D:\Program Files\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs`，与 ModelFlow 代码无关；`dsh-context` 等其他插件当时也同样安装失败。
- 原因是升级到 `0.4.0-rc.2` 后 `resources\runtime` 被清空，而运行中的 host 仍持有旧参数路径。
- 已从官方 `0.4.0-rc.2` 包中提取 `resources/runtime` 补回原位（未执行安装器），恢复 `node` / `pnpm` 可执行性；本地 ModelFlow v0.0.6 已通过 profile `link:` 依赖加入 `dsh.profile.bundles`。

---

## 三、生效方式与已知遗留

- 本地 profile 通过符号链接指向 `D:\Projects\vue\dsh-model-flow`，`dist` 已更新到磁盘；**正在运行的 Harness 进程需重启一次才能加载新的 `dist/index.js` 事件监听器**。
- 已知未改动项（按此前约定暂不扩展）：
  - 同 profile 的 `dsh-infinite-gen-n`（`lib/host-patch/continue-retry.js:328`）和 `dsh-purge`（`lib/continue-retry.js:338`）仍监听已移除的 `agent/request-error`，其自身的错误自动续跑在 0.4.0 下不会触发。
  - `devDependencies` 中 `@deepseek-ai/dsh-llm`（`0.3.0-rc.2`）与 `cordis`（`~4.2.1`）暂未升级，留待后续单独对齐。
  - 跨组共用同一模型时，第 6 次失败的「重复最后一档 / 自动暂停」取决于失败发生所在组的设置（状态全局共享）。
