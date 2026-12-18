# OpenViking Project Memory

面向 **Codex**、**Claude Code**、**Antigravity** 与 **T3 Code** 的社区扩展记忆插件（npm 包名 `@haowux/openviking-project-memory`），基于官方 OpenViking Codex memory plugin `0.7.7` 增强构建。

> **说明**：本包为社区维护的独立扩展版（当前源码版本 `0.4.3`，三端插件版本 `0.7.7-project.13`），非官方发布版。包内不含任何真实 API Key、个人路径、内网地址或记忆数据，也不会自动部署 OpenViking 服务端。

## 核心特性

- **一包支持三端**：同时内置 Codex、Antigravity / T3 Code 与 Claude Code 适配层，共享 `~/.openviking/` 连接与路由配置，状态文件与日志按客户端独立隔离。
- **按项目写隔离、按目录灵活读**：支持单库（仅个人或仅团队）与双库（个人 + 团队）；写入始终只进入当前项目指定的单个库，读取可按目录随时切换 `separate`（仅当前库）或 `combined`（双库合并）。
- **智能低噪音召回**：默认 `smart` 模式（首轮自动召回，第 2 轮起仅在出现跨会话意图时触发），自动跳过短确认词、过滤目录占位项、同会话跨轮 URI 去重，不破坏 Prompt Cache。
- **轻量常驻与安全配置**：Antigravity / Claude Code 的 MCP 代理以单 Node 进程运行；内置交互式配置向导，凭据文件与备份统一 `0600` 权限，变更前自动备份并在失败时回滚。

---

## 前置条件

- **Node.js >= 22**（`node --version` 核对）
- **至少一个可访问的 OpenViking 服务与 API Key**（支持 REST API、`/mcp` 与 `viking://~`；可以只配团队库，不强制要求个人库）
- **操作系统**：完整流程已在 macOS / Linux 验证；Windows 需自行调整路径与权限，暂未完整验证

---

## 快速开始（推荐：npm 安装）

### 1. 全局安装

```sh
npm install -g @haowux/openviking-project-memory
```

> 首次在交互终端全局安装时，会自动注册 Codex 插件并在未检测到连接配置时进入交互向导（`openviking-project-memory setup`）。若已存在连接配置或处于非交互/CI 环境，会跳过向导并保留原有配置。

### 2. 配置记忆库连接与项目规则

随时可通过交互向导配置单库/双库、全局默认策略以及逐项目覆盖规则：

```sh
openviking-project-memory setup
```

向导支持：
1. 配置个人库、团队库或双库连接（URL 与隐藏输入的 Key），全局默认保存在 `~/.openviking/ovcli.conf`。
2. 选择全局默认启用范围（所有项目默认启用，或仅指定项目启用）以及默认读取模式（`separate` / `combined`）。
3. 为指定项目目录绑定已保存的个人库/团队库（通过用户级 `~/.openviking/read-routing.json` 引用，不在项目目录复制 Key），或配置独立自定义连接。
4. 预览变更摘要并在确认后原子写入，修改前自动备份到 `~/.openviking/setup-backups/`。

### 3. 接入你使用的客户端

按实际使用的工具执行对应注册命令，完成后**重启客户端或新建会话**即可生效：

| 客户端 | 注册 / 修复命令 | 注册内容 |
| :--- | :--- | :--- |
| **Codex** | `openviking-project-memory install` | 注册本地 marketplace（`openviking-memory@openviking-project`）、独立 stdio MCP，并自动禁用原版 `openviking-memory@openviking` 防重复捕获 |
| **Antigravity / T3 Code** | `openviking-project-memory install-antigravity` | 软链插件到 `~/.gemini/config/plugins/` 与已检测的 T3 Code provider，并注册 stdio MCP（自动避免与 T3 Code 全局 MCP 重复加载） |
| **Claude Code** | `openviking-project-memory install-claude` | 幂等合并 4 个生命周期 hooks 到 `~/.claude/settings.json`，软链 4 个 Skills 到 `~/.claude/skills/`，并在 `~/.claude.json` 注册 stdio MCP |

### 升级与卸载

```sh
# 升级到最新版（升级后重启客户端）
npm install -g @haowux/openviking-project-memory@latest

# 卸载（仅移除插件与包，保留 ~/.openviking/ 连接配置与记忆数据）
codex plugin remove openviking-memory@openviking-project
codex mcp remove openviking-memory
codex plugin marketplace remove openviking-project
npm uninstall -g @haowux/openviking-project-memory
```

---

## 日常使用：`ov-memory` 查看与切换读取模式

在任意项目目录下运行 `ov-memory`（或在对话中调用 `ov-memory` 技能），即可查看当前生效连接或切换单/双库读取模式：

| 目的 | 终端命令 | 影响范围 |
| :--- | :--- | :--- |
| 查看当前目录生效配置 | `ov-memory status` | 只读，不打印 Key，不修改文件 |
| 切换当前目录为单库读取 | `ov-memory read separate` | 当前目录及继承它的子目录 |
| 切换当前目录为双库读取 | `ov-memory read combined` | 当前目录及继承它的子目录（需已配双库） |
| 恢复当前目录继承上级/全局 | `ov-memory read inherit` | 删除当前目录覆盖规则 |
| 修改全局默认读取模式 | `ov-memory read separate\|combined --global` | 未设置目录覆盖的所有路径 |

**规则说明**：
- **优先级**：当前目录规则 → 最近父目录规则 → 全局默认；所有目录规则均保存在 `~/.openviking/read-routing.json`，不会污染项目仓库。
- **生效时机**：命令修改的是配置文件，不会热切换运行中的 MCP 进程；切换后重启客户端并新建会话生效。
- **双库 MCP 显式选源**：`combined` 模式下，`find`、`search`、`read`、`list`、`tree`、`grep`、`glob`、`health` 默认合并查询双库，可传 `_ov_source` 指定 `all` / `local` / `team` / `current`；写入类工具始终只发往当前主库。

---

## 自动召回控制与环境变量（三端通用）

Codex、Antigravity / T3 Code 与 Claude Code 共用 `codex-memory-plugin/scripts/shared/recall-guard.mjs`，开箱默认提供低延迟、低噪音的召回策略：

- **智能触发（`smart`）**：新会话首个有效任务轮自动召回；第 2 轮起默认跳过，仅在用户消息包含显式跨会话意图（历史、偏好、配置、服务器、端口、权限、部署、Issue/MR、`viking://` 等）时再次触发，其余交由 Agent 按需调用 MCP。
- **噪音过滤与提纯**：自动跳过短确认词及拼接短句（如 `继续`、`好的继续`、`ok`、`LGTM`、`修改并验证`）；剔除根目录/桶目录/日期目录与 `.overview.md` 占位项；同会话跨轮 URI 自动去重；`recall-dedup/` 状态文件超过 30 天自动懒清理。
- **容错与防卡死**：首轮若因服务端短暂不可达返回空，不会提前锁死 `recalledOnce`；双库超时默认收紧，避免单库异常长期拖慢整轮对话。

可通过环境变量按需覆写默认行为：

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `OPENVIKING_RECALL_MODE` | `smart` | `smart`（首轮自动 + 后续意图触发）/ `first-only`（仅首轮）/ `always`（每轮触发）/ `off`（关闭自动召回，仅保留 `SessionStart` 索引与 MCP） |
| `OPENVIKING_RECALL_SKIP_LOW_SIGNAL` | `1` | 设为 `0` 可关闭短确认词/低信号追问过滤 |
| `OPENVIKING_RECALL_MAX_BULLETS_PER_SOURCE` | `3` | 过滤与去重后每个库最多注入的记忆条数 |
| `OPENVIKING_TIMEOUT_MS` | `3500` | 单次 HTTP 请求超时（ms，Antigravity / Claude Code 与 Codex 双库默认） |
| `OPENVIKING_RECALL_TIMEOUT_MS` | `6000` | 自动召回总预算超时（ms，Antigravity / Claude Code 与 Codex 双库默认） |
| `OPENVIKING_RECALL_COMPRESS` | `0`（Agy / Claude）<br>`1`（Codex） | 是否启用本地 `codex exec` 召回压缩；Antigravity 与 Claude Code 默认关闭，设为 `1` 可显式开启 |

---

## 三端适配一览

| 维度 | Codex | Antigravity / T3 Code | Claude Code |
| :--- | :--- | :--- | :--- |
| **生命周期 Hooks** | `SessionStart`、`UserPromptSubmit`、`Stop`、`PreCompact` | `SessionStart`、`PreInvocation`（`invocationNum === 0`）、异步 `Stop` | `SessionStart`、`UserPromptSubmit`、异步 `Stop`、`PreCompact` |
| **状态目录** | `~/.openviking/codex-plugin-state` | `~/.openviking/antigravity-plugin-state` | `~/.openviking/claude-plugin-state` |
| **调试日志** | `~/.openviking/logs/codex-hooks.log` | `~/.openviking/logs/antigravity-hooks.log` | `~/.openviking/logs/claude-hooks.log` |
| **MCP 进程模型** | 单进程 stdio 代理 | 单进程 stdio 代理（同进程加载上游代理） | 单进程 stdio 代理（同进程加载上游代理） |
| **校验命令** | `codex plugin list --marketplace openviking-project`<br>`codex mcp get openviking-memory` | `agy plugin validate <pkg>/antigravity-memory-plugin --strict`<br>`agy plugin list --json` | `claude plugin validate <pkg>/claude-memory-plugin`<br>`claude --plugin-dir <pkg>/claude-memory-plugin` |

> **平台差异提示**：Antigravity 目前无 `PreCompact` hook，依靠每轮异步 `Stop` 增量捕获、阈值自动 commit 及下次 `SessionStart` 补提交保障记忆完整。Antigravity 与 Claude Code 适配层均会自动剥离外层系统指令包装，并保留 OpenViking MCP 检索输出的自动脱敏过滤，防止召回内容被重复捕获。

---

## 进阶与手动配置参考

日常使用推荐通过 `openviking-project-memory setup` 自动管理配置；如需手动维护或从源码安装，可展开下方参考。

<details>
<summary><strong>1. 手动配置连接文件与双库路由（<code>~/.openviking/</code>）</strong></summary>

#### 单库配置

从模板复制并填写服务 URL 与 API Key（仅团队库时直接保存为 `~/.openviking/ovcli.conf` 即可）：

- 个人库模板：`examples/personal.ovcli.example.json`
- 团队库模板：`examples/team.ovcli.example.json`

```sh
mkdir -p "$HOME/.openviking"
chmod 700 "$HOME/.openviking"
chmod 600 "$HOME/.openviking/ovcli.conf"
```

#### 双库读取配置（`~/.openviking/read-routing.json`）

将副库连接保存到 `~/.openviking/read-sources/team.ovcli.conf`（权限 `0600`），并配置 `read-routing.json`（参考 `examples/read-routing.example.json`）：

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

- `writeDirectories`（由向导管理）可将指定项目路径映射到 `local`、`team` 或 `default`，配合 `sourceUrls` 校验批准地址，无需把 Key 复制到项目仓库内。
- 如确需为某项目使用完全独立的第三方连接，可在项目 Git 根目录创建 `.openviking/ovcli.conf`（必须被 `.gitignore` 或 `.git/info/exclude` 忽略，且权限 `0600`），并在 `~/.openviking/project-configs.json` 登记“项目配置文件实际绝对路径 → 服务 URL”（参考 `examples/project-configs.example.json`）。

</details>

<details>
<summary><strong>2. 从源码目录手动安装（不使用 npm 全局安装时）</strong></summary>

1. 克隆到长期固定目录并校验完整性：

   ```sh
   git clone https://github.com/AEALab/openviking-project-memory.git
   cd openviking-project-memory
   node verify-package.mjs
   ```

2. 按需运行本地入口脚本（无需全局安装）：

   ```sh
   node ./openviking-project-memory.mjs setup
   node ./openviking-project-memory.mjs install              # Codex
   node ./openviking-project-memory.mjs install-antigravity  # Antigravity / T3 Code
   node ./openviking-project-memory.mjs install-claude       # Claude Code
   node ./ov-memory.mjs status
   ```

3. 手动注册 Codex 时的参考命令与模板：
   - 全部项目启用模板：`examples/codex-config.example.toml`
   - 仅指定项目启用模板：`examples/codex-config.project-only.example.toml` + 项目内 `.codex/config.toml` 合并 `examples/project-codex-config.example.toml`（TOML 路径请填实际绝对路径，插件内置 MCP 保持关闭、改用独立 `mcp_servers.openviking-memory` 且不固定 `cwd`，插件与独立 MCP 需同步开关）
   - 手动注册命令：

     ```sh
     codex plugin marketplace add "/absolute/path/to/openviking-project-memory"
     codex plugin add openviking-memory@openviking-project
     ```

   - 可选创建简短终端命令：

     ```sh
     mkdir -p "$HOME/.local/bin"
     ln -s "/absolute/path/to/openviking-project-memory/ov-memory.mjs" "$HOME/.local/bin/ov-memory"
     ```

> **注意**：不要运行 `codex-memory-plugin/setup-helper/` 中的上游联网脚本，否则可能覆盖装回官方版本。

</details>

---

## 安全边界与运行约束

- **拒绝 HTTP 重定向**：REST 与 MCP 均拒绝重定向，服务地址必须填写最终 API 地址（遇到跳转请修正服务或代理配置）。
- **配置异常 fail-closed**：未批准、损坏、缺失或 URL 变更的项目/共享连接会直接停止发送，不会静默回退到其他库；修改连接或 Key 后需重启客户端并新建会话。
- **写入隔离 ≠ 语义保密**：双库读取会向两端发送查询；直接注入的检索结果会自动从归档中剔除，但助手在回答中转述的内容仍可能被当前写入库记录。需严格隔绝上下文时请对目录设为 `separate`。
- **凭据不进 Git**：项目级 `.openviking/ovcli.conf` 若被 Git 跟踪会被向导拒绝；含 Key 的配置与备份文件均以 `0600` 权限保存在用户目录下，请勿公开分享。
- **锁文件人工核对**：若进程被强杀遗留状态目录中的 `<session-id>.lock` 或 `read-routing.json.lock`，请先核对锁内 PID 确认无活跃进程后再手动删除，插件不会自动强删。
- **同会话不跨库重传**：同一会话固定绑定初始写入连接，无法验证身份归属的旧状态会保留并拒绝覆盖。

---

## 开发与验证

安装依赖后运行全量包校验与单元测试：

```sh
npm ci --ignore-scripts
node verify-package.mjs
npm test
```

运行 Codex 核心路由、捕获与双库回归测试：

```sh
node --test --test-concurrency=1 \
  codex-memory-plugin/scripts/auto-recall.test.mjs \
  codex-memory-plugin/scripts/read-routing.test.mjs \
  codex-memory-plugin/scripts/combined-read-hooks.test.mjs \
  codex-memory-plugin/scripts/combined-capture.test.mjs \
  codex-memory-plugin/servers/combined-read.test.mjs \
  codex-memory-plugin/scripts/ov-memory.test.mjs \
  codex-memory-plugin/scripts/project-config.test.mjs \
  codex-memory-plugin/scripts/project-routing.integration.test.mjs \
  codex-memory-plugin/scripts/session-state.test.mjs \
  codex-memory-plugin/scripts/capture-safety.test.mjs \
  codex-memory-plugin/scripts/credentials-snapshot.test.mjs \
  codex-memory-plugin/scripts/doctor.test.mjs \
  codex-memory-plugin/servers/mcp-config-regression.test.mjs \
  codex-memory-plugin/scripts/hook-paths.test.mjs \
  verify-package.test.mjs
```

> 注：上游 `codex-memory-plugin/scripts/marketplace.test.mjs` 依赖完整上游 OpenViking 仓库目录结构，不适用于本独立社区包；包结构与完整性以 `node verify-package.mjs` 为准。

### 相关文档与许可

- 社区变更记录：[CHANGES.md](CHANGES.md)
- 详细验证指南：[codex-memory-plugin/VERIFICATION.md](codex-memory-plugin/VERIFICATION.md)
- 上游说明与归属：[UPSTREAM-README.md](UPSTREAM-README.md)、[NOTICE.md](NOTICE.md)、[upstream-provenance.json](upstream-provenance.json)
- 开源协议：Apache-2.0（见 [LICENSE](LICENSE)）
