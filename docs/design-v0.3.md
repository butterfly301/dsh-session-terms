# 术语库技术改造设计方案（v0.3）

本方案基于 `dsh-session-terms` v0.2.2 现有代码架构（`index.js`、`src/*.mjs`、`src/client/*.mjs`、`locale/*.json`、`validation/*`），给出支持「全局 / 项目 / 会话」三层术语库、DSH 左侧栏管理面板以及三档 Agent 读写权限与跨项目搬迁的完整技术改造设计。

---

## 1. 总体架构与实施前宿主探针（Phase 0）

v0.2.2 已具备清晰的 Host/Client 分层与无宿主依赖的纯逻辑核心（`terms.mjs`、`identity.mjs`、`matching.mjs`、`color.mjs`）。v0.3 延续这一边界，将所有 DSH 宿主适配收口在 `index.js` 与 `src/client/plugin.mjs` / `host.mjs`。

### 1.1 实施前需验证的 3 项 DSH 宿主接口探针

在进入核心编码前，先在 `validation/` 中新增探针脚本，针对目标 DSH 版本（`>=0.2.2-rc.1 <0.3.0-0`）确认以下事实：

| 探针目标 | 验证内容 | 确定后的降级/兜底方案 |
| --- | --- | --- |
| **工作区（项目）服务** | 1) 如何从 `agent` / `session` 读取当前所属工作区唯一标识（优先稳定 `workspaceId`，其次规范化根路径）；2) 如何列出当前全部工作区及显示名；3) 是否有工作区删除事件。 | 若无删除事件，则在 Host 启动、左侧栏打开及权限/列表查询时，在**成功获取非空/有效工作区列表**后执行安全差集清理。 |
| **左侧栏与整页路由槽位** | DSH 左侧栏顶部导航区（与「插件 / MCP 管理 / 自动化任务」并列）的槽位名，以及右侧主区域整页路由注册方式。 | 若宿主支持整页视图则注册独立页面；若仅支持左侧栏按钮动作，则点击打开全功能管理弹窗。 |
| **工具审批与宿主「完全权限」** | `defineTool` 声明的审批标记在 DSH 宿主「完全权限」模式下是否会被自动跳过。 | 若会被自动跳过或不支持动态切审批，则统一由插件内置的「挂起审批 Promise + 客户端审批卡片」严格兜底，确保 Q37 绝不被绕过。 |

---

## 2. 存储域无损升级与数据模型

### 2.1 `storageDomain` v2 Schema（`index.js`）

保留原 `DOMAIN_NAME = 'session_terms'` 与 `sessions` 表结构，将 `version` 升至 `2` 并新增三张表：

```js
const termSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  note: z.string(),
  color: z.string().length(TERM_COLOR_LENGTH).regex(TERM_COLOR_PATTERN).nullable().optional(),
  version: z.number().int().positive(),
  order: z.number().int().nonnegative(),
});

const librarySchema = z.object({
  revision: z.number().int().nonnegative(),
  terms: z.array(termSchema),
});

const permissionLevelSchema = z.enum(['deny', 'ask', 'allow']);

export const termsDomain = defineDomain({
  name: DOMAIN_NAME,
  version: 2,
  layout: 'per-record',
  tables: {
    // 保留 v1 完整结构，确保老用户会话术语无损读取
    sessions: domainTable(
      librarySchema.extend({
        expanded: z.boolean(),
      }),
    ),
    // 全局术语库（固定单记录 key: 'global:default'）
    globals: domainTable(librarySchema),
    // 项目术语库（key: 'project:<workspaceId>'）
    projects: domainTable(librarySchema),
    // 权限配置（项目 key: 'project:<workspaceId>'；无项目会话 key: 'lineage:<hash>' 或 'session:<id>'）
    settings: domainTable(
      z.object({
        revision: z.number().int().nonnegative(),
        agentPermission: permissionLevelSchema,
      }),
    ),
  },
});
```

### 2.2 首条消息前会话数据自动迁移（`src/identity.mjs` + `src/terms.mjs`）

v0.2.2 中，首条消息发出前 `identity.keyFor(sessionId)` 返回 `session:<sessionId>`，发出后返回 `lineage:<hash>`，两者之间没有数据搬运。v0.3 需支持发首条消息前新建会话词条和修改无项目会话权限，因此在 `identity` 解析出 `lineage:<hash>` 且首次确认时执行一次幂等迁移：

1. 检查 `sessions` 表中是否存在 `session:<sessionId>` 记录且非空：
   - 若 `lineage:<hash>` 尚无记录：直接复制写入 `lineage:<hash>` 并删除 `session:<sessionId>`；
   - 若 `lineage:<hash>` 已有记录（极罕见竞态）：按名称去重合并（保留已有词条，追加未冲突词条）后删除旧 key。
2. 对 `settings` 表中的 `session:<sessionId>` 权限记录执行同样的单次迁移（仅当该会话无所属项目时存在）。
3. 整个迁移过程通过仓库串行队列加锁执行，确保不丢失首条消息前编辑的任何数据。

### 2.3 多库仓库与跨层原子操作（`src/repository.mjs`）

将原 `createTermsRepository` 升级为多表协同仓库 `createScopedTermsRepository({ sessions, globals, projects, settings })`：

- **统一串行与防死锁**：单库写操作沿用按 `table:key` 串行队列；跨层迁移（`move`）涉及源库与目标库两张表，按固定锁序 `global → project → session` 获取队列，杜绝并发死锁。
- **跨层迁移逻辑（`move`）**：
  1. 校验源词条存在及 `expectedVersion`（若传入）；
  2. 校验目标库中不存在同 `name` 词条，若冲突直接抛出 `TermsError('duplicate-name')`，源库不做任何改动；
  3. 写入目标库（保留 `id`、`version + 1`，追加至目标库末尾，更新 `order`），再从源库移除并递增两边 `revision`。
- **工作区自动清理（`pruneDeletedProjects(activeWorkspaceIds)`）**：
  - 仅在 `activeWorkspaceIds` 为成功获取的有效 `Set` 时调用；
  - 遍历 `projects` 表与 `settings` 表中以 `project:` 为前缀的记录，删除不在 `activeWorkspaceIds` 中的条目；
  - 若宿主的 `storageDomain` 表支持 `delete` / `keys()` 直接清理，否则写入空状态并维护索引表跟踪已创建项目 key。

---

## 3. 三层合并解析与上下文去重

### 3.1 合并视图算法（`src/terms.mjs`）

新增纯函数 `resolveScopedTerms({ sessionTerms, projectTerms, globalTerms })`，返回结构化的三层视图供上下文注入、工具查询、术语栏与管理面板共用：

```js
// 返回结构
{
  // 按优先级 session > project > global 去重后的生效列表
  // 顺序按「会话 → 项目 → 全局」分段，同层保持原有 order
  effective: [
    { ...term, scope: 'session' | 'project' | 'global' },
  ],
  // 用于展开态术语栏的分层换行渲染（空数组表示该层无生效词条）
  groups: {
    session: [...],
    project: [...],
    global: [...],
  },
  // 用于管理面板「全部」与单层页的完整列表，含被覆盖元信息
  all: [
    { ...term, scope: '...', shadowedBy: null | 'session' | 'project' },
  ],
}
```

### 3.2 模型上下文去重适配（`src/context.mjs`）

- 将 `installContextGate(agent, getTerms)` 的数据源替换为 `getEffectiveTerms()`（即 `resolveScopedTerms(...).effective`）。
- **覆盖与恢复自动重注入**：
  - 现有 `hasTerm(messages, term)` 按 `term.id` 与 `(name, note)` 比对最近一次注入或工具返回；
  - 当会话级新建覆盖词条（新 `id`）或删除会话级词条使底层词条（原 `id`）重新成为 `effective` 时，只要有效上下文中最近一次针对该词条的记录缺失或内容不一致，下一轮命中即自动注入最新生效定义。
- **识别新增写入工具结果**：
  - 扩展 `hasTerm` 中的工具调用白名单，除 `session_terms_lookup` 外，将 `session_terms_create` 和 `session_terms_update` 的成功返回 JSON 条目也纳入有效上下文识别，避免 AI 刚写入一条术语、下一轮立刻又被插件冗余注入。

---

## 4. Host 命令协议、Agent 工具与审批机制

### 4.1 扩展 `session-terms` 命令协议（`index.js`）

保持向后兼容（未传 `scope` 时默认 `session`），扩展 `action` 枚举与载荷：

- **读操作**：
  - `get`：返回当前会话的聚合快照 `{ revision, expanded, permission, projectId, all, session, project, global, pendingApprovals }`。词条只在 `all` 中出现一次，`effective`、三层分组与各层词条列表由客户端从 `all` 推导；各层只带 `revision`；
  - `listWorkspaces`：返回 DSH 当前全部工作区列表及其术语数量与权限配置（供左侧栏使用）；
  - `getWorkspace`：读取指定 `projectId` 的术语库与权限（供左侧栏切换项目使用）。
- **写操作**：
  - `create` / `update` / `delete` / `deleteMany` / `restore` / `clear` / `reorder`：均支持 `scope: 'session' | 'project' | 'global'` 及可选 `projectId`（左侧栏操作指定项目时传入）；
  - `move`：跨层迁移 `{ fromScope, fromProjectId?, toScope, toProjectId?, id, expectedVersion?, name, note, color }`；
  - `setExpanded`：仅作用于当前会话 `sessions` 表；
  - 客户端可在任意命令上附带 `locale`，宿主据此本地化工具返回文案；
  - `setPermission`：更新当前项目（或无项目会话、或左侧栏指定项目）的 `agentPermission: 'deny' | 'ask' | 'allow'`；
  - `resolveApproval`：客户端提交插件审批卡片的结果 `{ approvalId, decision: 'approve' | 'reject', selectedIndexes?, reason? }`。

### 4.2 动态工具暴露与子代理隔离（`src/tools.mjs`）

每个 `agent` 实例在 `attach(agent)` 时维护两类注册句柄：

1. **常驻只读工具 `session_terms_lookup`**（主 Agent 与子代理均注册）：
   - 参数：
     - `query?: string`（按空白切词，逐词模糊匹配名称与备注）；
     - `names?: string[]`（精确匹配名称列表）；
     - `scope?: 'effective' | 'all' | 'session' | 'project' | 'global'`（默认 `'effective'`）；
     - `project?: string`（指定其他工作区 ID 或名称进行跨项目只读查询）；
     - `listProjects?: boolean`（为 `true` 时返回当前所有工作区列表及词条数）；
     - `detail?: boolean`（为 `true` 时返回逐行 JSON，默认简要文本）；
     - `limit?: number`（默认 20，超出部分汇总为一行）。
   - 返回：默认简要档每条一行「名称: 备注」，备注内换行压成 ` / `、超长截断；`detail: true` 时改为逐行 JSON，字段为 `name`、`note`、`scope`，`color` 非空才出现，`shadowedBy` 被覆盖才出现；`id`、`version`、`order` 不进入 AI 面。无匹配时返回本地化提示。
2. **动态写入工具组**（仅主 Agent 注册；若检测为子代理则永不注册）：
   - 当当前项目/会话权限为 `'deny'` 时，**卸载/不注册**写入工具，且 `session-terms:guidance` 使用只读版提示词；
   - 当权限切换为 `'ask'` 或 `'allow'` 时，**即时动态注册**以下 3 个工具，并刷新 `session-terms:guidance` 为可写版提示词（引导以用户指令为主、允许主动新增/更新、不主动删除、禁止绕过工具直接读写文件）：
     - `session_terms_create`：`{ scope: 'session' | 'project' | 'global', items: [{ name, note?, color? }] }`（亦兼容单条平铺字段 `name`/`note`/`color`，内部统一归一化为数组；自动跳过目标层已存在同名项，返回创建项的简要行与跳过的 JSON 行；其他层已有同名项时追加 `overrode` 行说明覆盖关系）。
     - `session_terms_update`：`{ scope, id?, name?, newName?, note?, color?, targetScope? }`（未传 `color` 保留原色，`null` 恢复默认色；`targetScope` 非空且与 `scope` 不同时走原子 `move`）。
     - `session_terms_delete`：`{ scope, id?, name? }`。
   - **写入边界校验**：若无关联工作区却传入 `scope: 'project'` 或 `targetScope: 'project'`，直接返回结构化错误提示改用 `session` 或 `global`。

### 4.3 严格审批机制（`src/approval.mjs`）

为严格满足 Q9、Q25、Q31、Q37、Q43：

1. 执行写入工具前实时读取当前最新 `agentPermission`（防止并发修改权限后使用过期状态）：
   - `'deny'`：直接返回无权限错误；
   - `'allow'`：直接执行写入并推送刷新事件；
   - `'ask'`：进入审批拦截器。
2. **宿主审批 vs 插件审批卡片**：
   - 若 Phase 0 探针证实宿主原生审批能支持「批量逐项勾选」「变更前后对比」「不受宿主完全权限自动放行」，则走宿主原生审批；
   - 否则（或针对 `session_terms_create` 批量勾选卡片）走**插件内置审批队列**：
     - Host 创建带唯一 `approvalId` 的待审批条目（含 `action`, `scope`, `projectName?`, `impactWarning?`, `items` 及修改前的 `before` 快照），挂起工具 `execute()` 的 Promise（绑定 `exec.signal`，用户点停止时自动取消）；
     - Host 通过会话同步机制通知客户端展示审批卡片；
     - 用户点击「同意」（批量时按勾选子集过滤）或「拒绝」（可选 `reason`）后，客户端调用 `resolveApproval` 命令唤醒挂起 Promise；
     - 同意则执行仓库写入并返回结果，拒绝则返回“用户已拒绝该操作（原因：…）”。

### 4.4 Agent 写入后的实时推送与刷新

- Host 在任意写操作（含 Agent 写入、跨会话/左侧栏写入、权限变更）完成后，递增全局/项目版本号并向受影响的活跃会话广播轻量变更通知（或通过客户端订阅的 Host 事件通道触发）；
- 客户端 `registry` 收到通知后自动调用 `refreshActive()`，实现术语栏、权限徽标与正文着色零延迟同步，无需等待切回窗口。

---

## 5. 客户端架构与 UI 改造（`src/client/`）

### 5.1 多作用域状态管理（`src/client/state.mjs`）

- 将原先按 `sessionId` 单一缓存的 Store 改造为分层 Store：
  - 维护 `globalCache`、`projectCaches (Map<projectId, Cache>)`、`sessionCaches (Map<sessionId, Cache>)` 与 `pendingApprovals`；
  - 某个会话或左侧栏修改了 `global` 或某 `project` 数据后，直接更新对应共享缓存并通知所有依赖该缓存的订阅组件重新渲染；
  - 8 秒撤销状态 `undo` 记录 `{ scope, projectId?, term, index }`，确保三层单条删除均能准确恢复到原层原位。

### 5.2 模块改动清单

| 模块 | 改造内容 |
| --- | --- |
| `src/client/plugin.mjs` | 1) 注册左侧栏「术语库」导航槽位与右侧整页管理视图（或弹窗降级）；2) 订阅 Host 变更与审批通知；3) 取消首条消息前隐藏术语栏的门禁。 |
| `src/client/dock.mjs` | 1) 移除 `StartedTermsDock` 的 `started` 隐藏条件，空白新会话直接挂载 `TermsDock`；2) 头部右侧增加轻量权限状态徽标与三档快捷切换弹层；3) 展开态按 `groups.session` / `groups.project` / `groups.global` 分组换行渲染，每组上方左对齐显示极淡分组小字（空组不渲染）；4) 词条、悬停浮层与右键详情保持不显示来源层级；5) 拖拽仅允许 `dragged.scope === target.scope`；6) 挂载待审批卡片容器（若采用插件内审批）。 |
| `src/client/editor.mjs` | 1) 增加「作用域」选择器（会话内支持会话/项目/全局；左侧栏支持全局+全部工作区）；2) 选中底层已有同名文字收录时默认目标为 `session`，显示提示条并提供“编辑原词条”跳转按钮；3) 跨层迁移保存前与 Host 侧双重校验目标层同名冲突并阻止覆盖。 |
| `src/client/manager.mjs` | 1) 顶部增加权限三档切换器与「全部 / 会话 / 项目 / 全局」四标签页；2) 「全部」页展示 `all` 列表，每行显示来源标识与「已被覆盖」标签；3) 单层页支持层内排序、多选批量删除和清空，全局/项目批量删与清空确认框附带跨会话影响提示。 |
| `src/client/sidebar.mjs`（新增） | 左侧栏整页/弹窗管理视图：左侧为「全局」+ DSH 全部工作区列表，右侧复用管理列表、搜索、排序、编辑弹窗与该工作区独立的 Agent 权限配置。 |
| `src/client/approval.mjs`（新增） | 插件内审批卡片组件：展示操作类型、目标层级、影响范围提示、修改前后备注/颜色对比；批量 `create` 展示可勾选列表；提供同意、拒绝与可选拒绝理由输入框。 |
| `src/client/highlight.mjs` | 输入从 `data.terms` 切换为 `resolved.effective`，无需改动底层 Highlight API 逻辑即可自动支持三层着色与覆盖恢复。 |
| `src/client/styles.css` | 新增展开态分组小字（左对齐、极淡中性色）、权限徽标与弹层、管理面板标签页、「已被覆盖」徽标、左侧栏双栏布局及审批卡片样式。 |

---

## 6. 国际化与构建

- `locale/zh.json` 与 `locale/en.json` 同步更新：
  - `meta.title` 更新为「术语库」/「Terms」；
  - 新增三层名称、展开态分组小字、权限三档名称与说明、审批卡片文案（含跨会话影响提示、拒绝理由占位符）、左侧栏导航名称、跨层覆盖提示、跨层迁移冲突错误码与新增工具描述。
- 运行 `npm run build` 自动通过 `scripts/build.mjs` 校验中英文键与占位符完全一致，并打包输出 `client.js`。

---

## 7. 分阶段实施路线与测试计划

### 7.1 实施顺序

1. **Phase 0（宿主探针）**：编写并运行工作区服务、左侧栏槽位、工具审批行为探针，固化宿主适配接口。
2. **Phase 1（数据与核心逻辑）**：升级 `storageDomain` v2，实现 `repository.mjs`、首条消息前迁移、工作区自动清理、`resolveScopedTerms` 与 `context.mjs` 去重适配。
3. **Phase 2（Agent 工具与审批）**：扩展 `session_terms_lookup` 跨项目查询，实现动态暴露的 `create` / `update` / `delete`、子代理只读隔离、严格审批守卫与实时刷新广播。
4. **Phase 3（客户端 UI 与左侧栏）**：改造 `state.mjs`、`dock.mjs`、`editor.mjs`、`manager.mjs`，新增 `sidebar.mjs` 与 `approval.mjs`，补齐双语资源与样式。
5. **Phase 4（集成回归）**：补全单元与宿主集成测试，执行 `npm test` 与 `npm run format:check`。

### 7.2 测试验证矩阵（`validation/`）

- `validation/terms-scopes.test.mjs`：三层合并覆盖、删除恢复、跨层迁移防冲突、固定锁序并发、首条消息前数据向 `lineageKey` 迁移、已删除工作区安全清理（含读取失败保护）。
- `validation/agent-permissions.test.mjs`：三档权限切换、动态工具注册/卸载、子代理强制只读、宿主「完全权限」下严格拦截审批、跨项目只读查询、批量 `create` 跳过重复与部分勾选同意、拒绝理由回传、`AbortSignal` 中断清理。
- `validation/context-gate-scopes.test.mjs`：高层覆盖触发重注入、删除高层后底层恢复重注入、`create`/`update` 工具结果参与上下文去重。
- `validation/ui-scopes.test.mjs`：新会话即时渲染术语栏、展开态分层换行与分组小字、悬停无来源文字、同层拖拽限制、收录底层同名跳转、管理弹窗四标签页与「已被覆盖」标记、左侧栏管理与跨项目迁移、8 秒三层撤销。
- 宿主集成脚本回归：`run-context-gate.cjs`、`run-host.cjs`、`runtime-compatibility.cjs`、`command-visibility.cjs`、`selection-slot-feasibility.cjs`、`client-injection.cjs`。
