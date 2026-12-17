# 术语库实现说明

## 宿主接入

插件以独立 bundle 安装。支持的 DSH 版本以 [package.json](../package.json) 中的 `engines.dsh` 为准。客户端清单使用带 `@deepseek-ai/` 前缀的模块标识声明加载依赖。

输入区使用 `conversation.input.dock` 槽位，`order` 为 30。术语栏占据输入卡片前的一行布局空间，首条消息前同样显示。其他插件替换默认输入区时可能影响该槽位显示。

文字选择入口使用 `conversation.chat.text-interaction` 的 `quote` key，以 `priority: -100` 注册引用和收录按钮。引用调用宿主 `inputActions.insertQuote`；收录请求保存在会话状态中，由术语栏挂载编辑窗口。注销时恢复宿主引用入口。

左侧栏入口注册到 `sidebar.panellist`，条目标识同时作为 `main` 槽位的 keyed 入口，因此点击导航行与打开整页视图寻址同一个面板。整页视图复用管理列表、搜索、排序、编辑与权限切换。

客户端通过 `remote.commands.execute` 调用 `session-terms` 命令。命令记录由显示过滤器隐藏，过滤器跟踪宿主定义的注册、移除和重新挂载。Host 向 AI 注册 `session_terms_lookup`，并按权限动态注册三个写入工具。

## 工作区与权限来源

`ctx.workspaceRegistry.list()` 同步返回全部工作区，含标识、标题与目录，以及各工作区的会话投影。会话到工作区的映射没有专用反查方法，按 `sessionIds` 在内存中扫描，不产生持久化读取。

权限跟随项目。工作区在场时读取并写入 `project:<workspaceId>` 的权限记录；会话自身权限记录始终保留，离开工作区后回落到该记录，从未设置时回落到默认的不给权限。

子代理按会话头的 `origin: 'subagent'` 判定。`parentSession` 也会出现在普通分叉上，不能单独作为判据。

## 存储与数据模型

存储域 v3 兼容 v1、v2，保留原有记录结构。`sessions` 保存词条与展开状态，按对话谱系键寻址。`globals` 固定单条记录，`projects` 按 `project:<workspaceId>` 寻址，`settings` 保存三档权限。新增的 `moves` 表只在跨库移动期间保存操作 ID、源和目标记录键、修订号、词条 ID 以及目标库此前是否存在，不保存词条正文。升级前建议备份数据，旧版插件可能无法打开 v3 存储域。

逻辑键以 base64url 编码后落盘，与旧记录一致。插件前后端随同一版本发布。修改命令协议时，同时更新发送端、接收端和测试样例。存储格式的兼容性单独维护。

## 模块

| 模块 | 职责 |
| --- | --- |
| [index.js](../index.js) | 存储域 v3、启动恢复、Agent 生命周期与工具权限同步 |
| [move-journal.mjs](../src/move-journal.mjs) | 跨库移动的持久化日志、回滚与重启恢复 |
| [command.mjs](../src/command.mjs) | 解析客户端命令、检查会话与项目、返回快照和稳定错误码 |
| [agent-tools.mjs](../src/agent-tools.mjs) | 查询、写入、审批与模型可见的结果 |
| [sessions.mjs](../src/sessions.mjs) | 解析会话与工作区，触发迁移和清理 |
| [snapshot.mjs](../src/snapshot.mjs) | 前后端共用的快照结构、传输格式、校验与展示数据转换 |
| [terms.mjs](../src/terms.mjs) | 词条数据、单库变更、渲染与错误类型 |
| [scopes.mjs](../src/scopes.mjs) | 三层合并：生效列表、分组视图与完整列表 |
| [repository.mjs](../src/repository.mjs) | 多表读写、写入锁、跨层移动与权限检查 |
| [maintenance.mjs](../src/maintenance.mjs) | 临时会话记录迁移、孤立词库和权限清理 |
| [identity.mjs](../src/identity.mjs) | 谱系键：首条用户消息、哈希与解析缓存 |
| [color.mjs](../src/color.mjs) | 前后端共用的颜色格式规则 |
| [context.mjs](../src/context.mjs) | 模型请求中的术语匹配与上下文去重 |
| [approval.mjs](../src/approval.mjs) | 写入挂起队列与审批结果回传 |
| [i18n.mjs](../src/i18n.mjs) | Host 语言资源读取与回退 |
| [src/client.js](../src/client.js) | 浏览器模块入口 |
| [plugin.mjs](../src/client/plugin.mjs) | 客户端装配、槽位注册、刷新与生命周期 |
| [host.mjs](../src/client/host.mjs) | 命令通信与记录显示过滤 |
| [state.mjs](../src/client/state.mjs) | 三层快照缓存、请求互斥、刷新、撤销和闲置释放 |
| [editor.mjs](../src/client/editor.mjs) | 编辑草稿、作用域选择、跨层迁移与冲突恢复 |
| [color-field.mjs](../src/client/color-field.mjs) | 颜色选择与主题默认色显示 |
| [manager.mjs](../src/client/manager.mjs) | 四标签页、搜索、排序、多选、删除与清空确认 |
| [sidebar.mjs](../src/client/sidebar.mjs) | 左侧栏整页视图：全局与工作区列表、词条与权限管理 |
| [dock.mjs](../src/client/dock.mjs) | 术语栏、分层展示、权限徽标、备注浮层与选择入口 |
| [approval.mjs](../src/client/approval.mjs) | 插件审批卡片：对比、批量勾选与拒绝理由 |
| [common.mjs](../src/client/common.mjs) | 按钮、图标、弹窗和状态提示 |
| [interactions.mjs](../src/client/interactions.mjs) | 文字收录、引用、同层拖动和滚轮规则 |
| [styles.css](../src/client/styles.css) | 插件样式与响应式布局 |

## 数据与并发

客户端通过 `get` 获取各层修订号和一份 `all` 列表。列表保留被覆盖的词条，`shadowedBy` 标记覆盖来源。术语栏显示生效词条，管理器能查看完整列表。侧栏单独调用 `getWorkspace` 读取指定项目。

轮询通过 `probe` 比较项目 ID、总修订号和待审批卡片 ID 列表。即使总修订号相同，切换项目或替换审批卡片也会触发重新加载。切换项目时取消旧项目的撤销操作。会话界面发起项目写入时携带 `expectedProjectId`，避免在尚未刷新时写错项目。

管理器和侧边栏在打开清空确认框时记录目标词库及其修订号。确认前目标或版本发生变化时，界面提示冲突，用户需要重新确认。管理器批量删除只处理最初选中的词条 ID，允许在刷新后重试剩余项。

Host 按谱系键保存会话库，同一术语库的写入串行执行。单库写入按 `table:record` 排队；跨层迁移涉及源库与目标库，按 `global → project → session` 固定顺序取队列，避免相反方向的迁移互相等待。

单库变更用 `expectedRevision` 校验词库修订号。编辑和移动用 `expectedVersion` 校验词条版本。跨层移动按 ID 定位原词条，名称仅用于重命名。冲突时刷新数据并保留草稿。原词条已删除时草稿可转为新增。

跨库移动先写日志，再向目标库追加词条，最后从源库移除词条。源库写入成功即提交。写入期间，仓库读取仍返回移动前的内容。提交或回滚完成后删除日志。

若进程中断，插件在注册命令、工具和清理任务前处理未完成日志。只有当源库修订号未变且仍持有词条、目标库修订号恰好增加一次且末项 ID 匹配，才撤销追加。目标库原本不存在时删除新记录。已提交的移动保留。若后续编辑导致修订号不匹配，保留现有数据，避免覆盖新修改。恢复写入失败时保留日志，待存储服务恢复后重启插件重试。

客户端在订阅会话、窗口回到前台、写入完成和管理面板打开时刷新。写入期间的刷新请求合并排队。无订阅者的缓存闲置一分钟后释放，正在进行的请求完成后再释放。

单条删除使用乐观更新，并保留八秒撤销状态，记录作用域与原始位置。批量删除使用一次 Host 写入。确认窗口保存所选标识，显示数量与提交目标均与最新列表取交集。

## 权限与审批

写入工具在执行时读取权限。权限为 `ask` 时，[approval.mjs](../src/approval.mjs) 挂起执行并发布审批卡片。只有发起写入的会话可以查看卡片并通过 `resolveApproval` 提交决定。无效的勾选索引会被拒绝，卡片继续等待审批。写入取得锁后再次核对会话、项目和权限版本。审批期间词条发生变化时，更新、移动和删除会返回冲突。

宿主把完全权限预设与永不审批绑在一起，审批请求在瀑布分发前就返回拒绝，插件无法借宿主弹窗。因此审批卡片是插件自己的门槛，宿主处于完全权限时同样严格拦截。子代理不注册写入工具。

## 工作区与谱系清理

工作区清理读取完整工作区列表，把 `projects` 与 `settings` 中不再存在的 `project:` 记录删除。空列表只在本次进程已见过非空列表后才被信任，避免注册表启动期间误删。宿主删除工作区记录时发出 `domain/changed` 事件，插件据此再次触发清理。

宿主退出时也会触发 `session/disposed`，因此保留谱系词条。仅当会话 ID 同时不在存活和持久化会话集合中，才清理对应的 `session:<id>` 词库与权限记录。会话列表读取失败时跳过删除，在下一次 `get` 时重试。

## 上下文去重

`pre-step` 为本次用户正文匹配生效词条，缺失内容随接受的消息批次进入日志。在带本步 `signal` 且无 `toolSet` 的动态背景刷新中，适配器检查 `deriveMessages`；发现完整备注已被压缩移除时追加术语消息。

去重依据术语名称比较最近一次的完整名称与备注，检查插件消息、有效查询结果，以及新增与更新工具的成功返回。消息 `source` 仅保留 `{ kind: 'session-terms' }`，不附带额外标识字段。提供给模型的词条是紧凑文本：`名称: 备注`（无备注时仅含名称）；查询工具返回含标识、作用域、名称、备注与颜色的 JSON，供去重识别。

请求刷新适配已在 DSH `0.2.2-rc.5` 验证。变量提供器标记预览组装对象，刷新探针排除这些对象，并在卸载或取消后停止追加。宿主尚无公开的原子最终入场事件；`agent.inject()` 面向后续步骤，不能修复当前请求准备期间发生的压缩。因此该适配仍依赖请求准备顺序，升级时需验证压缩、工具结果剪枝、取消、重试和日志重建。

## 语言资源与构建

语言资源位于 `locale`，每个 BCP 47 语言标识对应一份 JSON，包含 `meta`、`ui`、`errors` 和 `host`。新增语言时复制已有资源并翻译全部字段，目标语言需由 DSH 的客户端语言设置支持。

界面跟随 DSH 客户端语言。`locale/config.json` 的 `defaultLocale` 指定 Host 默认语言，资源按 BCP 47 层级回退。

执行构建：

```bash
npm run build
```

[构建脚本](../scripts/build.mjs)发现语言资源，校验翻译键与占位符，再由 esbuild 将客户端 ESM、语言数据和 CSS 打包为根目录的 [client.js](../client.js)。修改界面时编辑源码，运行时 React 由宿主提供。

npm 的 `prepack` 自动执行构建。[package.json](../package.json) 的 `files` 用 `src/*.mjs` 收录顶层模块。浏览器组件放在 `src/client/`，由构建脚本打包到根目录的 `client.js`。新增子目录时检查 `npm pack --dry-run` 输出。

## 测试

在源码仓库中执行：

```bash
npm ci --legacy-peer-deps
npm run typecheck
npm test
npm run format:check
```

[CI](../.github/workflows/ci.yml) 使用 Node.js 24。`npm run typecheck` 先检查入口、全部手写 JavaScript 源码、构建脚本和测试，再对作用域、快照、颜色、文本匹配和移动日志执行严格检查。配置见 [tsconfig.json](../tsconfig.json) 和 [tsconfig.strict.json](../tsconfig.strict.json)。[宿主声明](../types/host.d.ts) 只描述插件使用的接口，实际宿主行为仍需集成验证。修改浏览器代码后需同步提交重新生成的 `client.js`。

普通测试覆盖三层合并与覆盖恢复、跨层迁移防冲突、固定锁序并发、首条消息前迁移、工作区与降级清理、权限三档、动态工具注册、审批同意与拒绝、子代理隔离、上下文去重、语言资源和 Host 协议。编辑器、管理窗口、权限徽标与选择入口通过 React 和 jsdom 挂载验证。jsdom 中的 popover 方法由测试模拟，遮罩、布局、滚轮手势与焦点需在浏览器中验证。

宿主集成测试使用 Electron 的 Node 模式运行 [run-context-gate.cjs](../validation/run-context-gate.cjs) 和 [run-host.cjs](../validation/run-host.cjs)。脚本通过 `DSH_VERIFY_MODULES` 接收 DSH 安装内的 `@deepseek-ai` 模块目录，默认路径见脚本开头。

[版本兼容检查](../validation/runtime-compatibility.cjs)调用宿主实际的插件兼容性判断函数。[命令显示探针](../validation/command-visibility.cjs)运行宿主注册表、会话组装器和 Chat 投影，验证历史同步记录、重复读取、分页和插件重载的隐藏行为。[选择槽位探针](../validation/selection-slot-feasibility.cjs)与[客户端注入探针](../validation/client-injection.cjs)验证实际槽位、服务撤回和重新激活。探针依赖安装包中的源码或模块，升级 DSH 时需复核。

## 宿主接口边界

展开栏以浏览器视口高度的 20% 与 160 像素的较小值为上限。文字选择接口缺少代码块身份，收录入口依靠所选文本。宿主不提供永久删除会话，谱系数据清理由用户操作。完整替换默认输入区的插件可能影响术语栏显示。
