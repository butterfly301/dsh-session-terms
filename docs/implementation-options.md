# 术语库实现说明

## 宿主接入

插件以独立 bundle 安装，声明兼容 DSH `>=0.2.2-rc.5 <0.3.0-0`，集成检查使用 `0.2.2-rc.5`。客户端清单使用带 `@deepseek-ai/` 前缀的模块标识声明加载依赖。

输入区使用 `conversation.input.dock` 槽位，`order` 为 30。术语栏占据输入卡片前的一行布局空间，首条消息前同样显示。其他插件替换默认输入区时可能影响该槽位显示。

文字选择入口使用 `conversation.chat.text-interaction` 的 `quote` key，以 `priority: -100` 注册引用和收录按钮。引用调用宿主 `inputActions.insertQuote`；收录请求保存在会话状态中，由术语栏挂载编辑窗口。注销时恢复宿主引用入口。

左侧栏入口注册到 `sidebar.panellist`，条目标识同时作为 `main` 槽位的 keyed 入口，因此点击导航行与打开整页视图寻址同一个面板。整页视图复用管理列表、搜索、排序、编辑与权限切换。

客户端通过 `remote.commands.execute` 调用 `session-terms` 命令。命令记录由显示过滤器隐藏，过滤器跟踪宿主定义的注册、移除和重新挂载。Host 向 AI 注册 `session_terms_lookup`，并按权限动态注册三个写入工具。

## 工作区与权限来源

`ctx.workspaceRegistry.list()` 同步返回全部工作区，含标识、标题与目录，以及各工作区的会话投影。会话到工作区的映射没有专用反查方法，按 `sessionIds` 在内存中扫描，不产生持久化读取。

权限跟随项目。工作区在场时读取并写入 `project:<workspaceId>` 的权限记录；会话自身权限记录始终保留，离开工作区后回落到该记录，从未设置时回落到默认的不给权限。

子代理按会话头的 `origin: 'subagent'` 判定。`parentSession` 也会出现在普通分叉上，不能单独作为判据。

## 存储与数据模型

`storageDomain` 从版本 1 升到版本 2，并用 `compatibleVersions: [1]` 读取旧记录。保留 `sessions` 表结构，新增 `globals`、`projects` 与 `settings` 三张表。`sessions` 保存词条与展开状态，按对话谱系键寻址；`globals` 固定单条记录；`projects` 按 `project:<workspaceId>` 寻址；`settings` 保存三档权限。

逻辑键以 base64url 编码后落盘，与旧记录一致。词条域、命令与查询工具的注册在 [index.js](../index.js)。

## 模块

| 模块 | 职责 |
| --- | --- |
| [index.js](../index.js) | 存储域 v2、命令协议、工具注册、权限同步、工作区与谱系清理 |
| [terms.mjs](../src/terms.mjs) | 词条数据、单库变更、渲染与错误类型 |
| [scopes.mjs](../src/scopes.mjs) | 三层合并：生效列表、分组视图与完整列表 |
| [repository.mjs](../src/repository.mjs) | 多表仓库、固定锁序的跨层迁移、权限读写、迁移与清理 |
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

Host 按谱系键保存会话库，同一术语库的写入串行执行。单库写入按 `table:record` 排队；跨层迁移涉及源库与目标库，按 `global → project → session` 固定顺序取队列，避免相反方向的迁移互相等待。

`expectedRevision` 校验目标库的修订号；编辑携带的 `expectedVersion` 固定为打开词条时的版本。冲突时刷新数据，保留未保存草稿，由用户载入最新内容后继续编辑。原词条已删除时草稿可转为新增。

客户端在订阅会话、窗口回到前台、写入完成和管理面板打开时刷新。写入期间的刷新请求合并排队。无订阅者的缓存闲置一分钟后释放，正在进行的请求完成后再释放。

单条删除使用乐观更新，并保留八秒撤销状态，记录作用域与原始位置。批量删除使用一次 Host 写入。确认窗口保存所选标识，显示数量与提交目标均与最新列表取交集。

## 权限与审批

写入工具在执行时实时读取最新权限。不给权限直接返回错误；完全权限直接写入；每次审批则调用 [approval.mjs](../src/approval.mjs)，挂起执行并发布审批卡片。客户端轮询快照发现待审批项，通过 `resolveApproval` 命令提交同意、拒绝或逐项勾选结果。

宿主把完全权限预设与永不审批绑在一起，审批请求在瀑布分发前就返回拒绝，插件无法借宿主弹窗。因此审批卡片是插件自己的门槛，宿主处于完全权限时同样严格拦截。子代理不注册写入工具。

## 工作区与谱系清理

工作区清理读取完整工作区列表，把 `projects` 与 `settings` 中不再存在的 `project:` 记录删除。空列表只在本次进程已见过非空列表后才被信任，避免注册表启动期间误删。宿主删除工作区记录时发出 `domain/changed` 事件，插件据此再次触发清理。

宿主没有永久删除会话的接口，`session/disposed` 在进程退出时同样触发，因此谱系词条不做自动清理。只读清理 `session:<id>` 形式的记录，条件是标识不在存活会话与持久化会话集合中。工作区或会话列表读取失败时不执行任何删除。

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

npm 的 `prepack` 自动执行构建。发布文件由 [package.json](../package.json) 的 `files` 白名单控制，包含运行入口、Host 模块、语言资源、图标、说明与许可证。新增 Host 模块必须同时加入白名单，否则安装后缺少依赖。

## 测试

在源码仓库中执行：

```bash
npm ci --legacy-peer-deps
npm test
npm run format:check
```

普通测试覆盖三层合并与覆盖恢复、跨层迁移防冲突、固定锁序并发、首条消息前迁移、工作区与降级清理、权限三档、动态工具注册、审批同意与拒绝、子代理隔离、上下文去重、语言资源和 Host 协议。编辑器、管理窗口、权限徽标与选择入口通过 React 和 jsdom 挂载验证。jsdom 中的 popover 方法由测试模拟，遮罩、布局、滚轮手势与焦点需在浏览器中验证。

宿主集成测试使用 Electron 的 Node 模式运行 [run-context-gate.cjs](../validation/run-context-gate.cjs) 和 [run-host.cjs](../validation/run-host.cjs)。脚本通过 `DSH_VERIFY_MODULES` 接收 DSH 安装内的 `@deepseek-ai` 模块目录，默认路径见脚本开头。

[版本兼容检查](../validation/runtime-compatibility.cjs)调用宿主实际的插件兼容性判断函数。[命令显示探针](../validation/command-visibility.cjs)运行宿主注册表、会话组装器和 Chat 投影，验证历史同步记录、重复读取、分页和插件重载的隐藏行为。[选择槽位探针](../validation/selection-slot-feasibility.cjs)与[客户端注入探针](../validation/client-injection.cjs)验证实际槽位、服务撤回和重新激活。探针依赖安装包中的源码或模块，升级 DSH 时需复核。

## 宿主接口边界

展开栏以浏览器视口高度的 20% 与 160 像素的较小值为上限。文字选择接口缺少代码块身份，收录入口依靠所选文本。宿主不提供永久删除会话，谱系数据清理由用户操作。完整替换默认输入区的插件可能影响术语栏显示。
