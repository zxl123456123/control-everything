# 参与开发

仓库协作约定见 [AGENTS.md](../AGENTS.md)。本指南约束共同交付结果，不要求成员使用同一助手、模型或个人技能。

## 提问题、建议与改动说明

发现异常用[问题反馈](ISSUE_TEMPLATE/bug_report.md)，提出新需求或体验改进用[功能建议](ISSUE_TEMPLATE/feature_request.md)。按自己的话写，不需要懂代码；负责人、优先级和技术拆分由维护者后续补充。模板放在 `.github/ISSUE_TEMPLATE/*.md`，不保存运行数据。

提交 PR 时使用[改动说明模板](pull_request_template.md)，回答为什么改、改了什么、如何验证和剩余注意事项。小改动可以每项只写一句；验证结果仍须如实记录。模板用于说明已有工作，不改变当前分支、审查和 CI 政策；本机开发记录继续放在 ignored `docs/current/<feature>/`，结束后按[文件管理指南](../docs/guides/development-files.md)归档，不复制整份工作流报告到 Issue 或 PR。

## 开发与出包从这里开始

本文是开发工作流总入口；每次构建 EXE 按 [Windows 构建流水线](../docs/guides/windows.md#构建与技术预发布)逐步执行。模块细节继续放在下文，任务过程以本机任务 README 为入口，详细记录与产物按文件管理指南存放，不再另建平行的 workflow、release 或打包说明。

| 要做的事 | 唯一维护位置 |
| --- | --- |
| 日常开发、验证、预览和交接 | 本文 |
| 新版本 EXE 的输入、构建、安装验收和发布 | [Windows 指南](../docs/guides/windows.md#构建与技术预发布) |
| 当前需求、负责人、状态与本轮证据 | 本机 `docs/current/<feature>/README.md` |
| 临时文件、保留与归档规则 | [开发文件与产物管理](../docs/guides/development-files.md) |
| 实际执行逻辑与远端检查 | `tools/packaging/`、`tools/scripts/`、`.github/workflows/` |

### 一次开发迭代

1. **核对现场。** 读任务 README、实际实现与相关官方文档，运行 `git status --short --branch`，核对是否存在合并、变基、拣选状态；确认当前分支与上游差异。遇到他人改动先协调文件归属，需要隔离时从明确基线建立独立分支/worktree，不能靠还原制造干净工作树。
2. **登记一个目标。** 在本机任务 README 写目标、验收、负责人、拟改文件、当前状态、阻塞与证据。重构与功能分开，旁支问题只记录；先确认文件归属再新增代码。
3. **准备所需环境并实现。** 新检出按[环境和验证](#环境和验证)准备，已有环境先核验归属与版本。普通页面按[前端日常检查](#前端日常检查)准备，工作台、分发和原生构建按需单独执行。
4. **运行相称验证。** 按下表选测试，阅读完整输出和退出码。记录失败、警告、跳过与未验证项；改动后重跑受影响检查，不能引用上轮或子任务的成功代替本轮证据。
5. **预览与验收。** 界面改动先进入 develop 并提供真实页面预览，使用隔离 profile、允许的测试目录和实际 API。项目主导者确认后才合入、推送 main；单测、静态 HTML 和编译成功都不能替代此确认。
6. **提交与推送。** 检查最终 diff，只显式暂存本次文件，再读 staged diff 和 Git 操作状态。每轮一个 Conventional Commit，说明为什么改。推送前运行 `git log --oneline origin/main..HEAD` 并核对实际上游的完整待推送区间，确认所有提交都在授权范围内；不强推或改写历史。
7. **交接或结项。** 在任务 README 更新本轮命令、退出码、失败和未验证项、提交、预览与产物位置、下一步，记录工作树关闭结果或保留原因和负责人。可用 `& $py -X utf8 tools/scripts/run_task.py example-task --check-handoff` 提示[指定任务的交接缺项](../docs/guides/development-files.md#当前任务入口)，将 `example-task` 换成任务短名。暂停与待验收留在 current，确认结束后保留原文、hash 和路径映射再归档。

### 代码与说明的可读性

交流、文档和代码注释要交代对象、用途与具体行为；必要简称在首次出现时解释。面向使用者的说明使用完整版本号，并说明它处于早期测试还是正式发布阶段。代码命名描述职责，注释说明必要背景与原因。

交付报告分别写清编译打包、自动化测试、实际使用验收和公开发布的结果，保留失败及未验证范围。步骤数、用例数须配具体检查范围，版本序号和流水线计数不能代替质量结论。内部任务代号、执行会话号及原始日志保存在本机任务证据中，公开说明以功能、操作和使用限制为主。

### 多工作树并行与集成

并行任务先写清各自的范围、基线、文件归属、验收方式和目标分支，并由本轮执行者明确一名集成负责人。共享接口或数据结构有前置依赖时，先完成共同依赖；不要仅因修改不同文件就认定任务独立。开工和恢复时的规则核对、任务模板见[开发文件与产物管理](../docs/guides/development-files.md)。

准备合入的任务先停止编辑、提交并交付实际验证证据；其他独立任务可继续。集成负责人检查目标工作树状态和待合入范围，按顺序合入，每次完成相关验证再处理下一项；最后复核组合 diff 并运行覆盖组合行为的相称检查。各树单独通过测试不能代替组合结果验证。冲突或验证失败时先解决当前集成，保留双方需求和失败证据，不并发推进同一目标分支。

这一流程参考 [VS Code 的并行任务、集成与复测指南](https://code.visualstudio.com/docs/agents/guides/delegate-two-tasks)。采用任务范围、顺序集成和组合复测，沿用本项目的 develop 预览与 main 确认边界；不新增强制 PR、远端 CI 或审批层，具体 Git 操作仍遵守原有授权规则。

### 按改动选择验证

| 改动范围 | 验证入口 |
| --- | --- |
| 仅文档 | 相对链接、命令与实际入口核对，`git diff --check`，归属检查 |
| Python 业务 | `& $py -X utf8 -m unittest -v tests.backend.<相关模块>`，跨模块改动检查 Import Linter |
| 普通 JS / CSS / 页面 | [前端日常检查](#前端日常检查)，交互变化补真实浏览器预览和验收 |
| 观察 / 资讯 TypeScript | 下文对应 typecheck/build/check；源码变更提交生成 JS，检查现有交付物时先 check |
| 内置项目工作台 | 来源清单、相关 engine 测试及 [构建合同](#内置项目工作台源码与构建)；集成行为用 [真实预览](#studio-与内置项目工作台开发预览) |
| Rust 观察后台 | [固定工具链](#windows-原生观察开发)的 fmt、test、clippy、build；发包使用 release 产物 |
| 安装器 / 分发 | [前端分发专项](#前端分发专项)及 Windows 指南中的构建、产品闭包与安装验收 |

新增文件或改变模块依赖时，先按[环境和验证](#环境和验证)设置工具路径，再检查文件归属和依赖方向。

```powershell
& $py tools/scripts/check_architecture.py layout
if ($LASTEXITCODE -ne 0) { throw 'Layout check failed' }
& $lint --config tools/architecture/importlinter.ini --no-cache --no-logo
if ($LASTEXITCODE -ne 0) { throw 'Import contracts failed' }
```

Import Linter 的固定依赖在 `tools/architecture/requirements.txt`。内容/秘密检查按 [既有入口](#内容和秘密检查)执行；各检查职责不同，不能互相替代。命令在本检出根目录执行，使用已核验的 Python/Node；不要用管道末端命令的退出码代替被测命令。

### 本地开发与远端流水线的边界

当前快速开发不强制 PR、独立审查或等待远端 CI。`ci.yml` 在 main/develop 的 push 和目标为这两个分支的 PR 上自动运行源码检查，同时保留 `workflow_dispatch` 完整检查入口；核对实际 run 的事件、SHA 和结果后再记录远端证据。旧 `release.yml` 出包配方已退役，统一由本机 `build_windows_release.py` 生成候选，安装验收后再发布，详见 Windows 指南。不要把“已推送”写成“CI 已通过”或“安装包已发布”。

每个功能迭代在任务 README 留下用户可感知的变更、兼容性和验证依据，发版时核对上一已发布 tag 到候选 SHA 的范围。固定交付顺序、待补的自动化及复用远端 OpenClaw 飞书机器人的通知合同，统一见 [Windows 持续迭代约定](../docs/guides/windows.md#6-持续迭代的固定交付约定)。现有构建器只生成待验收候选；该约定不代表自动发布、群通知或远端保护已经部署。

组织方式参考 [uv 的贡献指南](https://docs.astral.sh/uv/reference/contributing/)：在一个开发入口里串起准备、测试与发布，并从项目元数据取版本。保留本项目的 develop 预览确认、Python/Rust/内置工作台构建器和本地验证节奏；不照搬其包管理器、自动版本更新或强制发布 PR。

## 开发材料归属

公开指南放 `docs/guides/`，架构与契约放 `docs/architecture/`，接入示例放 `docs/examples/`，`docs` 根只保留 [README.md 索引](../docs/README.md)；开发脚本放 `tools/scripts/`。活跃任务记录放 ignored `docs/current/<feature>/`，以 README.md 记录目标、验收、负责人、文件归属、状态、阻塞及证据链接；历史记录放 ignored `docs/archive/<feature>/`。日志、截图、隔离数据与构建产物放 ignored `work/<feature>/`，旧材料放 `work/archive/<feature>/`；`current`、`archive` 根只放任务目录，`work` 根另保留 README.md 索引。本机记录不提交，整理时保留原文、失败证据和旧路径到新位置的清单。下文命令均从仓库根目录执行。

一次性脚本、临时 clone、缓存、构建输出、预览 profile 和需留证的 TEMP/TMP 必须在本检出 `work/<feature>/` 下，不能为了缩短路径在盘根创建 `ce-*` 副本，也不能改用户或系统临时目录。正式构建沿用已有 `work/ce-native`、`work/workbench-engine-build/<run>/`；普通自动清理的单测可使用系统 Temp。需要临时环境时只给该子进程传任务内的环境变量；用完清理可重建内容，报告与失败日志按任务留存。历史脚本的旧绝对路径保留为证据，恢复前须重新核对，不能直接重跑。`& $py tools/scripts/check_architecture.py layout` 同时检查本机文档和 work 根散件；显式 `--files` 只检查给定发布候选。

具体流程见[开发文件与产物管理](../docs/guides/development-files.md)。新一次性 driver 先登记 current 任务，再经 `& $py tools/scripts/run_task.py <feature> --output <产物> -- <命令>` 运行；实际写入从 `CE_TASK_WORK_DIR` 派生。入口检查声明路径、固定任务 cwd 和子进程临时目录，不能替代阅读 driver 的真实写入。结项保留最终验收、实际失败、映射清单及仍被引用的构建输入，再整理其他可重建材料；不按日期清空 archive。README 顶部明确当前状态，结束后归档；暂停和待验收保持 current。提交前额外核对原有合并/变基/拣选状态，独立任务不能消费别人的未完成合并。ignored 证据需要另行备份，不自行选择外部目录或上传。

### OpenClaw 飞书接入补丁

飞书服务器插件的唯一 TypeScript 维护源为 `tools/packaging/openclaw-feishu/automation-ingress.patch`，固定上游提交、版本、npm 完整性和原始/补丁文件 hash 记录在同目录 `source.json`，保留上游 `LICENSE`。文件 hash 对文本使用 LF 换行。升级时重新核来源并重测，不直接修改线上 dist，不把服务器插件导入 `web`、Python wheel 或静态 HTTP 资源。

`work/<feature>/` 内的上游检出、独立安装的依赖、日志和 dist 都是可重建材料。补丁增加账号专属 `automationIngress` 与 `automationProducerToken` 的严格配置、SecretInput 激活解析及 CE 卡片投递。CE 卡复用原 WebSocket/SDK 和 SQLite 持久入口，严格使用 SDK 的 operator/context 与原 event_id；固定 HTTPS producer 地址返回 pending/acknowledged 持久回执后才完成原 claim，失败由原队列重试，停止账号后不得采用在途回执。回执仅代表 Hub 收件，不代表人工批准。非 CE 卡保持原处理；CE 未配置时拒绝投递，不落普通模型。账号配置不能从频道顶层继承 producer 凭据。实际部署、飞书发送及 TLS 现场仍须另行验收。

在固定源码根使用符合上游 engines 的显式 Node 和 `source.json` 固定的 pnpm；各检出独立安装依赖，默认禁用安装脚本，不运行个人配置或真实会话。定向验证入口为 `node scripts/test-projects.mts extensions/feishu/src/automation-config.test.ts extensions/feishu/src/secret-contract.test.ts extensions/feishu/src/config-schema.test.ts extensions/feishu/src/accounts.test.ts extensions/feishu/src/automation-card-ingress.test.ts extensions/feishu/src/feishu-ingress.test.ts -- --maxWorkers=1`。局部运行产物构建入口为 `node scripts/lib/plugin-npm-runtime-build.mjs extensions/feishu`；dist 不等于可安装发行包或部署验收，发行元数据必须沿用上游发布配方。

正式组装入口 `tools/packaging/build_openclaw_feishu.py` 接受 `--source` 独占固定源码目录、`--node` 明确 Node 可执行文件、`--pnpm` 固定版本包的 `bin/pnpm.mjs`，以及仓库 `work/<feature>/` 下尚不存在的 `--output`。源码须已独立安装上述测试与构建的依赖；上游测试 SDK 的 worker 编译会引用其它插件入口与 UI 测试配置，稀疏检出须覆盖真实导入闭包。组装入口不安装依赖、不启动模型或部署。

入口先核 HEAD、原文件完整 hash、patch/LICENSE hash、实际 Node/pnpm 版本，再在输出目录从原始字节正反应用 U0 patch 并严格核重建字节。应用使用 `git apply --unidiff-zero`，不忽略空白或尝试模糊匹配。原源码只允许未改动基线或精确匹配本 patch 的已应用状态；不覆盖其它工作。`--check` 仅作这些校验；完整运行再执行上述官方测试和局部 runtime 构建，产出 runtime 文件、逐文件 hash、命令日志与 receipt，失败也记录 receipt。子进程临时目录归该输出，不改系统 TEMP/TMP。构建器边界验证使用 `& $py -X utf8 -m unittest -v tests.backend.test_openclaw_feishu_build`。

`--pack` 与 `--check` 互斥，在本轮测试与 runtime 构建之后调用固定上游 npm manifest overlay 和 `npm pack --json --ignore-scripts`，不执行发布脚本。需要所选 Node 工具链相邻的 npm CLI；依赖打包可能访问公共 npm registry，缓存、空 npm 配置和 HOME 均属于本次输出。检查通过后，构建收据写入 `packageBuilt` 和 tgz 的 SHA-256。测试与运行时构建的完整输出分别保存在 `command-1.log` 和 `command-2.log`。安装验收在隔离的固定版本宿主中单独进行，记录同一 tgz 的 SHA-256、实际加载入口和注册的飞书通道。许可或包检查失败保留失败收据。

## 功能目录与新增代码归属

管理后端沿用 Python，Windows 进程观察由 Rust 组件负责。内置工作台使用独立 React/TypeScript/Node 构建单元；Studio、账号、新闻及兼容页面保留 HTML/CSS 和普通脚本，本机观察与资讯模块使用 TypeScript 源码及已生成 JS。单独运行 Python 管理服务无需 Node/npm，完整 Windows 产品自带所需 Node 运行时；开发完整工作台按下文准备工具与构建。后端按实际职责组织，新增代码优先放入下表对应功能包；不为每个功能预建空的通用分层。

| 后端目录 | 职责 |
|---|---|
| `src/control_everything/http` | HTTP 路由、静态白名单与服务装配 |
| `src/control_everything/sessions` | 会话观察、索引、终端与本机进程证据 |
| `src/control_everything/workspace` | 项目、进度、管理存储与来源观察 |
| `src/control_everything/execution` | 执行准入、执行记录与受控进程 |
| `src/control_everything/profiles` | 用户配置、导入备份与离线恢复 |
| `src/control_everything/integrations` | 外部接入、固定启动器与旧只读 MCP |
| `src/control_everything/installation` | Windows完整产品清单、所属登记与协作维护；不写业务库 |
| `src/control_everything/platform` | Windows Job、安装身份及句柄原语；不依赖上层功能包 |
| `native/observer` | Windows 只读进程观察、受限本机管道及核验后的窗口返回；不写管理库 |
| `native/desktop/main.cpp` | Windows 产品窗口，承载工作台页面，使用固定 WebView2 SDK 构建 |
| `native/desktop/screen-cover` | Windows 本机多屏遮挡独立程序，使用 MSVC x64 和 Windows SDK 构建 |

生产 Python 包只放在 `src/control_everything`，不要在根目录建立影子包。`src/control_everything/paths.py` 分别定位检出目录、包内资源和用户数据；源码模式保留旧根数据合同，安装模式不会把程序目录当数据目录。包根的四个 CLI 文件只保留模块入口，内部引用指向功能包中的真实实现，不能依赖入口转发内部符号。

前端按 `web/sessions`、`web/progress`、`web/workspace`、`web/product` 分组；执行界面属于工作台，放在 `web/workspace/execution.js`。产品介绍页属于 `web/product`，通过 `/product`、`/product.css`、`/product.js` 独立提供，只展示产品信息，不读取或写入管理数据。新增页面资源放入所属功能目录，并在 HTTP 静态白名单中显式映射。物理路径与公开 URL 分开维护：搬文件不改变 `/workspace`、`/workspace.js` 等地址，也不改变普通脚本加载顺序。

测试按类型落位：Python 单元/合成接口测试在 `tests/backend`，纯 Node 源码与 DOM 合同在 `tests/frontend`，浏览器及协议 harness 在 `tests/e2e`，共享合成程序在 `tests/fixtures`。Python 发现入口仍是 `tests`；新增后端测试保持可递归发现。新增功能若横跨前后端，各自放入对应功能目录，并补充相应类型测试。

多屏遮挡软件使用 VS 2022 Build Tools 的 MSVC x64、C++17 和本机 Windows SDK。从仓库根目录执行 `python -B tools/packaging/build_screen_cover.py --output <work/下尚不存在的绝对目录>`，产出 `ScreenCover.exe`、构建回执和对象文件。原生源文件逐项列入归属规则。隔离检查入口位于 `tests/fixtures/screen-cover`，使用任务 runner 在 `work/screen-privacy-lock/` 中生成验证结果。该程序独立于产品 WebView2 构建及 Python wheel。

公开配置样例属于 `docs/examples/integrations`，受支持的旧记录格式样例属于 `docs/examples/legacy`；它们不是真实运行数据。新记录写入所选 profile，旧根 JSON/SQLite 的默认位置和显式导入合同保持。远端 reader 的独立依赖在 `tools/remote-reader/requirements.txt`，不要装进本机环境。根 `requirements.txt`、`rust-toolchain.toml` 和 `.cargo/config.toml` 保持现有工具入口。

账号与电脑接入的无秘密部署样例为 `docs/examples/integrations/workbench-identity.*`、`workbench-device-*` 和 `workbench-remote.Caddyfile.example`；精确归属在 `tools/scripts/check_architecture.py` 登记。远程账号页静态文件由中央站点的 `/remote` 提供，不依赖某台已绑定电脑。`http/desktop.py` 仅消费产品清单校验后的资源；`http/remote_context.py` 处理逐设备证明后的页面元数据。浏览器在任何存储读取之前冻结页面 context，显式分区 Storage 与聊天草稿 IndexedDB；远程环境的设备密钥仅保留在页面内存。真实部署、两个账号 HTTP/WS、安装与手机验收须分别留证，单元测试不代表新 EXE 或原生 iOS/Android 已交付。

## 环境和验证

以下示例在 Windows 的专用 PowerShell 会话中从检出根目录逐条执行。按需准备对应工具，每条外部命令结束后立即核对 `$LASTEXITCODE` 和完整输出。失败时停下依赖它的步骤，记录失败并继续独立检查。

**Python 和架构工具。** 新检出先确认 `python --version` 为 3.12，且没有 `.venv`，再运行 `python -m venv .venv`。已有环境核对归属后复用。安装命令仅在首次准备或更新依赖时执行。

```powershell
$py = (Resolve-Path .venv/Scripts/python.exe).Path
& $py -c "import sys; print(sys.executable, sys.prefix, sys.version)"
& $py -m pip install -e .
& $py -m pip install -r tools/packaging/requirements.txt
& $py -m pip --isolated install -r tools/architecture/requirements.txt
& $py -m pip check
$lint = (Resolve-Path .venv/Scripts/lint-imports.exe).Path
& $lint --version
```

核对解释器和环境根指向本树 `.venv`，Import Linter 为 2.15。后端全套含 Windows 原生接口，按下文核对 Node 24 并准备[固定扫描器](#内容和秘密检查)后运行 `& $py -X utf8 -m unittest discover -s tests -v`。缺平台或材料导致的跳过单列。要复现 CI 的完整 Windows 作业，另按下文执行 Python 分发构建和[原生观察检查](#windows-原生观察开发)。本机固定 MCP 1.30.0，远端 reader 使用独立环境。

**Node 24。** 将示例路径替换为已安装的 Node 24 和 npm CLI。可用 `Get-Command node -All` 查找。核对版本后复用这两个变量，避免用默认的 `npm.cmd` 切到另一版本的 Node。

```powershell
$node = 'C:/example/node24/node.exe'
$npmCli = 'C:/example/npm/bin/npm-cli.js'
& $node --version
& $node $npmCli --version
```

### 内置项目工作台源码与构建

正式入口支持 `--check-only` 预检、`--store-dir` 下载缓存以及受校验的 `--reuse-build` 后段重新组装，具体限制见 [Windows 构建流水线](../docs/guides/windows.md#构建与技术预发布)。原始字节需要固定的文件由 `.gitattributes` 声明换行；来源清单和材料摘要必须与审核后的实际字节一致，不能靠切换全局 `core.autocrlf` 修复某个候选。

内置工作台在 packages 生成后、Web 打包前执行 `config/tsconfig.platform-web.json` 的生产 Web 类型检查，诊断非零即停止。它保留原编译选项及生产入口，只区分测试文件与测试辅助资料；生产代码如果引用未纳入的测试资料仍会报错。完整上游检查 `config/tsconfig.tc.web.json` 保持原样：初次纳入时明确排除的测试资料不属于本平台交付范围，这条检查仍可能失败，不能把生产门禁通过写成完整上游测试通过。日常修改继续运行所属功能的实际测试。

`web/workbench-engine` 保存固定上游的桌面、Web、移动端和运行时源码，保留内部相对目录及许可。来源清单位于 `tools/packaging/workbench-engine-source.json`，精确记录文件、资源与本地适配；新增文件须同时更新清单。它是独立 React/TypeScript/Node 构建单元，其他普通脚本页面仍遵守原目录与编译合同。

来源清单中的 `scope: source-and-build-only` 是构建校验合同，表示它只登记源码、资源许可与构建输入，不记录发行功能的验收状态。`upstream` 保留真实上游仓库与固定提交，品牌清理不删除来源、版权或许可证。实际 Windows 产品的装配、安装与功能验收见[对应发行说明](https://github.com/zxl123456123/control-everything/releases)；源码启动管理网关也不会自动构建或装配完整内置工作台。

项目之外沿用 Studio；项目内部接入完整原工作台和配置。项目添加沿用原生目录浏览、新建和克隆控件，成功后由 `/api/workbench/adopt-repo` 根据当前受管运行时的真实 Repo 幂等登记，不让平台表单替换原流程；列表确认失败只重试登记或读取，不重放创建、克隆。账号与设备统一使用 Studio 全局页面，原生旧移动入口仅保留兼容转入。源码持有与构建不代表运行时、Android APK或自建账号服务已验收。旧独立 iframe 预览保留为历史开发工具，不是最终产品接入方案。普通 Python wheel 当前不包含此源码树、Node或原生产物，HTTP也不递归提供该目录。

项目名称和移除沿用原控件；集成模式的移除保存平台归档，保留事项、文件、终端和草稿，不调用原生清理。名称编辑复用原宿主更新队列，平台保存、原生回显和列表确认逐步完成；部分成功不得伪装成回滚。原生动作与 Studio 项目编辑通过既有保存接口的可选 `expected` 项目快照，在同库事务内核对名称、归档、目录和来源；旧页面冲突返回 `project_changed`，保留输入，不自动覆盖另一窗口。

构建使用显式 Node 24 和 pnpm 12.14.0 原生可执行文件；开发 Node 与随包运行时的 pin 分开核对。root/mobile/cloud 保持各自锁文件，依赖准备禁用未列出的安装脚本。入口不安装全局工具、不启动客户端、不运行个人 Agent：

```powershell
& $py tools/packaging/workbench_engine.py check-source
& $py tools/packaging/workbench_engine.py build --node $node --pnpm C:/example/pnpm/pnpm.exe --scratch-root C:/example/checkout/work/ce-native --run-dir C:/example/checkout/work/workbench-engine-build/local --materials C:/example/checkout/work/windows-release/inputs/engine-materials
& $py tools/packaging/workbench_engine.py check-output --run-dir C:/example/checkout/work/workbench-engine-build/local
```

替换为自己的绝对工具/检出路径。每次使用新的证据目录，Windows native scratch 路径应短；失败保留日志。构建固定执行 packages、移动资源生成、mobile web、原生依赖、Web和Windows运行时。来源SHA、宿主SHA和实际产物hash分别记录；`out/`、`.build/`、依赖缓存与证据不提交。`--materials` 提供审核后的源码/提供者和许可材料，由 `workbench_materials.py` 在本次产物生成后精确绑定，再由原 collector 核完整闭包；不再依赖编译后预期失败和手工改 hash。材料准备与完整桌面出包命令只维护在 [Windows 构建流水线](../docs/guides/windows.md#构建与技术预发布)。Android签名/推送身份与自建服务仍需分别验收，不能用本机编译成功替代。

journal v4 身份变更的降级数据使用 `& $node tools/packaging/export_workbench_journal_v3.mjs <source-db> <new-output-directory>`（显式 Node 24 和本检出独立依赖）。它保留源数据库，通过 SQLite backup API 导出含 WAL 的一致副本，在副本内转换地址/回执后发布独立 v3 数据文件；目标目录必须全新，失败的 pending 文件保留，不覆盖已有产物。实际回退前停止应用和 Agent，再导出最后写入；该工具不安装旧版本、不替换运行中的 profile，也不处理配置/其他数据迁移，不能单凭导出成功宣称整个应用已回退。

Windows 原生 Hook 使用 `web/workbench-engine/native/windows-agent-hook`，正式入口为 `web/workbench-engine/config/scripts/build-windows-agent-hook.mjs`，默认交付文件是该包下 `.build/zkyq-agent-hook.exe`。该包的 `target/` 与 `.build/` 为该入口精确声明的编译目录，不进入源码清单；打包只收集上述 EXE，其他目录仍按来源清单核验。改名验收核对实际 PE 属性、原执行权限和真实 EXE 的中性响应及本机事件上报。

字体、供应商图标、完整界面静态导入资源及Windows launcher编译图标仅按清单精确字节和完整notice放行；未知媒体、上游执行规则、私人fixture和任意嵌套docs仍拒绝。文本仍经隐私与Gitleaks扫描，changes模式按被检查commit自己的清单核验。修改来源或构建规则时先运行 `check-source`，核对固定上游、文件集合、适配摘要、资源与许可路径。另按[前端日常检查](#前端日常检查)准备 `tests/frontend` 锁定的 yaml，再运行下列定向验证。来源检查不覆盖内容扫描、产品构建或安装验收。

```powershell
& $py -X utf8 -m unittest -v tests.backend.test_workbench_engine_build tests.backend.test_architecture tests.backend.test_repository_checks tests.backend.test_packaging
& $node --test tests/frontend/test_workbench_engine_provenance.cjs
& $py tools/scripts/check_architecture.py layout
& $lint --config tools/architecture/importlinter.ini --no-cache --no-logo
```

### Studio 与内置项目工作台开发预览

多仓项目沿用平台项目的目录绑定。在 `/workspace-admin` 编辑同一项目，主目录选择一个 Git 仓库，用“附加工作目录”添加另一个仓库根目录并保存。在 Studio 打开该项目，工作区顶部的“仓库概览”按绑定显示工作树、本地改动和远端检查。“查看改动”定位到该工作树的 Git 更改面板。PR 和失败检查链接打开托管服务的对应详情。开发预览的 `--workspace-root` 需要覆盖这些仓库。未连接托管时仍可查看本地 Git 状态。

产品入口 `/studio` 在内置运行时已装配时使用同文档项目界面。项目外复用 `studio-preview.*` 的已选布局；项目内统一进入原生开发工作台，保留会话、终端及内置工作区板。Studio 自研进展看板已退役，不再加载其展示资源，也不回退到旧事项看板。Studio 在 Shadow DOM 中隔离样式，仍访问同源真实 API，不使用 iframe。`/studio-shell` 只提供固定的 Studio 模板，脚本与样式由入口明确列出；未装配运行时的服务继续提供独立 Studio。

项目路径使用 `#project/<id>/workspace` 等片段，旧直接项目 URL 保持兼容。旧项目 tasks、review、attention、monitor、items、board、manage 片段归一到同项目开发页，全局 inbox、tasks、attention 入口回项目总览。原工作区侧栏切换已登记目录时同步项目身份；未关联开发目录的会话等项目范围能力不能沿用旧项目。离开前先处理已打开的编辑窗口，草稿不因页面切换丢失。`orca-surface.js/css` 仅保留旧预览历史。

集成服务的旧 `/workspace` 入口回到 `/studio`，保留项目片段；未装配运行时的服务维持原入口。零项目总览的“进入工作台”打开 `#workbench`，以受保护的 runtime-only bootstrap 加载完整原生空工作台；旧 `#workspace`、`#project-setup` 映射到同一入口。内层 `add-repo`、侧栏及筛选菜单沿用原生添加、浏览宿主、新建 Git 项目和克隆流程，取消保留当前工作台。原生操作成功后由 `/api/workbench/adopt-repo` 按受管运行时中的真实 Repo 幂等登记，确认平台列表后继续原生流程；未确认时不重放创建或克隆。新建 Git 项目沿原生规则初始化和首次提交，需要该运行环境具备提交身份；添加已有 Git 目录按原生仓库根解析。普通目录沿用原添加目录流程。项目行加号只创建该项目下的工作区；来源许可与外部 Agent 配置保留在高级管理入口。

项目总览默认显示未归档项目，整卡进入工作区，名称保持普通标题；不重复显示文件夹图标与完整路径。“打开项目”进入既有原生工作台流程，三点菜单可按需查看目录，有写权限时再提供归档或恢复，不提供外层改名、项目配置或管理表单。“全部”包含归档项目，归档使用琥珀色状态文字；未归档本身不代表项目正常或已完成。首页继承宿主主题和材质变量，不另建透明度或主题存储。归档或恢复经带 expected 快照的保存接口确认后更新列表；失败不重放写入。原生项目名称在 bootstrap 时同步；内层沿用原名称编辑、移除按钮和原确认控件。集成模式的移除保存平台归档，保留文件、事项、终端与草稿，不调用原生 repo.rm；恢复后重新显示。原生“项目设置”保留图标、Hooks、Git、MCP 等配置。顶部显示当前项目名称，切换项目使用原生侧栏。内层工作区创建绑定当前已登记项目及宿主，不能被旧筛选或旧创建草稿切到另一项目。PlatformProjectContext 的 undefined 表示独立工作台，null 表示平台尚无已验证项目，活动页在后者显示空范围而非全局数据。

进展专用 JS/CSS 及其 HTTP、打包登记已移除。首页仅只读显示已有人工项目记录：完成用绿点＋“已完成”，在做显示“进行中”，等我显示“需处理”；没有记录不假造状态。首次读取、刷新相同结果和切换布局不重复播放完成动画，实际变化仅让状态小点短暂变化，并以不抢焦点的方式播报。首页和内部工作区不绘制固定渐变光晕；面板半透明不代表Windows原生桌面透窗。原生工作区状态仍由内置工作台管理，不与本平台业务完成状态自动等同。已有事项、交付、反馈、验收记录及独立兼容管理页的共享 API 保留；退役展示页不迁移或删除用户数据。

原生开发由后端持久启动意图、宿主唯一绑定与有界观察形成进展。原生输入通过受限 owner 方法和持久回执处理，浏览器不直接发送终端输入，也不以临时 tab/PTY 作为永久会话身份。后台只读观察已有目标和发送回执；刷新、查询与服务重启不会自动创建会话或重发消息。没有可信绑定或交付材料时显示来源缺口，Agent 正常结束只产生未独立验证的候选成果，不能自动确认完成。缺少结构化请求身份的提问或权限操作返回原会话处理。

项目活动页的办公室视图沿用现有项目与宿主范围、活动线程和详情面板，字符场景位于 `web/workbench-engine/src/renderer/src/components/activity/office-scene/`，并保留原作者许可。场景只展示有来源的 Agent 状态，普通状态变化不制造任务交接；屏幕或视图不可见时停止绘制。新增代码须登记引擎源码清单，并通过原生活动范围、场景生命周期和集成浏览器验收。

原生交付与反馈 API 继续保留当前 delivery ID、版本和发送回执等原有合同，旧人工验收仍要求结论、理由和确认；本次只移除进展展示页的写操作。保存、输入已接受、观察到继续执行与完成仍是不同事实，历史回执按实际状态显示，送达未知不能自动重发。项目外工作台样式和开发区保持原职责；本模块继承宿主主题，真实 Shadow DOM、黑白主题与窄屏交互须另行验证。

#### 在一个事项中比较两个方案

1. 在本机项目工作区打开「任务流水线」，新建或选择一个事项。例如，为已有新闻页写下「按分类筛选，点击标题打开详情」。比较取项目登记目录当前已提交的 Git HEAD，共享事项说明，每边有独立工作树、方向和 Agent 会话。
2. 点「试两个方案」，给 A 填「列表布局」，给 B 填「卡片布局」，分别选择已配置的 Agent，点「启动 A 和 B」。让 Agent 按项目启动方式在各自工作树的独立回环端口启动服务。在 Windows 上，以工作树中脚本的绝对路径启动服务，可让宿主辨认监听进程属于哪个候选。
3. 分别点 A、B 各自的「打开预览」。两个窗口顶部会持续显示事项和方案名。在两页筛选同一分类并打开同一篇新闻。页面尚未启动时可在该窗口刷新；页面禁止嵌入时窗口会提示限制。
4. 回到事项，在 B 的方向下面点「选这版」，输入一条可辨认的修改意见。看到「会话已接收」后，在 B 的会话检查该条消息，并到 A 的会话对照。关闭再打开抽屉，重新选择该事项，检查选中标识与发送记录。偏好保存在此事项的比较记录中，合并与验收由项目负责人另行决定。
5. 验证单侧失败时，使用独立 profile 和另一个事项，A 选择在该宿主禁用的 Agent，B 选择已启用的 Agent。确认 A 显示「启动失败」后，在 B 的预览重复相同操作。


开发预览默认沿用启动进程的本机工具路径、用户目录、Git 与 Agent 配置，应用项目库和运行时状态仍写入显式指定的独立 profile；不复制账号凭据。可登记本机真实项目进行开发，也可使用合成 Git 项目复现问题。完成源码单元构建后，用开发入口启动。`--workspace-root` 只填写本次允许使用的项目目录，可重复传入；各路径必须使用本机实际绝对路径：

```powershell
& $py tools/scripts/preview_workbench.py --data-dir C:/example/checkout/work/preview/profile --build-run C:/example/checkout/work/workbench-engine-build/local --git C:/example/git/git.exe --workspace-root C:/example/checkout/work/preview/repo --port 8769
```

需要空白工具环境做隔离测试时，在命令末尾加 `--isolated-environment`；此时 PATH、HOME 和 Agent 配置目录改用预览专用值。通常的本机开发不加这个参数。继承环境只决定工具与配置从哪里读取，不代表 Agent 已登录、启动成功或完成模型调用；验收须分别记录。

入口先绑定平台端口，再显式准备自有运行时，获得确切 WebSocket 地址后才提供页面。打开 `http://127.0.0.1:8769/studio`；端口不决定环境继承，配置由服务启动方式决定，浏览器不持有owner凭据。退出时只回收本次管理的进程，失败保留证据。页面可打开不代表个人项目、模型付费调用、Android或自建账号现场已通过。

在本地网关打开 `/studio#news`，工作台的「新闻」直接展示 AI 热点榜。已有 `/news` 书签打开同一个榜单，本机旧地址 `/hot` 转到 `/news`。点击事件可查看代表报道、报道时间线及每日热度，选中来源原文会另开窗口。「来源与更新」可管理本机订阅。远程工作台使用既有 `/news` 文档权限打开榜单与详情，部署资源清单按实际发布版本登记热点 JS/CSS。

打开新闻默认展示今天最近生成的日榜。当日尚无版本时可当场更新。「立即更新」按所在榜采集，日榜生成今天的新版本，最新热点按近 24 小时生成。当天的定时版可单独回看。收起采集弹窗仍可阅读和切榜，服务端按点击区分结果与失败原因。断线后「查询更新结果」只查询原操作。从详情返回可恢复原版本和阅读位置，嵌入页随工作台外观变化。

手动日榜、即时版本与采集回执按 profile 存入 `news-reader/hot-live.sqlite3`。原有正式日榜保留其日期链接和截止时间。阅读器与热点订阅的包含、排除词均匹配标题、摘要和已取得的正文，统一全半角与大小写，排除词优先。

本机网关每半小时调用 `ProfileFeedBatch` 读取启用的 RSS/Atom 和 Hacker News。`news_hot_history` 保存成功读取的报道和首次发现时间。定时版按前后两个有效截止时刻汇总首次发现的报道，起点包含、终点排除，应用当前启用来源及其筛选规则。默认北京时间 06:31，用户可在日榜旁「调整时间」。本机 profile 单独保存日榜时刻、修订号与窗口界线。当期开始后改时，下一期使用新时刻。遇到短暂错误时沿原榜期重试。有时间戳的报道按原文时间计算热度，缺少时间戳时使用首次发现时间。

`workspace/news_hot.py` 从窗口内的候选中筛选近期 AI 报道，按规范化的原文链接去重，以标题和摘要的 TF-IDF 查找可能相关的报道，再比较标题中的动作、数字与文字重合情况来归并事件。近 48 小时内每个独立原文域名取最新一次报道，按 24 小时半衰期加权求和，最多展示十个事件。网关把榜单和事件详情保存在当前 profile 的 `news-reader/hot-editions.sqlite3`。同主体、同命名产品及同版本的中英明确发布标题可归并，带额外用途文字的标题仍按原有规则判断。SQLite 短暂锁冲突时按同一窗口有界重试。当期窗口没有可用的来源记录时，页面可以继续显示已发布的一期和实际出榜日期。

运行 `& $py tools/scripts/preview_studio.py --port 8786`，打开 `http://127.0.0.1:8786/hot` 可查看固定样本。此预览从 `web/workspace/hot-data.js`、`hot-story-data.json` 读取榜单与事件详情。验证每日更新请启动本地网关。

`preview_studio.py` 也可用于 Studio 静态资源检查。Studio 依赖业务 API 的部分会显示数据加载失败。定向验证：

```powershell
& $node --test tests/frontend/test_orca_surface.cjs
& $py -X utf8 -m unittest tests.backend.test_studio_preview_server -v
```

### 独立游戏创作预览

游戏创作保留为独立源码检出预览，需显式启动后访问其实际本机地址。Studio 顶层导航、窄屏顶栏和设置页不再提供游戏入口或地址配置；下述独立预览命令及项目库边界继续适用。

此功能是源码检出预览。显式配置 Godot 引擎和已存在的本机项目库目录：

```powershell
& $py -m control_everything.http.creator --engine '<ENGINE_EXE>' --library '<LIBRARY_DIR>' --port 8770
```

库位于仓库内时，只允许根 `work/` 下的独立目录；也可选仓库外目录，但不能包含本仓库、引擎或安装资源。项目库以 UUID 分隔各工程的 `project/` 源码、`project.json` 元数据、`brief.md` 创作说明与 `runs/` 运行记录。不要将这些实际数据提交到源码库。

首次打开是真实空库。用户可创建独立 2D/3D 空白工程，或打开库内已有项目；首片不导入任意外部目录，也不预填具体游戏。同名项目仍有不同 UUID 和 `user://` 目录键，页面展示实际源码位置及该键；它不是对用户修改后游戏脚本的沙箱承诺。

项目页提供场景/脚本资源概览、创作说明保存、上下文复制，以及“在 Godot 中编辑”“独立试玩”“检查工程”。场景树、材质、参数和实际可视化编辑由独立 Godot 窗口承担。创建页面不是浏览器游戏编辑器；未保存说明在当前页面按项目保留，关闭或刷新页面前须点击“保存说明”。资源列表有界扫描，截断会明确显示。

Agent 源码接入由项目工作区持续建设。可选 `--agent-client-url <WORKSPACE_URL>` 指向已配置的平台工作区普通 HTTP(S) 页面；默认空地址时显示“项目工作区接入待配置”，不显示可点入口，不要求安装外部官方客户端。当前只准备或复制上下文，没有自动发送、会话绑定或已连接承诺。复制失败会展开可手动选择的文本；内容包含实际工程路径、说明、所选资源和固定资源导入检查方法，不包含临时 CSRF 令牌。

资源导入检查使用固定的 `--headless --editor --import` 入口；只有退出码和有界日志判据同时满足才显示本次检查通过。它不代表所有未引用脚本、玩法、画质、性能或存档通过，源码改动后必须重新检查。每条操作记录保留项目 ID 和运行 ID，不把其他项目的结果当作当前工程状态。

同一项目同时只允许一个本服务原生操作，全服务每类动作最多一个；工程编辑期间可在原生编辑器中试玩。忙碌准入仅覆盖本服务实际拥有的进程，不能证明外部启动或服务重启遗留窗口不存在。保存与关闭由原生窗口负责，网页不提供强停或通用保存退出协议。关闭页面不会停止原生窗口；停服务前自行保存并关闭，服务也不接管旧 PID。

页面只由独立 loopback 服务提供，与 Studio 共享样式，不修改生产网关或加入生产资源包。定向纯 Node 检查：

```powershell
& $node --test tests/frontend/test_creator_ui.cjs tests/frontend/test_orca_surface.cjs
& $node --check web/workspace/creator.js
```

真实项目创建/重启、引擎窗口、好坏导入检查、页面宽窄屏/明暗/键盘及项目工作区返回由验收负责人另行运行并记录命令、退出码和失败；Node 合同不能代替这些证据。

### 模块边界与新增代码

新增代码先找所属功能包。`http` 负责权限、请求处理与装配；`profiles` 负责用户配置与恢复编排；`sessions` 负责会话和观察；`workspace` 负责管理业务及同库事务；`execution` 保留受控执行生命周期；`integrations` 负责外部适配。共享 Windows Job 原语放 `platform/windows_jobs.py`，共享输入错误与路径判据放 `input_validation.py`，不设没有消费者的通用目录。

| 来源 | 允许的项目内部依赖 |
|---|---|
| sessions | 基础模块 |
| workspace | sessions、基础模块 |
| integrations | workspace、sessions、基础模块 |
| execution | workspace、sessions、基础模块 |
| profiles | workspace、sessions、integrations、基础模块 |
| installation | sessions 的窄身份/管道协议、基础模块；不依赖业务、配置或 HTTP |
| http | 上述功能的装配与公开接口 |

同域内 `workspace.validation` 不依赖 store/service，store 不依赖 service。项目和事项的关联判断继续使用原写连接和事务，不拆库或在检查后另开连接写入。包内 CLI 与兼容重导出保留功能边界，新内部代码引用真实实现，不通过动态导入绕过边界。

安装模块只有 HTTP 装配层可以调用；sessions、workspace、profiles、execution、integrations 和基础模块不得反向依赖它。`installation.manifest` 只用标准库，构建器与运行时共用；registry 不依赖 maintenance。完整产品在绑定成功后核基础闭包、持安装互斥登记 HTTP 与 profile、启动观察后释放，退出只清自己的 HTTP 活动记录。源码检出及普通 wheel 不登记这套安装；原生缺失或 pin 不匹配仍可管理并显示受限，基础闭包损坏会阻止启动。

安装记录只提供所属线索，维护重新核 OS 创建时间、SID/session、规范映像与 fileID，再用实际旧原 EXE 正常 status/stop；HTTP 或未知安装进程仍运行时阻塞。Inno 自有 EXE/DAT/MSG 交其卸载日志处理，项目不夺锁；卸载仅清精确自有管理文件，业务数据与未知资料保留。临时 bootstrap 和直接 OS 父链用于防错归属与并发，不宣称认证安装脚本、证明父锁所有者或抵御同 SID 主动伪造整个未签名产品。安装现场与全新 Windows 兼容结论须单独留实际证据。

额度 DOM 展示在 `web/workspace/quota.js`，观察动作处理在 `http/observation_routes.py`；主脚本、网关只委派相应职责。前端仍使用普通 Window 模块，依赖注入、DOM 合同、脚本顺序及独立代码审查共同约束；Python 导入检查不覆盖 JavaScript 或 SQL 的业务含义。

沙箱准备请求由 `http/sandbox_routes.py` 处理，权限原语归 `platform/windows_acl.py`，准备状态和恢复证据归 `execution/sandbox_preparations.py`。准备确认绑定目录 ID、对象身份、当前权限摘要和代次；执行、准备与恢复共用跨进程目录租约，目录租约先于配置状态锁。仅为项目根补充当前用户所缺的准备权限，不向子项传播用户授权；恢复仅在对象及当前权限与记录完全匹配时恢复该根 DACL，不撤销 DSH 后续持久沙箱标签。缓存和恢复证据留在本机 profile，不进入提交。

按[环境和验证](#环境和验证)准备本树的 editable 包与固定工具，执行[归属与依赖检查](#按改动选择验证)。要验证反向依赖能否被拒绝，另运行以下命令。

```powershell
& $py tests/e2e/verify_architecture.py --linter $lint --output work/architecture-check-unique
```

该命令要求新的证据目录，只复制 Git 候选中的 Python 源码，分别证明合法依赖可用、顶层/函数内/子模块/间接反向依赖会被拒绝。它不修改源树，不访问个人数据。工具不会自动安装或回退全局版本；Import Linter 固定 2.15，仅用于开发。规则采用官方 [forbidden 合同](https://import-linter.readthedocs.io/en/stable/contract_types/forbidden/)的后代及间接依赖检查，不靠宽泛 ignore 放过旧耦合。

文件归属检查只读候选路径；新增功能包、前端分组或构建单元须同时更新归属表与规则。秘密/媒体检查、业务测试和独立审查各有职责，不能用其中一项替代其余检查。


### Python 分发构建

本节说明分发模块的职责与 Python 包合同；每次新 EXE 的完整操作顺序只维护在 [Windows 构建流水线](../docs/guides/windows.md#构建与技术预发布)。

发行闭包的依赖归属与许可校验归 `tools/packaging/workbench_distribution.py`；Windows payload 组装归 `tools/packaging/desktop_payload.py`，稳定启动与维护入口归 `installation/maintenance.py`。engine 的 `config/scripts/distribution-record.mjs` 收集实际构建输入、外部文件与输出关系，由现有 runtime、mobile、SDK、Vite 构建脚本调用；新增脚本也须通过来源清单的精确成员校验，不扩大 HTTP 文件服务根。`tests/backend/test_workbench_distribution.py`、`test_desktop_payload.py` 覆盖 Python 合同；`tests/frontend/test_distribution_record.cjs` 与 `test_distribution_cross_tool.cjs` 验证 JavaScript producer 及跨工具输入。`tests/e2e/remote_device_acceptance.py` 是显式目标的现场验收入口，其合成测试归 `tests/backend/test_remote_device_acceptance.py`；源码单测不能替代公网与物理设备验收。

Windows 构建同时生成运行 payload 和同级 `session-panel-<version>-sources.zip`。对应源码归档不安装到用户目录；安装包中的 `SOURCE-AVAILABILITY.json` 记录准确文件名、大小、SHA256和源码成员索引。发布时必须将源码附件与安装器、校验和在同一版本中一并提供等效下载，不得只发布 exe。Git/SSH/终端文件及逐组件许可仍完整保留；缺失或篡改对应材料会阻断构建。原始模块图、包元数据和许可证据保留在 ignored build run，安装包只交付按摘要去重的完整许可文本与组件对应表，不能以精简交付记录替代构建期的闭包验证。每轮输出使用新目录，已有源码附件拒绝覆盖。

`pyproject.toml` 是产品版本的唯一来源，运行依赖只从根 `requirements.txt` 读取。`tools/packaging` 负责分发构建，不放业务逻辑；其工具依赖单独固定，不加入运行 requirements。完整开发测试中的构建合同也需要这些固定工具：

```powershell
.\.venv\Scripts\python.exe -m pip install -r tools/packaging/requirements.txt
.\.venv\Scripts\python.exe -m build --outdir work/python-package/dist
```

默认先生成 sdist，再从 sdist 构建 wheel。`BuildPy` 只复制 HTTP 白名单中的 HTML/CSS/交付 JS；`web` 保持唯一手写源，editable 不往 src 复制一份资源。新增静态资源须同时更新 HTTP 白名单、`tools/packaging/build_assets.py`、`MANIFEST.in` 和合同测试。wheel 不包含开发工具、测试、原生 EXE 或个人数据。包内 `source.py`、`remote_probe.py` 和 news worker 的真实 `.py` 是运行所需文件，不能只发字节码。标准 wheel 缺少原生后台时明确降级；完整 Windows 产品另有固定运行闭包。

隔离构建、离开源树安装、四个 CLI 的各自合同及实际 HTTP 资源验收由负责人留证；根目录可 import 不能替代这些验证。不要设置根 PYTHONPATH 掩盖漏安装。`build/`、`dist/` 和 egg-info 都是 ignored 产物，不提交 EXE 或安装包。

### 观察前端 TypeScript 开发

观察输入仅 `web/workspace/observation.ts` 与 `observation.types.d.ts`，manifest固定唯一输出 `observation.js`。资讯另用 `news.ts/news.types.d.ts`、`tools/typescript/news.manifest.json`，固定唯一输出 `web/workspace/news.js`。两配置为 `tools/typescript/tsconfig.observation.json` 和 `tools/typescript/tsconfig.news.json`，其中路径相对配置所在目录解析。两入口在 `tools/scripts/frontend_compile.cjs` 复用同一小型编译流程，每个目标分别核完整输入/输出与窗口出口，不接任意路径或动态manifest参数。两配置开严格检查、禁止 map/inline源码及声明输出，保持普通 IIFE/Window API；不引入 React/Vite/模块加载器。任务中心等现有 JS 保留独立归属。

使用[环境和验证](#环境和验证)中的 Node 24 和[日常检查](#前端日常检查)的固定编译器。修改 TypeScript 后运行对应命令并提交生成的 JS。

```powershell
& $node tools/scripts/build_observation.cjs typecheck
& $node tools/scripts/build_observation.cjs build
& $node tools/scripts/build_news.cjs typecheck
& $node tools/scripts/build_news.cjs build
```

验证已有交付物时直接做下方检查，避免先 build 覆盖手改痕迹。构建器使用 [TypeScript Compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API) 的完整诊断，`check` 只比对临时输出集合和字节。编译失败保留旧 JS，不自动安装或查找全局 tsc。源码、类型、配置、清单、包与锁、构建器及生成 JS 均须进入发布候选。

资讯 Node 合同使用合成DOM/时钟/来源投影，不能替代真实worker/HTTP/Edge验收。验收负责人可对自己已运行的合成profile执行 `& $node tests/e2e/verify_daily_news.cjs --base-url http://127.0.0.1:14401 --owned-fixture --output <本次绝对ignored证据目录>`；可选 `--legacy-base-url` 指向另一个自有legacy实例，`--synthetic-news` 只替新闻路由，以受控时间验证分组/摘要/过期与草稿。harness不建服务、不修改真实数据库；默认真实HTTP读取与合成新闻模式分别记证据，不把后者当真实公共源可用。真实待办写后隔离、失败采集清理与宽窄屏截图仍由验收负责人分别留证。

### 前端日常检查

普通页面、模拟 DOM 和工作台来源测试只需本树两份开发依赖。`tools/typescript` 固定 TypeScript 5.9.3，`tests/frontend` 固定 happy-dom 20.14.5 和 yaml 2.9.1。两处各用自己的 `package.json` 和 `package-lock.json`，不需要安装工作台和移动端依赖。

首次准备或按锁重装时，先核实两个 `node_modules` 都归本树且不是链接。[npm ci](https://docs.npmjs.com/cli/v10/commands/npm-ci) 会清空对应依赖目录。已有正确版本时跳过安装。沿用[已核验的工具路径](#环境和验证)，在专用会话中隔离 npm 配置。

```powershell
Get-ChildItem Env:NPM_CONFIG_* | ForEach-Object { Remove-Item -LiteralPath "Env:$($_.Name)" }
Remove-Item -LiteralPath Env:NODE_OPTIONS, Env:NODE_PATH -ErrorAction SilentlyContinue
$tsPreparation = Join-Path (Get-Location) 'work/frontend-observation/npm-ci'
New-Item -ItemType Directory -Path $tsPreparation -Force | Out-Null
$env:NPM_CONFIG_CACHE = Join-Path $tsPreparation 'cache'
$env:NPM_CONFIG_USERCONFIG = Join-Path $tsPreparation 'user.npmrc'
$env:NPM_CONFIG_GLOBALCONFIG = Join-Path $tsPreparation 'global.npmrc'
[System.IO.File]::WriteAllText($env:NPM_CONFIG_USERCONFIG, '')
[System.IO.File]::WriteAllText($env:NPM_CONFIG_GLOBALCONFIG, '')
& $node $npmCli ci --prefix tools/typescript --include=dev --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
if ($LASTEXITCODE -ne 0) { throw 'Fixed TypeScript preparation failed' }
& $node $npmCli ci --prefix tests/frontend --include=dev --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
if ($LASTEXITCODE -ne 0) { throw 'Frontend test preparation failed' }
```

`list` 只核对 Git 已跟踪和未忽略的新文件，不用安装依赖。新增 `tests/frontend/test_*.cjs` 默认进 `daily`。专项、辅助文件或新目录要先在 `tools/scripts/test_frontend.cjs` 登记。重复、失效或无归属的分类会失败。其余四条与 CI 前端作业一致。

```powershell
& $node tools/scripts/test_frontend.cjs list
& $node tools/scripts/build_observation.cjs check
& $node tools/scripts/build_news.cjs typecheck
& $node tools/scripts/build_news.cjs check
& $node tools/scripts/test_frontend.cjs daily
```

日常组缺固定依赖、启动错误或用例失败均返回非零。记录实际文件、用例数、耗时和跳过原因。模拟 DOM 结果不替代浏览器验收、工作台 Vitest、分发专项或设备测试。

仅维护者在新建包或审核升级时，使用上述隔离配置，在对应包目录运行 `& $node $npmCli install --package-lock-only --include=dev --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/`，再回仓库根核对包和锁的 diff、来源、完整性，确认没有本地自依赖。首次生成锁不传 `--prefix`，npm 10.9.8 曾生成 `file:` 自依赖。升级 happy-dom 或 yaml 时同时核对引擎根锁中的版本，重跑来源测试。

### 前端分发专项

仅在需要检查分发记录时串行运行 `test_distribution_cross_tool.cjs` 和 `test_distribution_record.cjs`。在本检出的 `web/workbench-engine` 及其 `mobile` 目录分别用 pnpm 12.14.0 按各自锁执行 `pnpm install --frozen-lockfile --ignore-scripts --config.enableGlobalVirtualStore=false --virtual-store-dir=node_modules/.pnpm`。安装前核实依赖目录归属和链接，安装后确保工作台根目录的 `node_modules/.pnpm` 可枚举。专项实际调用 esbuild、Vite 和 Python，移动端打包需要足够内存与临时空间。准备后回到仓库根目录执行。

```powershell
$env:PYTHON = $py
& $node tools/scripts/test_frontend.cjs distribution
```

若有经核验的正式许可输入，运行前将 `PACKAGING_NOTICE_INPUTS` 指向对应 JSON 文件。未提供时只跳过依赖该材料的完整移动端许可用例，须记录该缺口。缺少引擎或 mobile 依赖、内存耗尽均算失败。专项通过仍需另验安装与真机。

### Windows 原生观察开发

原生部分使用固定 Rust 1.97.1 x64 MSVC、rustfmt/clippy 和 Visual Studio C++ Build Tools。先在 VS Native Tools 环境进入项目。工具链首次准备是单独明确步骤，全部留在本检出 ignored `work/native-observer`，不修改宿主默认工具链或全局 PATH：

```powershell
$env:RUSTUP_HOME = Join-Path (Get-Location) 'work/native-observer/rustup-home'
$env:CARGO_HOME = Join-Path (Get-Location) 'work/native-observer/cargo-home'
$env:CARGO_TARGET_DIR = Join-Path (Get-Location) 'work/native-observer/target'
rustup set auto-self-update disable
rustup toolchain install 1.97.1-x86_64-pc-windows-msvc --profile minimal --component rustfmt --component clippy --no-self-update
```

已经准备好的检出不重复安装。普通构建入口只检查七个实际工具文件，缺失明确失败，不自动下载工具链、不回落宿主。各子进程继承固定项目 RUSTUP_HOME/CARGO_HOME/TARGET_DIR 与 RUSTUP_AUTO_INSTALL=0；项目 crate 可按 Cargo.lock 下载到项目缓存。不要手动用未隔离的 rustup/cargo 代替以下入口：

```powershell
.\.venv\Scripts\python.exe -B -X utf8 tools/scripts/build_observer.py fmt
.\.venv\Scripts\python.exe -B -X utf8 tools/scripts/build_observer.py test
.\.venv\Scripts\python.exe -B -X utf8 tools/scripts/build_observer.py clippy
.\.venv\Scripts\python.exe -B -X utf8 tools/scripts/build_observer.py build
& $node --test tests/frontend/test_observation_ui.cjs
```

应用 Cargo.lock 提交源码，EXE/PDB、安装 manifest、工具链和日志均不提交。产物固定在 `work/native-observer/install`；正在使用的后台应先通过其已核验 CLI 正常停止，再替换产物。HTTP 不搜索 PATH 中同名后台，不在请求中编译。`native/observer/protocol.json`记录跨语言字段与身份测试向量，`src/protocol.rs`为严格请求解析；修改协议必须同步 Python 消费与合同测试。消息协议为v2，profile身份哈希和管道命名空间仍为v1，避免同一profile并行两套采样者。升级须先用旧固定产物正常停止自有daemon再替换，身份/协议不匹配时明确失败。登记配置v3由Python唯一管理，原生只接收有界快照；原生schema变更由单一负责人维护后交Python消费。Rust 单元测试仅用纯输入和当前测试进程，不启动现场 Agent；真实管道/后台生命周期、可见窗口及浏览器验收另由验收负责人执行并留证。

从干净检出验收正常开发时，在上述安装和测试之后，用独立目录验证初始化与示例校验：

```powershell
$checkData = Join-Path (Get-Location) 'work/new-member-profile'
.\.venv\Scripts\python.exe -m control_everything.profile init --data-dir $checkData
.\.venv\Scripts\python.exe -m control_everything.profile validate-settings --file (Resolve-Path docs/examples/integrations/integration-settings.example.json).Path
.\.venv\Scripts\python.exe -m control_everything.profile import-settings --file (Resolve-Path docs/examples/integrations/integration-settings.example.json).Path --data-dir $checkData
.\.venv\Scripts\python.exe -m control_everything.profile status --data-dir $checkData
.\.venv\Scripts\python.exe -m control_everything.gateway --data-dir $checkData --port 14401
```

页面验收负责人打开本机 14401/workspace，登记自己创建的测试项目目录，确认任务/人工记录可保存、四项高级接入显示未配置；需要 Codex 时只登记自己的库或独立合成库。停止该实例再启动同目录，确认数据保留。启动服务和浏览器人工验收分别留证，不以单元测试替代。

浏览器 harness 另需已安装 Microsoft Edge，使用 Playwright Library。仅将 npm 依赖装入 ignored work/browser，根目录不增加 npm 构建层：

```powershell
& $node $npmCli install --prefix work/browser playwright
$env:NODE_PATH = (Resolve-Path work/browser/node_modules).Path
& $node -e "console.log(require.resolve('playwright'))"
& $node tests/e2e/verify_control_everything.cjs --fixture
& $node tests/e2e/verify_execution.cjs --fixture
& $node tests/e2e/verify_workspace.cjs --fixture
```

三个脚本均使用普通 require('playwright') 和 Edge 的 msedge channel，合成模式不会访问私人会话或真实执行 API。verify_profile.cjs 的 protocol/http 两种模式另需独立合成数据与临时 loopback 服务，由验收负责人按其参数配置。上述测试和 CI 不证明私人环境可用；失败、警告、跳过和缺环境都应保留。

采用 [Playwright Library](https://playwright.dev/docs/library) 的已有脚本入口；不为这次迁移另建测试框架。npm 的 [prefix 安装](https://docs.npmjs.com/cli/v11/commands/npm-install/) 将依赖留在工作目录，Node 的 [NODE_PATH 查找](https://nodejs.org/api/modules.html#loading-from-the-global-folders) 仅在当前验证进程环境中设置。

清理时先列明本轮新建的临时目录和进程；仅移除已确认归属的一次性产物，保留验证日志、迁移备份和用户数据。不得递归清空整个 work/、docs/ 或 videos/，也不得清理其他任务内容。

## 协作和交接

### 管理库与离线迁移验证

本版源码新库使用 schema 19，新增事项比较、候选及定向意见三张表。标签 `v0.1.0a21` 的源码为 schema 18。profile 配置独立兼容 v1 至 v5。备份按源库版本生成，本版接受版本 1 至 19，恢复保留原结构。停用相关实例后，按[导入与恢复](../docs/guides/usage.md#导入旧记录与恢复)核对 `status` 或 `restore` 输出。结构 1 至 18 显示 `migration_required` 时，运行 `& $py -X utf8 -m control_everything.profile migrate-tasks --data-dir '<绝对目录>'` 备份并升级。版本依据见 [task_schema.py](../src/control_everything/workspace/task_schema.py)、[profile_import.py](../src/control_everything/profiles/profile_import.py) 和 [task_migration.py](../src/control_everything/profiles/task_migration.py)。

任务事项本体写入task_items，tasks/todos仅为保留原ID的只读视图；运行、派发、交付与审核分别保存到所属账本。所有管理连接严格核schema后注册无副作用writer版本函数，固定DML guards拒旧连接误写；这是版本兼容机制，不是对恶意DB编辑的安全认证。项目写入及事项写入要在同一事务失效列表revision，不能只修改项目归档状态而接受旧分页。

迁移的SQLite一致备份在写事务外取得，EXCLUSIVE内重核源事实后逐条DDL/复制/校验/更新版本并提交，不能用executescript隐式提交。失败回滚并保留备份；回退旧程序前先 `preserve-tasks` 保全当前管理库，再恢复旧备份到新目录，不覆盖新库。保全不会将新运行或交付语义反写为旧版本格式。备份包含私密路径和管理数据，不提交。

实现者仅运行经代码核过的无listener合成合同；真实旧连接/多进程停写、CLI迁移恢复回退、HTTP/Edge以及全量discover由验收负责人承接并保存全部退出码、失败和清理收据。纯单测入口为 `tests.backend.test_task_store` 与 `tests.backend.test_task_migration`；它们只操作TemporaryDirectory，不是用户迁移验收。

1. 在本机任务记录中写明目标、范围和实际验证结果；开始和结束均核对 `git status`、diff，注明未验证项。
2. 当前快速开发不强制 PR、独立审查或等待远端 CI；界面变更先在 develop 提供真实预览，项目主导者确认后才合入并推送 main。需要并行隔离时再使用分支或 worktree；共用工作树先协调文件归属。
3. 执行与改动相称的本地验证；每次迭代独立提交，信息说明原因。代码、数据迁移和发布仍需各自实际验证，不能把未运行的检查称为通过。
4. 按任务授权提交和推送。使用显式文件清单暂存并检查 staged diff，推送前检查上游和完整 outgoing commit 区间。不要将别人的未提交改动混入自己的提交。

提交和推送遵循当前任务授权。产品宣传只使用项目主导者选定的成片，通过 GitHub 视频附件供首页播放；不将媒体制作资料加入源码提交，也不删除本机媒体草稿。项目源码与文档采用 [MIT 许可证](../LICENSE)，再分发时保留版权和许可声明；第三方依赖仍遵循各自的许可证。

## 内容和秘密检查

安装固定的官方 Gitleaks 8.30.1 Windows x64（下载资产 SHA-256 核验后才解压，不修改 PATH）：

```powershell
pwsh -File tools/scripts/install_gitleaks.ps1 -Destination work/tools/gitleaks-8.30.1
& $py tools/scripts/check_repository.py changes --base '<base-commit>' --head '<head-commit>' --report work/checks/changes.json
```

安装命令只运行一次，安装器拒绝覆盖已有目录。后续复用已校验工具；若选其他 ignored 工具目录，检查命令加 `--gitleaks <该目录/gitleaks.exe>`。升级须重新核实官方版本和资产校验值。

`changes` 检查 base..head 全部新增提交中逐提交新增行，个人路径或秘密先加入再删除也会阻断。普通提交对比父树；合并提交检查相对各父均新增的隐私命中，避免把同步 base 已有值当作新引入，侧支新值仍由其引入提交检查。Gitleaks 扫描同一完整区间，并显式使用 `--diff-merges=first-parent`，覆盖仅在合并解决冲突时加入的秘密。报告记录 base、head、merge_base 及每项隐私命中的 commit，兼容 PR 分支创建后 main 又前进的情况。未修改的旧个人值不阻断普通 PR；改名保持的旧内容不算新增。将占位值换成真实提交。首次推送的全零 before 不能用作 base，应以 `--from-root --head '<head-commit>'` 检查全部可达历史。缺失 ref、无共同历史或空区间会失败。

`docs/` 只发布经过核对的架构、使用和开发文档及通用示例。新增公开文档时，同步更新 `.gitignore` 的放行清单、`check_architecture.py` 的归属清单及 `check_repository.py` 的 `PUBLIC_DOCS`；公开文档仍须执行隐私与密钥扫描。`docs/current/`、其他未放行文档和 `videos/` 制作资料只留本地，不能以项目文档名义提交开发过程记录。.gitignore 不会自动取消旧文件跟踪，发布负责人须核对最终跟踪清单且保留本机原件。`videos/` 下已有 `.md`、`.json`、`.mjs` 文本仅在 `changes` 模式的原路径修改中进入完整扫描，仍受嵌套目录、私人文件、二进制和隐私/秘密检查约束，新增、改名或复制到该目录的内容及媒体仍禁入。

未提交文件用严格的 `release` 模式，不虚构 changes 提交范围。手写一个 ignored JSON 清单，`files` 列出本次准备发布的全部相对文件路径，`excluded` 明确记录未纳入的路径（可为空）：

```json
{"files": ["AGENTS.md", ".github/CONTRIBUTING.md"], "excluded": []}
```

```powershell
& $py tools/scripts/check_repository.py release --manifest work/checks/candidates.json --report work/checks/release.json
```

示例只检查两个文件。完整候选从 `git ls-files -z` 开始，核对 `git status`，去掉已确认删除的文件并逐项加入本次新增文件，不扫描 ignored 目录。核对 `included/excluded/blocked`，排除文件或只列变更时只能报告子集结果。发布前另核历史区间及模块、资源和文档闭包。

检查器拒绝禁入文件、媒体、二进制、空候选、越界或链接路径；Windows 路径组件尾点/空格会被拒绝，规范长路径还会再次检查禁入规则，8.3 短名不能绕过。它不会读取禁入文件内容，仅对候选复制出的文本运行 Gitleaks，不扫描工作区私人数据。隐私规则覆盖绝对 Windows 用户/工程路径、Unix 个人 home 和普通/转义外部 IPv4，允许 loopback、文档保留地址和明确占位。该有限检查加 Gitleaks 不能证明不存在所有敏感信息。报告仅含规则、相对位置和哈希，写入 ignored `work/`；不要将原始扫描日志或报告作为公开 artifact。

按退出码和总状态判断结果。摘要分列禁入候选、隐私命中、未解决的 Gitleaks 命中、扫描器状态与范围或工具错误。`gitleaks=completed` 只表示扫描器完成。事件或范围无效、报告写入失败、工具缺失和扫描异常均返回非零。复核明细时在本机按同一范围重跑，公开记录只保留类别与必要的相对位置。

发现真实秘密先由持有人撤销或轮换，公开记录只留类别和位置。当前树清理、当前候选、待推送提交及既有历史是四种范围；改当前文件不等于清理历史。历史改写、强推和删除分支仍须明确授权。

## 自动源码检查与发布

`repository-checks` 对 main/develop 的推送及目标为这两个分支的 PR 自动运行 `frontend-tests`、`windows-tests`、`architecture-boundaries` 和 `new-content-checks`。[前端日常检查](#前端日常检查)与后端分作两个独立作业，后端失败不会阻止前端运行。前端自身准备或编译检查失败时，须注明日常组未执行。后端测试步骤按 [Python UTF-8 模式](https://docs.python.org/3.12/library/os.html#python-utf-8-mode)设置 `PYTHONUTF8=1` 并使用 `-X utf8`；先创建并解析本检出的 `work/ci-tests/tmp`，仅在该步骤给测试进程及子进程设置 `TEMP`、`TMP`、`TMPDIR`，避免 runner 的区域编码和 8.3 短路径影响测试，不修改用户或系统环境。手动 `workflow_dispatch` 额外运行 `release-readiness`，以 `release` 模式检查该提交完整跟踪树的内容，不包含分发专项、安装、真机或发布验收。自动触发不等于已配置合并必需检查；本地或远端未执行的检查不能记为通过。

`check_ci_changes.py` 从事件文件取得检查范围：push 扫描推送前后之间的全部提交；新分支首次 push 用明确的 `--from-root` 扫描全部可达历史；PR 从事件记录的基分支 SHA 检查到本次检出的合并提交，要求合并恰有两个父提交、第二父提交等于事件 head，且事件 base 是第一父提交或其祖先，基分支前进后仍保留原扫描起点；手动运行检查所选提交与其第一父提交，根提交同样显式扫描。范围缺失、SHA 不合法或 checkout 不匹配时失败，不缩小成最近一个提交。区间内曾加入又删除的内容仍受检查，完整候选检查不能替代历史检查。

权限为 `contents: read`，checkout 不保存凭据，PR 使用普通 `pull_request`；不上传包含扫描明细的报告。只有源码测试和架构检查取消同一事件/分支的旧运行，内容检查保留每次推送的完整区间。该安排采用 [GitHub 的事件与合并提交语义](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)，不使用可向外部分支暴露写权限的 `pull_request_target` 执行待审代码。

main 的防强推、防删分支和必需检查以实际生效的远端规则为准。调整后重新读取核对，变更多人协作门槛须由项目主导者另行决定。

安装器发布仍是单独的手动操作，实际产品构建与验收要求见[Windows 安装与维护](../docs/guides/windows.md)。日常快速提交不代表已发布安装器，也不替代发布验收。

## 源码与测试目录

后端生产源码在 `src/control_everything`，业务按 `http`、`sessions`、`workspace`、`execution`、`profiles`、`integrations` 组织，安装维护归 `installation`，Win32 适配归 `platform`。普通管理页面使用 HTML/CSS 和脚本，资源源码放在 `web/sessions`、`web/progress`、`web/workspace`、`web/product`，构建 wheel 时按 HTTP 白名单收进包内；Python 管理服务直接消费已交付 JS，无需 Node、npm 或现场编译。内置 React/TypeScript 工作台唯一源码在 `web/workbench-engine`，单独构建并随完整 Windows 产品装配，不纳入普通 wheel。原有页面和资源 URL 保持不变，例如 `/workspace.js` 对应物理文件 `web/workspace/workspace.js`；独立产品介绍页 `/product` 对应 `web/product/index.html`。

本机观察与每日资讯分别以 `web/workspace/observation.ts`、`news.ts` 和邻近类型声明为手写源码，两个 JS 为同一固定 TypeScript 5.9.3 的生成物；其他模块继续手写 JS。修改对应 TS 后运行 `& $node tools/scripts/build_observation.cjs build` 或 `& $node tools/scripts/build_news.cjs build`，连同生成 JS 提交，再用对应 `check` 比较完整字节；不要手改生成物。工具准备与验证见[前端日常检查](#前端日常检查)。原 URL 和普通脚本相对顺序保留，新 `/news.js` 在页面主脚本前加载，不增加常驻 Node 服务。

测试按 `tests/backend`（Python）、`tests/frontend`（纯 Node 合同）、`tests/e2e`（浏览器/协议 harness）和 `tests/fixtures`（合成替身）归类。新增功能放入所属功能目录，测试按类型放置；详细职责与验证命令见 [参与开发](CONTRIBUTING.md)。源码 CLI 统一为 `& $py -m control_everything.gateway` 等新包名命令，内部代码直接导入功能包实现。

公开接入样例放在 `docs/examples/integrations`，旧格式导入样例放在 `docs/examples/legacy`；TypeScript、架构检查和远端 reader 的开发配置分别放在 `tools` 的对应目录。根目录保留项目入口说明、共同依赖及工具自动发现需要的配置；`src/control_everything` 是后端 Python 包名，功能继续按所属子包开发，产品显示名称不改变导入和 CLI 合同。实际 profile、数据库和日志不属于源码树，不随目录整理搬迁。

多人开发同时检查文件归属与 Python 依赖方向；新增构建单元须连同规则和指南审查。HTTP 网关和页面主脚本负责装配，完整业务处理及展示放入所属模块。检查命令、允许依赖和合并要求见[参与开发](CONTRIBUTING.md#模块边界与新增代码)。

| 组成 | 使用边界 |
|---|---|
| Python 管理后端与前端资源 | 基础管理必需，负责项目、事项、进度与管理数据 |
| Rust 原生观察后台 | Windows 标准安装必带；源码/wheel 缺少原生程序或运行故障时明确显示受限，基础管理仍可用 |
| Codex 元数据库、项目文档来源 | 用户按需登记；不配置也可人工管理，不自动读取私人来源 |
| SSH/远端 reader、终端、工作台、个人启动器 | 按需接入；终端依赖远端，工作台依赖终端，启动器可独立启用 |
| 公开资讯与官方额度 | 资讯按源容忍超时；额度仅显式查询，未配置账号不影响管理 |
| 固定 Node 运行时与内置工作台 | 标准桌面包内置，由平台构建和管理，不要求另装官方客户端 |
| TypeScript、Rust 编译器、浏览器测试工具 | 开发或验证工具，普通用户无需安装 |

项目开发复用内置工作台的宿主 Agent 探测和选择，启动取决于宿主已安装并配置的能力。平台持久记录任务与会话绑定，实际交付仍需人工验收；外部程序注册为可选接入。`web/workbench-engine` 是标准桌面包的运行组成，固定来源单独构建并验证分发闭包，不进入普通 Python wheel。仓库中的 `tools/scripts/orca_preflight.py` 及其测试保留为历史离线预检工具，不能替代当前构建和实际会话验收。

公开接入样例放在 `docs/examples/integrations`；`docs/examples/legacy` 的 [项目登记样例](../docs/examples/legacy/progress-registry.example.json) 和 [人工进度样例](../docs/examples/legacy/progress-manual.example.json) 说明仍受支持的旧记录格式，供显式导入时参考。正常使用的数据保存在所选 profile；整理样例不会移动源码旁已有的私人文件。固定 TypeScript 配置与编译器清单位于 `tools/typescript`，远端正文 reader 的依赖单独位于 `tools/remote-reader/requirements.txt`；本机依赖仍使用根 `requirements.txt`。

## 验证与撤销

按[环境和验证](#环境和验证)执行 Python 测试，按[前端日常检查](#前端日常检查)核对交付物与日常组。分发专项单列。验收负责人另按上文 Playwright 与 Edge 的环境要求执行浏览器 fixture，结果与单元测试分别记录。

真实 SSH 补绑、独立 SDK 合成链/空结果对照、选中真实 UUID 分页、Edge 桌面/360px、真实 focus 和 Codex 加载由协调者分别承接。fixture 自证不代表这些已验收；详细状态与所有失败保留在本地开发记录及 ignored `work/`，不提交仓库。

Ctrl+C 停网关即可停本批查询，原 Claude/SSH/Zellij 对话继续运行。代码回退需与对应 profile 版本配套，先保留备份，再在另一个空数据目录恢复并验证；真实 MCP 回退仅撤销本 server 表并由用户重载。删除本地 `.venv` 或远端 reader `.venv` 前确认绝对路径和本批归属。保留研究、方案和实施报告；不删除远端 `.claude`、项目或 Workbench。已经切换的 pane 由用户自行切回。

项目工作空间由 `web/workspace/project-space.js` 负责项目导航、全部事项、待处理和会话展示，任务编辑与分页继续复用 `task-center.js` 的同一份事项。`attention` 查询范围在数据库分页前筛选人工状态为阻塞或待验收的事项；进程运行和普通待办不属于该范围。`workspace.js` 负责装配。

项目“协作监控”由 `workspace/monitor.py` 提供同库只读、项目过滤后的分页快照；`web/workspace/project-monitor.js` 管理页面与请求生命周期，`monitor-model.js` 区分业务事项、最新认领、受控执行记录和外部会话元数据，`monitor-scene.js` 绘制，`monitor-art.js` 保留上游字符艺术及完整许可。最近活动窗口不承诺无损事件续传，执行结束不代表人工验收，外部会话活动未知；内部运行时未接通时明确显示，不另开 SDK 会话或读取私人日志。切页和后台停止绘制及轮询。合成合同运行 `& $py -X utf8 -m unittest tests.backend.test_project_monitor tests.backend.test_packaging`、`& $node --test tests/frontend/test_project_monitor.cjs tests/frontend/test_monitor_scene.cjs tests/frontend/test_project_space_ui.cjs`；真实页面和未来内部运行时来源分别验收，不用合成预览代替实际接通。

本机 Codex 项目适配器为 `sessions/codex_desktop.py`：只读显式来源及相邻桌面配置，先合并归属再分页，不按目录合并项目。旧 `codex_index.py` 与六字段、12 条接口保持兼容。内部完整快照不直接返回工作台首页；会话页通过 `/api/workspace/codex/sessions` 分页获取。外部项目使用来源实例与项目 ID 的稳定身份，只读刷新不写管理库；用户显式加入时先在同一事务内保存项目、目录及规范 `codex` 来源标记，后续事项仍在同库事务内校验保存。标记复用已有管理表与备份闭包，schema 和 manifest 版本保持；手工项目保存拒绝该来源，已有外部项目也不得通过伪造来源覆盖。来源陈旧、读取不完整或归属冲突不得授权新关联，原事项状态编辑须保留。


项目接入由 `sessions/project_sources.py` 提供固定三来源只读元数据，`workspace/project_selection.py` 负责显式加入和移出，`profiles/workbench_settings.py` 保存许可与移出意图，`http/onboarding_routes.py` 只装配请求。`/workspace-admin` 的高级来源及历史项目接入流程位于 `web/workspace/onboarding.js`，由对应管理页协调刷新，不接管内置工作台的原生 AddRepoDialog；资源必须同时纳入 HTTP、MANIFEST 和 build_assets 白名单。合成合同：`& $py -X utf8 -m unittest -v tests.backend.test_project_sources tests.backend.test_workbench_selection tests.backend.test_onboarding_routes` 与 `& $node --test tests/frontend/test_onboarding_ui.cjs`。真实产品启动和浏览器验收另由验收负责人留证。


### 新闻阅读器

Studio 首页和手机菜单通过 `#news` 进入 AI 热点榜，由 `news-surface.js` 挂载。来源管理复用 `news-settings.js`。下述阅读器界面和采集契约供维护旧版本及现有客户端使用，相关代码位于 `web/workspace/news-reader.*`，蜘蛛动画在 `news-spider.js`。`news-browser.js`、`news-public-embed.js` 是仅服务端执行的浏览 worker，按白名单入包。普通阅读和 RSS 无需 Node。

“来源与更新”支持内置来源启停、公开 HTTPS RSS/Atom/RSSHub 订阅地址、分组及包含/排除关键词。不连接私网、localhost、带凭据地址或自签名服务，不自动部署 RSSHub。来源关键词筛选会影响阅读视图以及热点榜的入选范围，停用来源保留旧内容；已读、收藏、归档仍使用当前浏览器按 reader 身份保存的阅读记录。订阅正文按源实际内容展示；摘要不会被标为全文，自定义来源不自动抓取任意网页正文。

阅读器的可选更新计划默认关闭，热点榜依照其固定频率读取已启用来源。启用阅读器计划时明确选择间隔频率（15 分钟至 7 天）或每日时刻与时区。计划更新“来源与更新”中启用的来源；专栏编辑器中的来源继续按需刷新，手动刷新仍包含专栏缓存。公开浏览采集须另外选择纳入计划、主题和关键词。计划由服务启动恢复，关闭网页仍执行，服务退出即停止；重启后错过多次只合并一次。保存设置与执行成功分开，界面显示下次、上次和失败状态。同一 profile 只允许一个服务写入；订阅批次与浏览采集共用一个执行槽，繁忙的手动请求不会排队，未核验进程清理时停止新采集。升级或回退前先停止该 profile 的旧服务，旧版本不能识别新 owner 锁。

阅读列表默认按上海时区的当天发布日期筛选，发布说明缺发布日期时使用更新时间，HN 使用收录时间；抓取时间不会把旧文变成今日新闻。可从日期选择或空态“查看历史”切到全部，不删除历史或收藏；页面跨午夜自动更新。卡片取已有正文首个自然段作预览，只用“图文/文章”标识媒体类型；来源旁蓝点为未读，空心灰点为已读，阅读标记继续保存在账号/阅读器作用域内。未知正文先读取再打开，确认仅有失败摘要的条目按内容签名从列表隐藏，正文更新后可恢复；不会把错误/重试小字留在正文里。采集时间与来源告警不占阅读页底部，文章操作保留已读、收藏、归档。主标题与正文用颜色/字号分层；Trafilatura 适配保留多级标题、引用、代码及缩进，仍用纯文本 DOM 展示，旧缓存不强制迁移。新闻采集没有 AI 模型调用，正文预览也不是 AI 总结；中文切换仍使用本地翻译模型。

采集窗口将配置与状态分开：开始前设置关键词和主题，进行中仅展示 CSS/SVG 流光动效、一个当前状态和必要操作，结束后显示真实内容数量，可重新设置并采集。已知阶段总量时展示真实百分比，未知时不伪造百分比；保存阶段等待服务端合入结束。来源保留在文章卡片与原文信息，不在状态窗口展示来源列表、日志或回放入口；后台事件与调试截图接口保留，普通界面不请求截图。明暗与窄屏可用，关窗仍继续采集，但状态动效在关窗、切后台、终态和减少动态偏好下停止。蜘蛛默认隐藏，显示选择按阅读器与远程账号范围保存；隐藏不挂载或暂停动画，阅读与采集继续。

关键词采集的 AI Coding/Agent/模型主题优先匹配量子位、少数派 RSS，有匹配时不再请求海外来源；普通采集直接解析国内来源的静态正文，不加载页面脚本，需要步骤截图时才打开完整页面。每批最多 20 篇，所选 profile 已采集的正文/完整订阅内容先按 URL 排除，后续采集继续未收集文章；仅有摘要的文章仍可重试原文，固定 RSS 标题不算已采集正文。量子位订阅不足一批时最多读取四页，重复分页停止，不假定其他来源支持分页。无匹配时再读取 Peter Steinberger/Anthropic 或 DeepMind/OpenAI 对应订阅；Claude 使用官方 Atom，Tibo 保留作者原文入口，显式 X 链接沿用公开嵌入。英文常用主题词同时匹配对应中文词，不把作者预设当成本次全网搜索结果。每次原文访问使用独立 Page，避免残留导航干扰；同域订阅重定向有界处理，原文受限时保留带范围标签的来源内容/摘要。页面无发布日期时保留订阅发布日期，Atom 更新时间独立展示，无关键词匹配按正常空结果处理。固定 RSS API 与其既有来源保持兼容。

后端 `workspace/news_reader.py` 管理所选 profile 的 `news-reader/` 数据，`news_research.py` 管理单槽、有截止时间的独占浏览进程，`news_article.py` 提取固定来源正文。HTTP 装配在 `http/news_reader.py`，沿用 Host、Origin、client header 和 CSRF 校验。截图经带权限头的 fetch 转为 Blob 显示。研究数据、模型、截图和个人工具路径不提交。

普通安装包含固定版本的正文提取器；本地翻译额外依赖通过 `& $py -m pip install -e ".[news]"` 安装。RSS/Atom 内联内容按纯文本保留，原文受阻时回退到订阅源内容并说明是否截断；HN 只对服务端已收录的链接提取正文，仍校验公共 DNS、HTTPS 和同域跳转。页面显示具体失败原因，手动重新读取可绕过失败冷却，不丢失已有成功缓存。完整 Windows 产品的浏览采集复用包内固定 Node 与引擎锁定的 `playwright-core` 1.64.0，后者由 `config/scripts/orcad-playwright-core-package.mjs` 精确导出并纳入原分发所属与许可核验；HTTP 装配仅从已验证产品清单注入路径，不回退系统 Node 或全局 `NODE_PATH`。Windows 使用本机 Edge 的临时隔离 context。源码开发模式仍可通过 `CONTROL_EVERYTHING_NEWS_NODE` 指定 Node，并按标准 Node 模块解析加载开发 Playwright；其他平台的浏览器依赖按官方说明准备。依赖缺失时保留已有新闻并返回明确不可用状态。

`& $py tools/scripts/prepare_news_translation.py --data-dir <PROFILE_DIR>` 下载校验后的公开英译中模型；默认模型目录为默认 profile 的 `news-reader/translation-model/translate-en_zh-1_9`，使用其他 profile 时通过 `CONTROL_EVERYTHING_NEWS_MODEL` 指定已准备的模型目录。模型只在用户切换中文时载入，不自动下载或调用云翻译。

定向验证：

```powershell
& $py -X utf8 -m unittest -v tests.backend.test_news_reader tests.backend.test_news_article tests.backend.test_daily_news_http tests.backend.test_packaging
& $node tests/e2e/verify_news_reader.cjs
& $node tests/e2e/verify_news_sources.cjs
& $py tools/scripts/check_architecture.py layout
& $lint --config tools/architecture/importlinter.ini --no-cache --no-logo
```

E2E 使用明确标记的合成页面，截图保存在 ignored `work/news-reader-tests/`；真实 RSS、X 官方嵌入和本地翻译另行记录实际结果。公开嵌入的节选和媒体失败不代表完整线程或稳定全量抓取。

### 账号与认证界面资源

账号与设备展示模块为 `web/workspace/account-device.js`，Studio、独立 `/remote` 与 `/desktop` 共用；本机精确提供 `/remote/account-device.js`、`/remote/remote-account.css`。中央站点的 `remote-ui` 目录只复制 `web/workspace/` 中 `remote-account.html`、`remote-account.js`、`remote-account.css`、`account-device.js`、`ui-theme.js` 五个源文件，保持同名。Caddy 仅以 `/remote`、`/remote/` 两个文档别名提供 HTML，并精确提供 `/remote/remote-account.js`、`/remote/remote-account.css`、`/remote/account-device.js`、`/remote/ui-theme.js`；不开放 `/remote/*` 或直接 HTML URL。既有设备代理与 hub 静态授权范围不因此扩大。该样例需要部署负责人在自建现场核验，源码检查不代表已重载 Caddy。

`web/workspace/identity-theme/control-everything/login/` 仅维护 `theme.properties`、`resources/css/studio.css`、`messages/messages_zh_Hans.properties` 三个身份服务部署资产。sdist 显式保留三文件，Python wheel 与 HTTP 资源不包含主题；不把主题目录当文件服务根。新增 properties 必须逐文件登记并经过内容/秘密检查，不能按目录豁免。

### 管理界面主题、字体与确认资源

普通页面共用 `web/workspace/ui-theme.js`，确认原语为 `ui-dialog.js`，Studio 导航壳为 `studio-shell.js`。网关精确提供 `/ui-theme.js`、`/ui-dialog.js`，Studio provider 提供 `/studio-shell.js`；三个文件同时列入 `build_assets.py` 和 `MANIFEST.in`。独立创作服务仅增加 `/ui-theme.js`；新闻 provider 保留原资源表，由网关提供共用脚本。静态 Studio 预览精确提供三脚本，仍无业务 API。

普通文档在 head 用外部同步 script 的 `data-ce-theme-key` 声明该页既有 key；`CEUITheme.pageTheme` 是早读生成的同一个只读 controller 引用，消费者复用它 mount，并在页面退役时 dispose。远程元数据与 context 必须先冻结，再读任何存储。BFCache 恢复时不复用已 dispose 的 controller；不新建主题 key、另一份 store 或跨账号广播。集成 React 页面沿自己的 authority 与 document-theme，不能再加载普通主题 helper。`ui-dialog.js` 应先于 onboarding、agents、project-space，`studio-shell.js` 先于 studio-preview；确认样式在已加载的 `workspace.css`，不注入 inline style 或新增 CSS URL。

管理正文使用 Geist 与系统中文 fallback；终端、代码、diff、技术标识保持自己的字体。唯一字体源为 `web/workbench-engine/src/renderer/src/assets/fonts/Geist-Variable.woff2`（69436 字节，SHA256 `e24cec106619c03f0b3519e31b9bc55e0d5e926b6a95b8d798cd8cef215b1505`），完整许可在 `web/workbench-engine/licenses/Geist-OFL-notice.md`。`tools/packaging/build_ui_font.py` 只替换两个既有资产的标记块，不手写另一份字体、不新增 HTTP 字体 URL。普通 helper 将标记块中的 base64 解码为原字体 bytes，以 `FontFace` 的 BufferSource 供给，适配现有禁止 inline script 与 data 字体 URL 的 CSP；不放宽策略。登录 CSS 继续使用同一字节生成块与父 `keycloak.v2` 主题，父 CSP 下的字体加载须现场验证。

从源码检出目录运行（使用显式 Python/Node 24）：

```powershell
& $py tools/packaging/build_ui_font.py build
& $py tools/packaging/build_ui_font.py check
& $py -X utf8 -m unittest -v tests.backend.test_ui_font_assets tests.backend.test_identity_theme tests.backend.test_packaging tests.backend.test_creator_http tests.backend.test_architecture
& $node --test tests/frontend/test_ui_theme.cjs tests/frontend/test_ui_dialog.cjs
```

`build` 后连同两资产的生成块检查 diff；`check` 不写文件并核完整原字节与 OFL。登录固定三资产、中央固定五文件、实际字体加载、两 Shadow 焦点和权限写入分别验收；纯单元不证明真实部署。`tests/e2e/verify_workbench_interactions.cjs` 属于隔离产品预览验收，新闻 harness `tests/e2e/verify_news_reader.cjs` 使用全部路由截获的合成数据及原新闻 CSP；两者由验收负责人运行并保留浏览器报告。
