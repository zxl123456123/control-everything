# 架构说明

Control Everything 由浏览器界面、Python 管理后端、内置 Node 工作台运行时和 Windows 原生组件组成。Windows 桌面窗口承载同一套工作台；管理数据保存在本机，远端会话、外部工具和资讯按各自的接入配置访问。

## 组件与数据流

```mermaid
flowchart TD
    Browser[浏览器工作台] --> HTTP[Python HTTP 网关]
    Browser <-->|WebSocket| Engine[内置 Node 工作台]
    HTTP --> Bootstrap[受管运行时启动与连接引导]
    Bootstrap --> Engine
    Engine --> Development[项目工作区、终端与 Agent 会话]
    HTTP --> Workspace[项目与任务管理]
    Workspace --> Store[本机 SQLite 管理库]
    HTTP --> Profile[配置与备份恢复]
    HTTP --> Sessions[会话与工具观察]
    Sessions --> Native[Rust Windows 原生观察组件]
    HTTP --> Integrations[可选外部接入]
    HTTP --> News[新闻订阅、采集与后台计划]
    HTTP --> Connector[账号与电脑连接器]
    Connector --> Hub[自建接入服务与身份服务]
```

- HTTP 网关绑定本机回环地址，处理请求校验、权限和模块装配。浏览器通过 HTTP 获取数据与静态资源。
- Python 负责项目、任务、进度和配置。跨项目与任务的关联修改在同一数据库事务中完成。
- 内置 Node 运行时负责项目工作区、终端、会话与开发工具；Python 网关按明确的资源和 API 合同装配它。普通 pip 安装不自动包含这个运行时。
- Rust 负责 Windows 进程观察、受限本机管道和核验后的窗口返回，不写业务数据库。观察到进程存在不代表 Agent 正在执行任务。
- 本机 Codex 项目适配器位于 `sessions/codex_desktop.py`，只读显式选择的数据库与相邻桌面配置。它先归一化项目身份和会话归属；工作台服务负责项目投影、来源状态和会话分页。会话标题与项目归属不代表实时执行或任务完成状态。
- 源码或普通 Python wheel 缺少原生组件时，基础管理仍可使用，原生观察显示受限。完整 Windows 产品另外打包匹配的运行时和原生组件。

项目工作区的公开上游源码固定纳入 `web/workbench-engine`，保留完整项目、会话、终端、Agent及项目配置能力，项目之外继续采用 Studio。该单元自行构建桌面/Web/移动端与所需运行时；源码纳入不等于各端已接通，构建、正常运行和自建服务分别验收。

来源与资源以 `tools/packaging/workbench-engine-source.json` 精确登记，保留许可和上游SHA，本地适配与宿主提交另行记录。清单的 `source-and-build-only` 仅界定来源与构建输入核验，不是功能可用性结论；具体发行以版本说明的实际验收为准。源码目录不作为HTTP服务根，普通wheel/sdist不直接包含它或Node/native产物。Windows 产品消费经核验的构建资产清单；Python继续拥有管理数据与人工验收，运行时不直接写业务库。

## 源码归属

后端采用 Python 的 `src` 布局，唯一包名为 `control_everything`。`src/` 区分可安装源码与仓库工具；包内再按功能划分，目录名不代表产品只支持会话面板。

| 路径 | 职责 |
| --- | --- |
| `src/control_everything/http` | HTTP 路由、静态资源白名单与服务装配 |
| `src/control_everything/workspace` | 项目、事项、人工进度、交付与管理存储；新闻订阅、阅读和计划 |
| `src/control_everything/sessions` | 会话索引、工具进程观察与终端证据 |
| `src/control_everything/profiles` | 配置、数据目录、导入、备份与离线恢复 |
| `src/control_everything/integrations` | 内置工作台运行时、账号与远程设备服务、可选外部服务及只读 MCP 适配 |
| `src/control_everything/execution` | Codex / DSH 受控执行、工具审批、运行归属与清理；当前为源码开发版入口 |
| `src/control_everything/installation` | Windows 产品清单、所属登记和安装维护 |
| `src/control_everything/platform` | Windows Job、句柄与安装身份原语 |
| `web/workbench-engine` | 内置 React/TypeScript 工作台、Node 运行时及固定上游源码 |
| `web/workspace` | Studio、新闻、账号与设备，以及兼容管理页面和共享脚本、样式 |
| `web/sessions`、`web/progress` | 保留的旧观察、进度与管理页面，不是内置工作台的当前主导航 |
| `native/observer` | Rust 原生观察组件 |
| `native/desktop` | 使用 WebView2 承载工作台的 Windows 独立窗口 |
| `tools` | 构建、开发脚本、架构检查及固定工具配置 |
| `tests/backend`、`tests/frontend`、`tests/e2e`、`tests/fixtures` | 后端、前端、端到端验证与合成数据 |

内置开发工作台使用 React/TypeScript，与普通 HTML/CSS/JavaScript 管理页面分别构建。观察与资讯模块由相邻 TypeScript 源码生成 JavaScript，交付时包含生成结果。Windows 安装包自带内置工作台所需的固定 Node 运行时，用户无需另装 Node；源码开发完整工作台需准备贡献指南要求的工具。页面主脚本负责状态和装配，完整业务展示放入所属模块。

## 依赖与扩展边界

HTTP 层可以装配各功能包，功能包不能反向依赖 HTTP。会话观察不依赖管理层；项目管理可以使用会话证据，但不调用执行或配置装配层。安装模块只由 HTTP 装配层调用，底层原语不反向依赖业务。

具体约束以 [Import Linter 配置](../../tools/architecture/importlinter.ini) 为准。新增功能先选择已有职责目录；涉及前后端时分别落入各自模块，不在根目录建立第二份 Python 包或前端源码。

## 资源、数据与分发

- [paths.py](../../src/control_everything/paths.py) 区分源码检出、已安装包资源与用户数据目录。运行数据不写入安装包目录。
- Web 资源只维护一份源码，构建 Python 包时按 HTTP 白名单复制。物理文件移动不能随意改变公开页面和资源 URL。
- 管理库 schema、配置格式和备份格式独立版本化；旧库通过显式命令迁移，不在 HTTP 启动时隐式升级。
- 三工具项目读取时仅产生候选，用户显式加入时才在同一管理事务内保存项目、目录和来源。Codex 事项关联继续在同库事务内校验。关联复用现有管理表与备份闭包，不升级 schema；外部同目录项目可独立保存，手工项目仍保留原目录冲突校验。外部来源失效不会删除已有事项。
- Python wheel 包含管理后端和必要 Web 资源；Windows 安装器额外组合运行时、原生观察组件和维护入口。安装器的具体操作与限制见 [Windows 安装与维护](../guides/windows.md)。

开发环境、检查命令和提交约定见[参与开发](../../.github/CONTRIBUTING.md)；配置及数据恢复操作见[使用指南](../guides/usage.md)。


兼容管理入口的项目发现、读取许可和加入工作台分别处理。Codex 沿用原许可字段；Claude Code/OpenCode 的许可与移出 ID 集合保存在 profile v4，v5 增加本机 Agent 注册身份与可选 project_ids 范围。已存项目默认保留，未保存的外部发现不自动进入导航。移出只写配置，不删除业务记录；首次加入只写管理库，合法悬空移出 ID 需要第二次配置请求重新加入。

本版源码的[管理库](../../src/control_everything/workspace/task_schema.py)新建为 schema 19。备份 manifest 版本随源库生成，恢复支持版本 1 至 19 并保留原结构。schema 1 至 18 需[显式离线迁移](../guides/usage.md#导入旧记录与恢复)后再使用本版管理接口。profile 配置独立兼容 v1 至 v5。标签 `v0.1.0a21` 的源码为 schema 18，安装版须按实际版本核对。

`agent_runs/task_events` 保存外部执行器领取与审核证据，`task_briefs/task_dispatches` 保存说明及派发快照，`task_sessions` 保存外部会话元数据，`task_messages` 保存消息。`execution_runs/execution_events/execution_approvals` 保存执行、事件及工具审批。schema 10 新增的 `task_native_runs/task_deliveries/task_native_message_delivery` 保存原生运行绑定、交付版本与输入回执。schema 19 新增 `task_comparisons/task_candidates/task_candidate_feedback`，保存事项比较、候选及定向意见。人工验收仍由 Python 在同一管理库事务内完成。连接未知不释放运行、重发消息或自动完成事项。
