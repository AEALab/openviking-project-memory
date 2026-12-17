# OpenViking Project Memory

这是基于 OpenViking Codex memory plugin 0.7.7 的社区扩展版，npm 包名为 `@haowux/openviking-project-memory`，当前源码的 npm 包版本为 `0.4.0`，内置 Codex（`0.7.7-project.9`）、Antigravity / T3 Code（`0.7.7-project.10`）与 Claude Code（`0.7.7-project.11`）三端适配插件。支持按工作目录选择单库或双库读取，写入仍按项目隔离，支持 Codex、Claude Code、Antigravity 与 T3 Code。本包不是官方发布版。

包内提供完整插件源码、测试、安装目录描述和配置模板。没有任何使用者的真实 Key、个人路径、团队内网地址、会话记录或记忆数据。

## 使用前需要什么

- 支持本地 marketplace、插件 hooks 和 MCP 的 Codex。
- Node.js 22 或更新版本；运行 `node --version` 和 `command -v node` 核对版本、实际路径。
- 至少一个可访问的 OpenViking 服务和对应 Key；可以只有团队库，不要求个人库。使用两库时需配置两个有效来源。服务需支持本插件使用的 REST 接口、`/mcp` 和 `viking://~` 别名。

不需要构建。npm 安装器使用 `smol-toml` 合并 Codex 配置；插件运行时代码本身没有 npm 依赖。本包不会安装或启动 OpenViking 服务，也不提供任何服务访问凭据。

本文命令面向 macOS/Linux；Windows 用户需要自行替换命令、路径和权限设置，尚未验证 Windows 安装流程。

## 推荐：通过 npm 安装

以下是正式发布后的常规安装命令；当前 npm 安装不包含本地测试版的新向导。先确认 `codex` 命令可用，退出 Codex 桌面应用，再运行：

```sh
npm install -g @haowux/openviking-project-memory
```

全局安装时自动注册本地 marketplace、安装插件并配置独立 MCP，无需克隆仓库或执行第 1、3、4 节的手动安装步骤。本地测试版首次注册时，插件和独立 MCP 默认关闭，直到向导确认启用范围；重新安装保留用户原有开关。已有的原版 `openviking-memory@openviking` 条目会被禁用，避免两组 hooks 重复捕获。

首次没有连接配置时，在 macOS/Linux 的交互终端全局安装完成后会直接进入完整配置向导。向导直接使用控制终端，即使 npm 隐藏安装脚本输出，也能看到并回答问题。

已有连接文件或环境变量配置时，安装过程继续保留，不重复询问，也不覆盖损坏文件；不会自动改默认库或项目规则。需要检查或修改时运行：

```sh
openviking-project-memory setup
```

向导先显示当前配置，再提供四个入口：`1` 配置库连接、全局默认和项目规则、`2` 调整项目规则与全局启用状态（复用已保存的库）、`3` 保留当前配置并退出、`0` 取消并退出。入口 `2` 保留库连接和全局默认读取方式，可调整全局默认启用范围和逐个项目规则。完整配置步骤如下：

1. 选择仅个人库、仅团队库或个人 + 团队，填写各库的 URL 和 Key。个人/团队表示用途，与服务部署位置无关；仅团队库不需要个人库。Key 输入隐藏，已有 Key 可回车保留。
2. 单库可选“所有项目使用”或“仅指定项目使用”。双库直接选全局默认用法：使用个人库、按需指定项目使用团队库；使用团队库、按需指定项目使用个人库；或全局默认关闭记忆，再按项目开启并选择个人库或团队库。关闭全局默认会保留已有项目显式开启的设置。全局默认连接保存为 `~/.openviking/ovcli.conf`。
3. 设置全局默认读取方式：分开读取 `separate`（只读当前使用的库，推荐），或一起读取 `combined`（同时查询个人库和团队库）。一起读取仅在配置两个库时可选；写入始终只进入当前使用的一个库。已有读写目录规则会明确询问保留或清除；清除不删除项目自身的独立连接或开关。
4. 逐个输入多个项目的绝对路径（支持 `~/`）。项目菜单为 `1` 已保存的个人库、`2` 已保存的团队库、`3` 跟随全局默认、`4` 另一自定义连接（高级）、`5` 关闭、`6` 保留现有项目设置；未配置的库不显示。完整配置选择仅指定项目使用时，至少明确开启一个项目。共享选库在用户级 `read-routing.json` 记录 `writeDirectories` 角色引用和 `sourceUrls` 批准地址，不向项目复制 Key，也不新增项目批准登记。选择跟随全局默认或已保存的库时，已有项目连接先备份再删除，并移除对应批准登记；关闭项目则保留其连接。
5. 高级自定义连接仍保存为项目 `.openviking/ovcli.conf`，在用户级 `project-configs.json` 登记批准。向导检查 Git 忽略，必要时写本地 Git 的 `info/exclude`；已被 Git 跟踪的凭据会被拒绝。未批准、损坏、缺失或地址不符的连接会停止发送，不回退到其他库。配置两库时，明确选库的项目可独立选择仅当前库、双库、继承或保留现有读取规则；跟随全局默认时读取也恢复继承。子目录继承最近的父目录规则，更深的规则优先。双库读取要求两个有效来源，当前写入身份须匹配其中之一。
6. 检查最终摘要和待写文件，确认保存。最终确认前不写入配置；取消不保存。保存前备份被修改或删除的原文件，配置和备份以 `0600` 权限写入；保存失败会回滚已写文件，若无法完整恢复会提示检查备份。

项目配置需要 Codex 信任后才加载。未列出的项目自身显式开关和独立连接保持原样；用户级目录规则按前述保留／清除选择处理。把全局默认改成关闭，不会撤销已有项目的显式启用。

向导只做连接格式与路由校验，不联网探测服务可达性或 Key 权限。若检测到连接或身份环境变量覆盖，修改会停止；先移除这些覆盖，再运行 `setup`，避免保存的文件与实际生效连接不一致。损坏的配置需要先修复再运行。

保存后重启 Codex、新建聊天。查看配置仍使用 `ov-memory status`。连接与启用范围的手动配置规则见下文，供核对和维护时参考。

安装器和向导保留模型、其他 MCP、项目规则和已有可写目录，自动填写 Node 与包文件的绝对路径。注册前把原始 `config.toml` 以 `0600` 权限备份到同目录的 `config.toml.openviking-project-memory.backup-...`；向导备份集中保存到用户目录 `~/.openviking/setup-backups/`，每次保存的 `manifest.json` 记录原路径与备份路径，项目中不会留下含 Key 的备份。TOML 会重新排版，原注释和格式保存在备份中。注册插件本身不会修改凭据或读取模式。通过 `CODEX_HOME` 指定 Codex 目录时，使用该目录中的 `config.toml`。

在 CI 或没有控制终端的环境中自动跳过向导，不等待输入。未保存配置时，稍后运行 `openviking-project-memory setup`；向导取消或失败不会撤销已经完成的插件注册，新安装仍默认关闭。Windows 的后台安装暂不自动打开向导，可安装后手动执行该命令。

若缺少兼容的 Codex CLI 或自动注册失败，npm 安装会返回错误，修复原因后重新执行全局安装命令。若 npm 禁用了安装脚本，包已安装但尚未注册，可运行：

```sh
openviking-project-memory install
```

本地 `npm install` 不会自动更改 Codex。升级使用 `npm install -g @haowux/openviking-project-memory@latest`，升级后重启 Codex。内部插件标识保留 `openviking-memory@openviking-project`，兼容已有配置；从旧源码安装迁移时自动更新 marketplace 路径。

卸载前先移除插件和独立 MCP，再移除 npm 包；连接配置和记忆数据保留：

```sh
codex plugin remove openviking-memory@openviking-project
codex mcp remove openviking-memory
codex plugin marketplace remove openviking-project
npm uninstall -g @haowux/openviking-project-memory
```

以下第 1～4 节保留源码安装与手动配置方式；npm 用户优先使用上面的完整向导，按需阅读这些参考内容。

## 1. 获取源码并保留固定目录

将仓库克隆到长期保留的目录：

```sh
git clone https://github.com/AEALab/openviking-project-memory.git
cd openviking-project-memory
```

也可以下载仓库 ZIP 后解压。目录名称固定，不需要带版本号；
插件内部版本号用于 Codex 缓存与升级识别。

在 Codex 中可把这个目录交给 AI，要求先读取本 README，
再按第 2 节选择的场景安装；需要提供自己的服务地址、Key 和启用范围。

在项目根目录运行结构与校验和检查：

```sh
node verify-package.mjs
```

先退出正在运行的 Codex 桌面应用，在完成配置前不要启动新的会话。以下示例中的绝对路径、服务地址与 Key 都需要替换。

## 2. 快速开始：配置一个库

使用 npm 时，运行 `openviking-project-memory setup` 即可完成本节和启用范围配置。以下是手动配置参考：首次使用只需要一份全局连接和一份启用模板。先配置一个库；需要双库读取或项目使用不同连接时，再看第 6 节。

| 你要使用的库 | 示例文件 | 保存位置 |
|---|---|---|
| 个人库 | `examples/personal.ovcli.example.json` | `~/.openviking/ovcli.conf` |
| 团队库（没有个人库也可以） | `examples/team.ovcli.example.json` | `~/.openviking/ovcli.conf` |

先创建 `~/.openviking` 目录，选择其中一个示例复制到保存位置，填写服务地址和自己的 Key。`ovcli.conf` 是全局默认连接，不要求它是个人库；已有文件时先核对、合并，不直接覆盖。

在 macOS/Linux 上，创建连接文件后设置权限：

```sh
chmod 700 "$HOME/.openviking"
chmod 600 "$HOME/.openviking/ovcli.conf"
```

| 配置项 | 单库快速开始是否需要 |
|---|---|
| `~/.openviking/ovcli.conf` | 需要，全局配置一次 |
| `~/.openviking/read-routing.json` | 新安装不需要，没有该文件时默认单库 `separate` |
| 第二个读取来源 | 不需要 |
| 项目 `.openviking/ovcli.conf` 和 `project-configs.json` 登记 | 共用全局连接时不需要 |

已有读取配置时，不要为了简化安装删除它；先检查全局模式和目录规则。若只使用一个库，可参考 `examples/read-routing.separate.example.json` 设为 `separate`，并移除不再需要的双库目录覆盖。读取模式的命令见第 5 节。

## 3. 选择启用范围

连接配置决定用哪个库；插件和独立 MCP 的开关决定哪些项目启用。个人库和团队库都使用下表。

| 启用方式 | 用户级配置模板 | 项目操作 |
|---|---|---|
| 所有项目默认启用（团队单库的方式 A） | `examples/codex-config.example.toml` | 无需额外启用 |
| 仅指定项目启用（团队单库的方式 B） | `examples/codex-config.project-only.example.toml` | 在指定项目 `.codex/config.toml` 合并 `examples/project-codex-config.example.toml` |

把选定的用户级模板合并到 `~/.codex/config.toml`。填写 Node、项目目录和用户目录的实际绝对路径。不要覆盖现有模型、其他 MCP 和写目录，也不要重复声明同名 TOML 表。

| 配置位置 | 所有项目默认启用 | 仅指定项目启用 |
|---|---|---|
| 用户级插件 `enabled` | `true` | `false` |
| 用户级独立 MCP `enabled` | `true`（模板省略时默认启用） | `false`，保留 `command`、`args` 等启动配置 |
| 用户级插件内置 MCP `enabled` | `false` | `false` |
| 指定项目 `.codex/config.toml` | 无需额外启用 | 合并 `examples/project-codex-config.example.toml`，插件和独立 MCP 均设为 `true` |

本包独立 marketplace 名称为 `openviking-project`；插件标识为 `openviking-memory@openviking-project`。原版若已启用，应先关闭原版对应条目，避免同一聊天被两组 hooks 重复捕获。

插件内置 MCP 需要关闭，改用模板中的独立 `mcp_servers.openviking-memory` 启动本包代理。不要给该 MCP 固定 `cwd`，让它继承当前项目目录。配置中的 `~`、`$HOME` 不应被假定自动展开，TOML 路径请填实际绝对路径。

共用全局连接的项目只需按上表设置启用范围，不复制 Key，也不登记项目连接。项目配置需要由 Codex 信任后加载，独立 MCP 的启动命令继承用户级配置。

**插件和独立 MCP 要一起开启或关闭。** 省略连接文件不会自动禁用插件；启用时仍可能使用环境变量、旧 `ov.conf` 或默认服务地址。

## 4. 安装并验证

在终端执行：

```sh
codex plugin marketplace add "/absolute/path/to/openviking-project-memory"
codex plugin add openviking-memory@openviking-project
```

安装命令可能启用插件。仅项目使用方案应在安装命令完成后再次应用全局禁用模板，并核对全局插件与独立 MCP 都是 `enabled = false`，然后再启动新会话。

完成后重启 Codex，审核新的 hooks，并在目标项目新建会话。克隆或解压源码不会自动完成安装、建立服务或填写凭据。

不要运行 `setup-helper/` 中的上游联网安装脚本来安装本扩展；那些是保留的上游文件，可能安装回官方版本。历史说明见 `UPSTREAM-README.md`，本扩展以本文安装步骤为准。

在目标项目中检查模板占位符已替换、凭据未进入 Git，再运行：

```sh
codex plugin list --marketplace openviking-project
codex mcp get openviking-memory
node "/实际项目目录/ov-memory.mjs" status
```

| 启用方式 | 新会话中应检查的结果 |
|---|---|
| 所有项目默认启用 | 目标项目能使用自动记忆和 MCP，读写使用所选全局连接 |
| 仅指定项目启用 | 普通目录的插件和独立 MCP 均关闭；指定项目中两者开启，使用所选全局连接 |

`status` 显示配置文件的有效模式，不能证明当前 MCP 进程已按新配置启动。配置完成后重启 Codex 并在目标项目新建会话核对。

## 5. 日常使用：查看和切换读取模式

不安装终端别名也能直接用 Node 运行包根入口，例如 `node "/实际项目目录/ov-memory.mjs" status`。先进入要操作的工作目录，插件路径不等于操作目标目录。

终端与 Codex 技能使用同一套规则。下表用 `ov-memory` 简写终端入口；未安装命令链接时，将它替换为 `node "/实际项目目录/ov-memory.mjs"` 即可，例如 `node "/实际项目目录/ov-memory.mjs" read separate --global`。

| 目的 | 终端命令 | Codex 技能用法 | 影响范围 |
|---|---|---|---|
| 查看配置 | `ov-memory status` | `$openviking-memory:ov-memory 查看当前目录的记忆配置` | 只读，不修改 |
| 当前目录单库 | `ov-memory read separate` | `$openviking-memory:ov-memory 把当前目录改成单库读取` | 当前目录及继承它的子目录 |
| 当前目录双库 | `ov-memory read combined` | `$openviking-memory:ov-memory 把当前目录改成双库读取` | 当前目录及继承它的子目录 |
| 当前目录恢复继承 | `ov-memory read inherit` | `$openviking-memory:ov-memory 让当前目录恢复继承` | 移除当前目录规则，继续继承父目录或全局 |
| 全局默认单库 | `ov-memory read separate --global` | `$openviking-memory:ov-memory 把全局默认改成单库读取` | 没有目录覆盖的范围，已有目录规则保留 |
| 全局默认双库 | `ov-memory read combined --global` | `$openviking-memory:ov-memory 把全局默认改成双库读取` | 没有目录覆盖的范围，已有目录规则保留 |

终端以执行命令时的工作目录为准，技能默认以当前工作区为准；两者将规则保存在用户级 `~/.openviking/read-routing.json`，不会在项目内生成读取配置。其他平级目录不受当前目录切换影响；子目录有自己的规则时，继续使用自己的规则。双库切换要求已配置两个有效来源。

- `status` 只读，不访问记忆服务，不创建配置或备份；显示当前目录、全局默认、最近目录规则、配置有效模式和写入来源，不打印 Key。
- 不加 `--global` 只修改当前目录；`inherit` 只删除当前目录的规则，继续继承父目录或全局。
- `--global` 只改全局默认，保留已有目录规则；`inherit --global` 不受支持。
- 当前模式相同或无需删除规则时，不重写文件、不创建备份。
- 需要改动时，先复用运行时校验，再把原文件以 0600 权限备份到 `read-routing.json.backup-...`，然后原子替换。错误配置、来源缺失、身份不符或保存失败会停止操作。
- 通过独占锁避免两个命令互相覆盖；竞争时提示重试。若进程被强制终止留下 `read-routing.json.lock`，先核对锁中 PID、确认没有写入命令运行后再移除，不能自动强删。
- 配置文件本身是软链接时，只读状态命令会跟随链接读取，修改命令会拒绝操作；工作目录的软链接可正常归一化。

本包的 `ov-memory` 技能在 Codex 中显示为 `openviking-memory:ov-memory`。技能随插件提供，在启用本插件的 Codex 项目中重启后可使用，不需要再复制到用户的独立 skills 目录，也不依赖终端别名已安装。技能调用同一份 CLI，默认当前目录，只有明确要求全局时才传 `--global`。

命令修改的是配置文件，不代表运行中的 MCP 已热切换。`status` 将当前活跃 MCP 模式标为未知；修改后重启 Codex 并新建会话。命令不改 Key、写入目标、插件启用状态或记忆数据。

### 可选：安装简短的终端命令

需要简短的 `ov-memory` 命令时，可创建用户级命令链接：

```sh
mkdir -p "$HOME/.local/bin"
chmod +x "/实际项目目录/ov-memory.mjs"
ln -s "/实际项目目录/ov-memory.mjs" "$HOME/.local/bin/ov-memory"
export PATH="$HOME/.local/bin:$PATH"
```

已有同名命令时先核对来源，不直接覆盖。若新终端没有该 PATH，按所用 shell 的设置方式保留该目录。

## 6. 进阶：双库读取和项目连接覆盖

完整向导支持本节的双库、项目选库和自定义连接。以下保留手动配置参考；第 2～4 节已足够完成单库安装。

### 同时读取个人库和团队库

| 配置文件 | 内容 |
|---|---|
| `~/.openviking/ovcli.conf` | 个人连接，参考 `examples/personal.ovcli.example.json` |
| `~/.openviking/read-sources/team.ovcli.conf` | 团队连接，参考 `examples/team.ovcli.example.json` |
| `~/.openviking/read-routing.json` | 两个读取来源及目录规则，参考 `examples/read-routing.example.json` |
| 用户级和项目级 Codex 配置 | 沿用第 3 节选定的启用范围 |

先创建 `~/.openviking/read-sources` 目录，再按表中位置保存连接和读取配置；已有配置时合并，不直接覆盖。创建连接文件后设置权限；备份中也可能含 Key，不公开分享。

```sh
chmod 700 "$HOME/.openviking" "$HOME/.openviking/read-sources"
chmod 600 "$HOME/.openviking/ovcli.conf" "$HOME/.openviking/read-sources/team.ovcli.conf"
```

`combined` 要求两个完整有效的来源，且当前写入身份匹配其中之一。双库读取不会同时写两个库；写入使用当前项目选中的连接。上表示例把个人库作为默认写入；向导也可选择团队库作为默认写入，并自动安排两个来源的文件路径。配置两库后，读取范围仍默认仅当前库，需单独选择才会双库读取。

双库 MCP 的 `find`、`search`、`read`、`list`、`tree`、`grep`、`glob`、`health` 默认读取两端；可用 `_ov_source` 选择 `all`、`local`、`team`、`current`。写工具始终只发送当前库，不能用该参数改为副库写入。

### 按需覆盖项目写入连接

没有项目覆盖或目录选库规则时，写入使用 `~/.openviking/ovcli.conf` 的默认连接；该连接可以是个人库或团队库。向导可让项目直接引用已保存的库，通常不需要项目凭据。

| 项目需求 | 是否需要项目连接和登记 | 写入目标 |
|---|---|---|
| 使用全局个人连接 | 否 | 个人库 |
| 使用全局团队连接（方式 A、B） | 否 | 团队库 |
| 当前项目选择已保存的个人／团队库 | 否，使用用户级角色引用与批准地址 | 选中的库 |
| 当前项目需要另一个团队连接 | 是 | 项目配置的团队库 |

共享选库保存在用户级 `~/.openviking/read-routing.json`：`sources` 指向已保存的连接文件，`sourceUrls` 记录各角色获准的 URL，`writeDirectories` 把项目路径映射到 `local`（个人）、`team`（团队）或 `default`（跟随全局）。子目录继承最近匹配的规则；`default` 可让子目录恢复全局默认。来源文件 URL 必须匹配批准地址，配置异常会停止发送。项目内不保存 Key，也不需要在 `project-configs.json` 新增登记。

只有使用另一自定义连接时，才在 Git 根目录创建 `.openviking/ovcli.conf`，内容使用该项目的连接。将该目录加入本地 Git 的 `info/exclude` 或项目 `.gitignore`，确认 `git check-ignore .openviking/ovcli.conf` 能匹配；文件设为 `0600`，目录设为 `0700`。

随后在 `~/.openviking/project-configs.json` 登记“项目配置文件的实际绝对路径 → 团队服务地址”。示例见 `examples/project-configs.example.json`。地址必须与项目连接文件一致。

项目覆盖未登记、配置损坏、地址不符或已登记但文件缺失时会停止发送。没有项目连接覆盖时，登记文件可省略或设为 `{}`。

### 设置目录级读取模式

`~/.openviking/read-routing.json` 示例：

```json
{
  "mode": "combined",
  "sources": {
    "local": "~/.openviking/ovcli.conf",
    "team": "~/.openviking/read-sources/team.ovcli.conf"
  },
  "directories": {
    "/absolute/path/to/project-a": "separate",
    "/absolute/path/to/project-b": "combined"
  }
}
```

| 配置项或模式 | 含义 |
|---|---|
| `mode` | 未匹配目录的全局默认读取模式 |
| `directories` | 目录覆盖规则，键为实际绝对路径，也支持 `~/`；没有覆盖时留为 `{}` |
| `separate` | 只读当前目录对应的写入库；写个人就只读个人，写团队就只读团队 |
| `combined` | 同时读取个人和团队，自动检索和 MCP 工具均生效 |

规则优先级为：当前目录规则 → 最近的父目录规则 → 全局默认。子目录继承最近匹配的规则，更深的规则优先；`project-a` 不会误匹配 `project-a2`。在子目录切换只创建该子目录规则，不会自动改项目根目录。

模式切换不改变写入目标或插件启用状态；修改后重启 Codex 并新建会话。终端和技能的切换方法见第 5 节。

来源与目录规则只在用户目录管理，不允许仓库自行提供新的检索地址。当前写入身份需匹配双库来源之一。共享选库只需维护用户级来源文件；另有项目自定义连接时，也需维护其凭据。

## 7. Antigravity 与 T3 Code 接入

本包内置 `antigravity-memory-plugin/` 适配层，直接复用 `codex-memory-plugin/` 的项目写路由、单/双库读取配置（`~/.openviking/ovcli.conf`、`~/.openviking/read-routing.json`、`~/.openviking/project-configs.json`）以及 4 个 Skills 与 MCP 代理，同时与 Codex 状态目录（`~/.openviking/antigravity-plugin-state`）和日志（`~/.openviking/logs/antigravity-hooks.log`）相互隔离。

全局安装本包后，运行以下命令即可同时注册独立 Antigravity（`~/.gemini/config/`）和已检测到的 T3 Code Antigravity 实例：

```sh
openviking-project-memory install-antigravity
```

注册行为说明：

- **独立 Antigravity**：在 `~/.gemini/config/plugins/openviking-memory` 建立软链并在 `~/.gemini/config/mcp_config.json` 注册 `openviking-memory` stdio MCP（保留其他 MCP，修改前自动创建 `0600` 备份）。
- **T3 Code**：在 `~/.t3/userdata/providers/antigravity/*/config/plugins/openviking-memory` 建立软链；若 T3 Code 全局已配置 `openviking-memory` MCP 且 provider 的 `mcp_config.json` 软链指向 `~/.gemini/config/mcp_config.json`，自动解除该软链为空配置以避免重复加载两份同名 MCP。
- **生命周期映射**：
  - `SessionStart` → 注入用户画像并清理/提交遗留会话（严格 protojson `injectSteps` 输出）。
  - `PreInvocation`（仅 `invocationNum === 0`）→ 剥离 T3 Code / Antigravity 外层提示词后执行自动召回并注入 `<openviking-context>`。
  - `Stop`（异步 detach）→ 读取 `transcript_full.jsonl`，还原用户/助手消息及工具调用（保留 MCP 检索结果自动脱敏过滤），增量追加并按阈值自动 commit。
- **平台差异**：Antigravity 目前无 `PreCompact` hook，依赖每轮 `Stop` 增量捕获与阈值自动 commit + 下次 `SessionStart` 补提交保障完整性；单库模式默认关闭本地 `codex exec` 召回压缩（如需开启可显式设 `OPENVIKING_RECALL_COMPRESS=1`）。

完成后新建会话或重启 Antigravity / T3 Code 即可生效。可使用 `agy plugin validate <packageRoot>/antigravity-memory-plugin --strict`、`agy plugin list --json` 和 `ov-memory status` 核对状态。

## 8. Claude Code 接入

本包内置 `claude-memory-plugin/` 适配层，与 Codex 保持完整的 4 生命周期对齐（`SessionStart`、`UserPromptSubmit`、异步 detach `Stop`、`PreCompact`），直接复用 `~/.openviking/` 下的项目写路由和单/双库读取配置，状态目录（`~/.openviking/claude-plugin-state`）和日志（`~/.openviking/logs/claude-hooks.log`）独立隔离。

全局安装本包后，运行以下命令即可自动完成 Claude Code 注册：

```sh
openviking-project-memory install-claude
```

注册行为说明：

- **Hooks**：幂等合并 4 个生命周期 hooks 到 `~/.claude/settings.json`，保留已有其他 hooks（修改前自动生成 `0600` 备份）。
- **Skills**：在 `~/.claude/skills/` 下软链 4 个记忆技能（`openviking-memory`、`ov-experience-memory`、`ov-memory`、`ov-memory-doctor`）。
- **MCP**：在 `~/.claude.json` 注册 `openviking-memory` stdio MCP（保留其他配置与 MCP，修改前自动生成 `0600` 备份），不固定 `cwd`，自动按当前项目目录路由。
- **Transcript 过滤**：自动跳过 `isMeta` / `isSidechain` / `thinking` 块与系统提示词包装，保留 `mcp__openviking-memory__*` 检索结果的自动脱敏过滤。

也支持直接以插件目录形式校验或临时加载：`claude plugin validate <packageRoot>/claude-memory-plugin`、`claude --plugin-dir <packageRoot>/claude-memory-plugin`。完成后新建会话或重启 Claude Code 即可生效。

### 自动召回控制与环境变量（Codex / Antigravity / Claude Code 通用）

三端共用 `codex-memory-plugin/scripts/shared/recall-guard.mjs`，默认启用低噪音、低延迟的智能召回与摘要提纯（自动剔除根目录/目录摘要占位项、同会话跨轮 URI 去重、单源最多 3 条、30 天过期 `recall-dedup/` 状态自动清理；Antigravity 与 Claude Code 的 MCP 代理采用同进程单 Node 进程运行）。可通过环境变量按需调整：

- `OPENVIKING_RECALL_MODE`（默认 `smart`）：
  - `smart`：每个会话首个有效任务轮自动召回；第 2 轮及以后默认跳过，仅在用户消息包含显式跨会话意图（历史、偏好、配置、服务器、权限、Issue/MR、`viking://` 等）时再次触发，其余交由 Agent 按需调用 MCP。
  - `first-only`：仅首轮自动召回，第 2 轮起全部跳过。
  - `always`：每轮非低信号、非重复消息都触发自动召回。
  - `off`：关闭自动召回，仅保留 `SessionStart` 目录索引与 MCP 按需检索。
- `OPENVIKING_RECALL_SKIP_LOW_SIGNAL`（默认 `1`）：跳过短确认词、通用续写与拼接短句（如 `继续`、`好的继续`、`ok`、`LGTM`、`修改并验证`）；设为 `0` 可关闭该过滤。
- `OPENVIKING_RECALL_MAX_BULLETS_PER_SOURCE`（默认 `3`）：单库经过目录过滤与跨轮去重后最多保留的记忆条数。
- `OPENVIKING_TIMEOUT_MS` / `OPENVIKING_RECALL_TIMEOUT_MS`：Antigravity、Claude Code 及 Codex 双库合并召回默认收紧为 `3500` / `6000` ms，防止异常源长期阻塞对话。

## 9. 开发与回归验证

先运行 `npm ci --ignore-scripts` 安装配置解析依赖，再运行 `npm test` 验证 npm 安装器和包结构。`npm pack` 会先校验清单与 SHA256，再生成发布压缩包。`verify-package.mjs` 对源码和解压后的 npm 包使用相同发布文件清单；Git 元数据、ignore 文件、开发依赖锁、`node_modules/` 和 `dist/` 不参与发布内容校验。

核心验证使用临时目录、合成内容和模拟服务。下面的命令包含路由、状态锁、归档安全、配置快照、MCP 和诊断回归：

```sh
node --test --test-concurrency=1 codex-memory-plugin/scripts/read-routing.test.mjs codex-memory-plugin/scripts/combined-read-hooks.test.mjs codex-memory-plugin/scripts/combined-capture.test.mjs codex-memory-plugin/servers/combined-read.test.mjs codex-memory-plugin/scripts/ov-memory.test.mjs codex-memory-plugin/scripts/project-config.test.mjs codex-memory-plugin/scripts/project-routing.integration.test.mjs codex-memory-plugin/scripts/session-state.test.mjs codex-memory-plugin/scripts/capture-safety.test.mjs codex-memory-plugin/scripts/credentials-snapshot.test.mjs codex-memory-plugin/scripts/doctor.test.mjs codex-memory-plugin/servers/mcp-config-regression.test.mjs codex-memory-plugin/scripts/hook-paths.test.mjs verify-package.test.mjs
```

上游的 `marketplace.test.mjs` 依赖完整上游仓库布局，不适用于单独安装快照；本项目使用 `verify-package.mjs` 检查源码快照结构；Git 自身的 `.git` 元数据不参与校验。完整验证步骤与真实环境核对见 [验证指南](codex-memory-plugin/VERIFICATION.md)。包内各 `*-VERIFICATION.json` 是打包时的历史记录，不会随本次命令执行自动更新。

## 本版修复与运行约束

- REST 和 MCP 均拒绝 HTTP 重定向。服务地址必须填写最终 API 地址；遇到跳转时修正服务或代理配置，不能通过放宽跳转来修复。
- 项目连接验证、凭据、插件设置和会话状态使用同一份配置快照；单库与双库 MCP 在每次工具调用或列举前检查连接及登记，变化后拒绝请求，需重启并新建会话。
- Stop、PreCompact 和会话清理共用会话锁；每批成功发送后立即保存游标。旧状态无连接归属或已损坏时保留文件并停止重放，不会重置游标上传全部历史。
- 如果进程被强制终止，可能留下状态目录内的 `<safe-session-id>.lock`。先核对锁中 PID 并确认进程已退出，再删除该锁后重试；插件不自动强删。此锁与读取配置命令的 `read-routing.json.lock` 用途不同。
- `captureMaxLength` 同时限制实际上传的每条消息中的文本总长度；工具结果仍受独立的 `captureToolMaxChars` 限制。
- 双库 MCP 的连接与工具发现对每个库共用 5 秒总时限；至少一个库就绪即可使用，失败或超时的库会在后续 `tools/list` 时重试。读取保留可用库的结果，所有选中库都失败才返回读取错误；主库恢复后可重新显示其写工具。
- 诊断工具区分全局禁用与项目覆盖；未验证项目可信状态时只报告配置证据，不声称已经激活。
- Hook 命令已支持含空格的插件路径，并提供两种路径展开方式的执行回归。

## 数据边界与维护

写入目标隔离不等于语义保密。双库读取会向两端发送查询；直接注入的检索原文与带来源标记的工具结果会从自动归档中剔除，但助手在普通回答中转述的信息仍可能被当前库记录。需要严格区分上下文时选择 `separate`。

同一个会话不能跨写入连接重传。升级包、修改路径或 Key 后重新核对配置与测试，不覆盖历史状态或记忆数据。

等价 URL 写法会归一比较。旧版本会话应先使用原连接配置运行一次，再调整 URL 写法；无法验证的旧身份记录会保留并拒绝恢复，不会自动清零进度。

分发保留完整源码、上游归属与修改说明。上游 examples 目录的 Apache-2.0 许可及归属说明见 `LICENSE` 和 `NOTICE.md`，历史来源核对记录见 `upstream-provenance.json`。

## 10. 发布版本与源码对应

GitHub 仓库中的已提交源码是 npm 发布的基础。每个 npm 版本对应同名 Git 标签，例如 `0.1.0` 对应 `v0.1.0`；标签定位到唯一 Git 提交，便于检查和恢复该版本代码。

对外版本以 `package.json` 为准，并同步更新 `package-lock.json`。插件内部版本用于 Codex 缓存识别，插件文件发生变化时也要递增；上游基线保留在 `upstream-provenance.json`，不随 npm 版本改写。

发布顺序：修改代码和版本 → 更新完整 SHA256 清单 → 测试与实际安装验证 → 提交代码并创建版本标签 → 推送 GitHub → 从该标签对应的干净工作区发布 npm。`npm publish` 会先执行包校验，不能从尚未提交的临时改动发布。
