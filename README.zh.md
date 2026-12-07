# lark-channel-bridge

用飞书 / Lark 与本机 Claude Code、Codex CLI 或一个指定的 Orca Home 对话。[English README](./README.md)

## 安装此分支

**本人绑定本地候选版 0.8.2-6e.0。** 使用 Node.js ≥20.12.0，在候选包所在目录执行。后台服务注册期间须保留该目录。

```sh
scratch="$(mktemp -d "${TMPDIR:-/tmp}/lark-orca-owner.XXXXXXXX")"
npm install --global --prefix "$scratch/npm" --cache "$scratch/npm-cache" ./lark-channel-bridge-0.8.2-6e.0.tgz
export PATH="$scratch/npm/bin:$PATH"
export LARK_CHANNEL_HOME="$scratch/bridge"
lark-channel-bridge --version
```

候选版用法见[一次性绑定本人私聊](#一次性绑定本人私聊)。下方 v0.8.1 发布版使用手工名单。

**通过 GitHub Release 安装。** 从 [v0.8.1 发布页面](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/tag/v0.8.1)下载 [lark-channel-bridge-0.8.1.tgz](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/download/v0.8.1/lark-channel-bridge-0.8.1.tgz)。预构建包需要 Node.js **≥20.12.0** 和 npm。在下载目录执行下面的命令。`./` 指向刚下载的本地文件，直接给 npm 同名包名会安装上游项目。

```sh
npm install --global ./lark-channel-bridge-0.8.1.tgz
lark-channel-bridge --version
lark-channel-bridge --help
```

**从源码安装。** 需要 Git、npm、**pnpm 10.33.0**，以及 **20.19.0 起的 Node 20.x 或 ≥22.12.0**（Vite 8 要求）。缺少 pnpm 时可执行 `npm install --global pnpm@10.33.0`。以下命令检出 0.8.1 发布标签，构建并安装生成的本地压缩包。

```sh
git clone --branch v0.8.1 https://github.com/Donghao-Zhao/lark-coding-agent-bridge.git
cd lark-coding-agent-bridge
pnpm install --frozen-lockfile
pnpm build
npm pack
npm install --global ./lark-channel-bridge-0.8.1.tgz
lark-channel-bridge --version
```

用 `command -v lark-channel-bridge` 查看 PATH 中的命令路径（PowerShell 用 `Get-Command lark-channel-bridge`）。升级时从[此分支的 Releases](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases)下载并安装目标版本的压缩包，再重启使用它的服务。

## 选择后端

| | Claude Code / Codex CLI | Orca |
|---|---|---|
| 本机 agent | 安装并登录 [Claude Code](https://docs.anthropic.com/en/docs/claude-code/quickstart) 或 [Codex CLI](https://developers.openai.com/codex/cli)。 | 在本机运行 Orca，准备一个专用的结构化 Home 聊天，确保 bridge 的 PATH 能找到 Orca CLI。 |
| 会话 | 每个聊天、话题或文档评论线程有独立会话。 | 同一 profile 放行的消息都进入同一个固定 Home，共用其历史、模型、工作目录和权限。 |
| 输入与回复 | 支持私聊、群内 @、附件和文档评论，可使用流式卡片、过程消息和交互命令。 | 支持普通 IM 文本，bridge 验证 Home 的答案后回复原消息。仅私聊模式忽略所有群消息。 |
| 操作 | 短时间内的连续消息可合并，运行时可排队，用 `/cd` 或 `/ws` 切换项目，并在聊天中管理任务。 | 在 Orca 中管理 Home。用 `/stop` 停止一条飞书提问的桥接交付。 |

## 连接 Orca Home

1. 自选一个 profile 名称（下文用 `orca`）并为它准备独立的飞书 / Lark 机器人 App ID。多个 profile 可以共用一个 `LARK_CHANNEL_HOME`，同时运行的每个 bot 应使用不同的 App ID。
2. 在本机选择已有的**结构化、非群组 Home**。先在其中完成一轮对话，再将它专用于此 bridge。复制它的 `orca_session_id:…` 地址。bridge 调用本地 CLI 的 `agent send`、`agent wait`、`agent read`，核对请求和答案后才回传。等待超时后，原任务可能仍在 Orca 中运行。
3. 在应用后台启用机器人，配置长连接并订阅 `im.message.receive_v1`，给应用开通接收机器人私聊和以机器人身份回复的权限。发布应用版本，并把目标用户纳入可用范围。获取该用户**在此 App ID 下**的 `open_id`，例如该应用收到的消息事件中的 `sender.sender_id.open_id`。App Secret 校验成功只说明应用能获取租户令牌。

先用 `lark-channel-bridge profile create --help` 查看是否包含下面两个访问控制参数。若缺少，请使用下方的手工配置步骤。0.8.1 中可用以下命令在终端创建个人 profile。把引号中的占位值换成 Home 地址、App ID 和发送者的 `open_id`，按隐藏输入提示填写 App Secret。Lark 国际版应用需加 `--tenant lark`。这两个参数属于 `profile create`。`--allow-user` 接受 `ou_` 开头的 ID，可以重复填写。仅加 `--allow-user` 时仍使用常规访问规则，同时开启 `--dm-only` 才会严格限定名单。

```sh
lark-channel-bridge profile create orca --agent orca --orca-session 'orca_session_id:<home-id>' --app-id '<app-id>' --dm-only --allow-user 'ou_<sender-id>'
lark-channel-bridge profile list
lark-channel-bridge run --profile orca
```

用名单中的账号向 bot 私聊发送一条短文本。此模式下，应用 owner 和管理员也必须列入名单。bridge 会检查发送者 ID 类型和来源应用。已有一次飞书实测确认答案回复在发送者的原私聊消息下。你自己的应用仍需有正确的权限、事件订阅和可用范围。

**已有 profile 或较早的开发版。** 查看 `lark-channel-bridge profile create --help`。若缺少这两个访问控制参数，创建命令只写到 `--app-id '<app-id>'`，创建后先不要启动。已有 profile 先停止对应运行实例。在 `~/.lark-channel/config.json`（或 `$LARK_CHANNEL_HOME/config.json`）的 `profiles.orca` 下只修改以下字段，`orca` 换成自选名称。

| 字段 | 值 |
|---|---|
| `mode` | `"personal"` |
| `orca.dmOnly` | `true`，保留 `orca.session` |
| `access.allowedUsers` | `["ou_<sender-id>"]`，填目标发送者的 ID。空数组会拒绝全部私聊。 |

保留其他 profile、凭据及原有文件权限（POSIX 下为 0600）。保存后显式启动该 profile。`profile create` 用于新建，第一个 profile 自动成为活动项，再添加其他 profile 会保留原有选择。

### 一次性绑定本人私聊

按上文准备专用飞书 App、新的 profile 名称和本机结构化 Home。两个终端使用相同的候选程序路径和独立的 `LARK_CHANNEL_HOME`。以下命令适用于 Bash 或 zsh，先替换 App ID 和 Home 地址。

```sh
profile=orca-owner-test
app_id='cli_<app-id>'
orca_home='orca_session_id:<home-id>'
lark-channel-bridge profile create "$profile" --agent orca --orca-session "$orca_home" --pair-owner --app-id "$app_id"
lark-channel-bridge run --profile "$profile"
```

按隐藏输入提示填写 App Secret。扫码注册时，创建命令省略 `--app-id`，后续填写扫码时选择的 App ID。已有 Lark 国际版 App 的凭据向导需加 `--tenant lark`。新建的个人 profile 使用仅私聊模式和空白名单，绑定前普通消息不会触发 Home。

在第二个本机终端依次使用以下命令，沿用相同的变量值：

```sh
lark-channel-bridge profile pair-owner "$profile" --app-id "$app_id" --orca-session "$orca_home"
lark-channel-bridge profile pair-owner-status "$profile" --app-id "$app_id" --orca-session "$orca_home"
lark-channel-bridge profile pair-owner-confirm "$profile" --app-id "$app_id" --orca-session "$orca_home"
```

发码命令在本机交互终端显示以 `/pair-owner` 开头的一行，含五分钟有效的一次性码。仅从本人飞书账号向选定 App 私聊发送整行纯文本。避免传入 CLI 参数、截图或其他会话。桥接在普通消息处理前静默消费配对行，只接受 SDK 验证的该 App 首条有效真人私聊，并使用事件原始的 App 内 `open_id`。机器人不会回复。通过状态命令读取候选的 `open_id`、聊天 ID 和消息 ID，核对为自己的认领后，再在本机确认提示输入 `yes`。应用 owner 和管理员同样需经过这些检查。

状态包括 `ready` 待开始、`pending` 待认领、`claimed` 待确认、`expired` 已过期、`cancelled` 已取消、`changed` 作用域有变、`bound` 已绑定。待认领时配置只保存码的哈希和到期时间。首次认领后移除哈希并保存候选供本机复核。确认在同一次原子写入内提交单人 DM 白名单和已绑定状态。重启或中断后以已提交状态为准，确认前始终没有新的权限。遇到选错候选、码过期或发码终端丢失时，执行 `profile pair-owner-cancel "$profile" --app-id "$app_id" --orca-session "$orca_home"`，再重新发码。绑定完成后以原 App、profile、Home 和状态根为准。给另一名用户绑定时新建专用 profile。

授权在下一次完整重载该 profile 时生效。看到 `bound` 后，按 Ctrl-C 停止前台实例，再用 `run --profile "$profile"` 启动。已注册的单 profile 服务用 `restart --profile "$profile"`。Supervisor 管理的实例在本机控制台停止再启动该 profile。随后用本人账号发普通私聊，检查原消息下的回复。

若需常驻，先停止前台实例，用同一候选程序和状态根运行 `start --profile "$profile"`。共存时为测试选择独立的服务标签、App 和 Home，独立保留安装与配置路径。Orca 请求锁还用到系统用户的家目录。合成离线测试需使用独立的系统 HOME 环境和合成 Orca CLI。卸载时按[后台运行](#后台运行)的命令仅停止并注销测试 profile，用 `npm uninstall --global --prefix "$scratch/npm" --cache "$scratch/npm-cache" lark-channel-bridge` 卸载候选。核对路径后，只清理上面创建的 scratch 目录。

### 分开授权私聊和指定群提及（开发分支）

在支持 `profile mention-groups --help` 的构建中，个人 Orca profile 可允许指定群内的真人成员直接 @机器人。私聊仍只放行 `access.allowedUsers` 中的用户。新建时使用可重复的 `--mention-group <chat-id>`，已有 profile 用下面的命令整体替换群名单：

```sh
lark-channel-bridge profile mention-groups orca 'oc_<group-chat-id>'
lark-channel-bridge restart --profile orca
```

填写本飞书应用下的群 ID。群成员获得的提及权限只在所列群生效；其他群、普通消息和 @全员均不会触发 Orca。使用 `profile mention-groups orca --clear` 清空群名单，随后重启以应用撤权。配置保存在 `profiles.orca.orca.mentionGroups`；显式空数组仍严格限制私聊，旧 profile 缺少该字段时沿用原规则。所有放行的消息共用这个 profile 指定的 Home。首次切换前请让旧版已受理的请求完成。缺少原始授权证据的旧回执可能继续占用该 Home，需逐条对账。

### 停止一条提问的交付

私聊中点原提问的「回复」，只发纯文本 `/stop`，无需 @。群聊中回复原提问，直接 @ 机器人并发送 `/stop`。提问和命令必须来自同一真人、同一应用和同一会话，有话题时也需在同一话题内。仅指向话题根消息时，飞书提供的信息无法区分显式引用和普通话题消息。请在话题内用「回复」引用一条非根提问。普通群查不到目标时，请群管理员确认应用可读取该群、指令消息和原提问。

桥接会取消尚未开始的本地发送，并拦截尚未认领的飞书回复。已进入发送流程的回复按回执证据确认。Orca 已受理的请求会继续观察到该请求结束。Orca 1.4.291 未提供受支持的请求级取消命令，原运行可能继续。原请求的受理回执丢失时，Home 可能保持占用，直到有证据确认该请求的状态。

新版可读取旧账本。旧提问能否被选为目标取决于账本是否已保存所需的发送者和会话证据。

#### 使用 /stop 后的回退

即使所有停止请求都已结算，也要一同保留新版桥接状态和原 Home 锁。新版格式保存停止指令、受保护发送的未受理凭据，以及已受理但没有验证答案的终态结果，旧版二进制会拒绝该格式。早期停止功能可能把停止记录写入旧格式，请先用新版打开账本完成格式升级。隔离回退时，停止新版服务、原样保留状态，再用独立的 `LARK_CHANNEL_HOME`、应用和 Orca Home 运行旧版。更换 `LARK_CHANNEL_HOME` 后，Home 锁仍位于系统用户的 `~/.lark-channel/registry/locks/orca-ask`。之后可用新版打开原状态目录并继续恢复原 Home。

## 首次启动 Claude Code 或 Codex CLI

本地 agent 已安装并登录时，可在全新的状态根目录下启动前台向导。已有配置时，此命令运行当前选中的 profile。

```bash
lark-channel-bridge run
```

第一次运行会进入扫码向导：

1. 终端渲染二维码。
2. 用飞书 App 扫码。
3. 选择或创建 PersonalAgent 应用。
4. 如果终端提示，选择本次要初始化的 agent。
5. 成功后配置写入 `~/.lark-channel/config.json`。

没有指定项目目录也可以启动。bridge 会创建一个 profile 托管的默认工作目录；启动后在飞书里发送 `/cd <path>` 切到实际项目。

如果已经有 PersonalAgent app，可以在初始化时传 `--app-id` 跳过创建应用流程；命令会提示输入 App Secret。

```bash
lark-channel-bridge run --app-id cli_xxx
# 或直接初始化并启动后台服务
lark-channel-bridge start --app-id cli_xxx
```

Lark 国际版应用可加 `--tenant lark`。

## 后台运行

`run` 适合首次配置和前台调试。确认 bot 能正常收发消息后，先用 `Ctrl-C` 停掉前台进程，再启动对应系统服务常驻后台。

请将此分支全局安装到稳定路径。按 profile 注册的独立系统服务会记录 Node 和 CLI 路径，运行 `run --profile <name>`。对已配置的 profile，可执行以下命令。

```sh
lark-channel-bridge start --profile orca
lark-channel-bridge status --profile orca
lark-channel-bridge restart --profile orca
lark-channel-bridge stop --profile orca
lark-channel-bridge unregister --profile orca
```

`stop` 同时禁用自动启动，`unregister` 移除服务注册并保留 profile 数据。可用 `lark-channel-bridge start --help` 查看服务参数。用 `start --web-ui` 安装**一个共享的 supervisor 服务**。服务启动时先拉起活动 profile，可通过 `lark-channel-bridge ui` 单独启停其中托管的其他 profile。`status --web-ui`、`restart --web-ui`、`stop --web-ui` 和 `unregister --web-ui` 作用于整个服务。显式 `--profile` 指向对应的独立系统服务。这四个命令省略两个选项时，如果活动 profile 没有独立服务定义、而 supervisor 已注册，就会转向 supervisor。

平台映射：
- **macOS**：launchd 用户代理 `ai.lark-channel-bridge.bot.<profile>`
- **Linux**：systemd 用户单元 `lark-channel-bridge.bot.<profile>.service`
- **Windows**：Task Scheduler 任务 `LarkChannelBridge.Bot.<profile>`，launcher 是 `.cmd`

daemon 日志在 `~/.lark-channel/profiles/<profile>/logs/daemon/`。

### 多 profile：分别运行 Claude 和 Codex

`profile use <name>` 同时写入状态根目录的 `active-profile` 文件和 `config.json` 的 `activeProfile` 字段。默认启动优先读前者，再回退到后者。显式传 `--profile <name>` 可以选择本次运行或独立服务，保留已有默认选择。每个 profile 会维护独立的应用凭据、会话、工作目录和日志。只有在需要同时连接多个 PersonalAgent 应用，或分别运行 Claude 和 Codex 时，才需要创建多个 profile：

```bash
lark-channel-bridge start --profile claude --agent claude
lark-channel-bridge start --profile codex --agent codex
```

例如只重启 Codex bot：

```bash
lark-channel-bridge restart --profile codex
lark-channel-bridge status --profile codex
```

## 命令速查

### 宿主 CLI

```text
lark-channel-bridge run [--profile <name>] [--agent claude|codex|orca] [--orca-session <address>] [--workspace <path>] [-c <config>]
lark-channel-bridge migrate [--profile <name>] [--agent claude|codex|orca] [--orca-session <address>]
lark-channel-bridge ps
lark-channel-bridge kill <id|#>
lark-channel-bridge --help
```

`profile use <name>` 会切换后续默认启动使用的 profile。需要同时跑 Claude / Codex 两个 bot、连接多套 PersonalAgent 应用，或做脚本化部署时，再使用这些 profile 管理命令：

```text
lark-channel-bridge profile create claude --agent claude
lark-channel-bridge profile create codex --agent codex
lark-channel-bridge profile list
lark-channel-bridge profile use <name>
lark-channel-bridge profile remove <name>
lark-channel-bridge profile remove <name> --purge --yes
lark-channel-bridge profile export <name> [--output ./profile.json] [--force]
lark-channel-bridge profile export <name> --include-secrets --yes
```

`profile remove` 默认归档本地状态，也可以删除当前激活的 profile。若还剩其他 profile，会自动切到下一个；若这是最后一个 profile，会清空 root config，之后可以用同名重新创建。只有加 `--purge --yes` 才会永久删除。`profile export` 默认脱敏 app secret；只有加 `--include-secrets --yes` 才会导出敏感配置。

如果某个 profile 被建成了错误的 agent 类型，先 `stop` 或 `unregister --profile <name>` 清理对应后台服务，再 `profile remove <name>`，然后用正确的 `--agent` 重新创建。

### Claude 和 Codex 的飞书内斜杠命令

| 命令 | 作用 |
|---|---|
| `/new`, `/reset` | 清空当前会话 |
| `/cd <path>` | 切换工作目录并重置会话 |
| `/ws list` | 列出命名工作空间 |
| `/ws save <name>` | 把当前工作目录保存为命名工作空间 |
| `/ws use <name>` | 切换到命名工作空间 |
| `/ws remove <name>` | 删除命名工作空间 |
| `/resume` | 恢复同 agent、工作目录、权限模式兼容的历史会话 |
| `/status` | 查看 profile、agent、工作目录、会话、lark-cli 身份和运行状态 |
| `/config` | 调整展示偏好、访问控制和 lark-cli 身份策略 |
| `/invite user @某人` | 允许用户私聊使用 bot |
| `/invite admin @某人` | 添加访问控制管理员 |
| `/invite group` | 允许当前群使用 bot |
| `/invite all group` | 允许 bot 所在的所有群使用 |
| `/remove user @某人`, `/remove admin @某人`, `/remove group` | 移除访问控制条目 |
| `/stop` | 停止当前 run，也可点卡片停止按钮 |
| `/timeout [N\|off\|default]` | 设置或清除当前会话的 idle watchdog |
| `/ps` | 列出本机 bridge 进程 |
| `/exit <id\|#>` | 停止指定 bridge 进程 |
| `/reconnect` | 强制 WebSocket 重连 |
| `/doctor [描述]` | 执行低敏诊断 |
| `/help` | 帮助卡片 |

私聊不需要 @。群和话题群默认必须 `@bot`；`@all` 会被忽略。支持的云文档评论里 @bot 就会触发回复。

## Claude 和 Codex 的回复展示与 COT

Claude 和 Codex 升级后沿用根配置 `profiles.<name>.preferences` 下的已有设置。`threadGroupReplies` 为 `true` 时，普通群也会在触发任务的原消息线程内回复。`alwaysShowTyping` 为 `true` 时，各种 IM 回复模式（含卡片、COT）都会尝试在触发消息上添加 Typing 反应。两项均未设置时，已有话题继续在线程内回复，仅非卡片且关闭 COT 的运行会尝试添加此反应。

`/config` 可以调整三类展示选项：

- **消息回复方式**：`消息卡片` 流式更新最终回复；`纯文本` 在 run 完成后一次性发送。
- **工具调用显示**：控制最终回复卡片 / markdown 中是否展示工具块。
- **COT 过程消息**：`关闭` 只发送最终回复；`简略` 先用 COT 消息展示 agent 的过程文本和工具摘要；`详细` 还会展示工具参数和截断后的输出。

开启 COT 后，bridge 会把过程消息和最终答案拆成两条消息。过程消息用于追踪 agent 做了什么；最终答案仍由 agent 原始文本生成，bridge 不做启发式过滤。若 agent 把最终答案也作为普通流式文本输出，COT 过程消息中可能会出现对应片段。

## lark-cli 身份策略

Orca 使用已有 Home 的工具环境，跳过 lark-cli 安装和绑定。Claude 和 Codex 使用当前 profile 的 lark-cli 目录：`~/.lark-channel/profiles/<profile>/lark-cli`。agent 子进程会收到指向这个目录的 `LARKSUITE_CLI_CONFIG_DIR`，所以一个 profile 里的个人授权不会共享给另一个 profile。

默认策略是 `bot-only`：lark-cli 使用应用 / bot 身份，不访问个人资源。当用户为了日历、邮箱、云盘等个人资源完成授权后，当前 profile 可以切到 `user-default`，保留应用身份，同时允许已授权的用户身份。owner/admin 可以在 `/config` 查看或切换这个策略；`/status` 会用 `lark-cli: app` 或 `lark-cli: user-ready` 展示当前摘要。

## Claude 和 Codex 的工作目录

每个 profile 都可以有一个默认工作目录：`workspaces.default`。新建 profile 时可以传 `--workspace <path>` 作为初始目录；没传时 bridge 会创建一个 profile 托管的默认工作目录。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `workspaces` 字段。

```json
{
  "workspaces": {
    "default": "/path/to/project"
  }
}
```

bridge 会检查所选目录存在、是目录，并且不是 `/`、Home 根、系统目录或临时目录根这类范围过大的位置。工作目录只是 agent run 的当前目录，不是文件系统 sandbox；agent 实际能访问哪些文件仍取决于本机 agent 进程及其权限模式。

## Claude 和 Codex 的权限模式

推荐给用户配置的是 `permissions.defaultAccess` 和 `permissions.maxAccess`。新 profile 默认两项都是 `full`，以保持 bridge 的本地工具、授权流程、文件写入等能力完整可用。如需收紧权限，可以改成 `workspace` 或 `read-only`；收紧后本地工具执行、登录 / 授权流程、文件写入等能力可能受限。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `permissions` 字段。

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

模式映射：

| Bridge access | Claude permission mode | Codex mode |
|---|---|---|
| `full` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `acceptEdits` | `workspace-write` |
| `read-only` | `plan` | `read-only` |

旧版 `sandbox` 字段仍可读取。bridge 保存 profile 后，会把该设置迁移为 canonical `permissions`。

## 数据目录

| 路径 | 内容 |
|---|---|
| `~/.lark-channel/config.json` | root config，包含 profiles 和 active profile |
| `~/.lark-channel/active-profile` | 最近选择的 profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | 会话状态 |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | agent-aware 会话索引 |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | 当前和命名工作空间绑定 |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | profile 本地加密 secret |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | 当前 profile 的 lark-cli 目录 |
| `~/.lark-channel/profiles/<profile>/media/` | 附件缓存 |
| `~/.lark-channel/profiles/<profile>/logs/` | 结构化运行日志 |
| `~/.lark-channel/registry/processes.json` | 本机进程注册表 |
| `~/.lark-channel/registry/locks/` | profile lock 和 app lock |

`LARK_CHANNEL_HOME` 指定 bridge 状态根目录。profile 托管的默认工作目录在同级的 `<root>-workspaces` 下。`LARK_CHANNEL_LOG_DAYS` 可以调整日志保留天数。

**App Secret 存储。** 扫码注册或交互输入 App Secret 后，bridge 将密文和盐存入该 profile 的 `secrets.enc` 和 `.keystore.salt`（POSIX 权限 0600，密文使用 AES 加密）。对应的 `accounts.app.secret` 通过 `bridge` exec provider 引用 `app-<app-id>`。生成的 getter 会使用安装时的路径。`secrets set --profile <name> --app-id <id>` 可更新该密文条目，`secrets list --profile <name>` 仅列出 ID。解析器还支持 `${VAR_NAME}` 及 `env`、`file`、`exec` 结构化引用。

**后台服务环境。** 系统服务定义记录安装时的 PATH 和 `LARK_CHANNEL_HOME`。确保该 PATH 能找到 `orca`，或在服务环境配置 `ORCA_CLI_COMMAND`。交互式 shell 中临时导出的变量不会自动保留。执行 `start` 时，bridge 会解析所选 profile 引用的环境变量 App Secret，并写入其加密存储。supervisor 托管的其他 profile 也需要在各自上线时能够解析自己的凭据。

## Claude 和 Codex 个人 profile 的聊天访问控制

**聊天访问默认是私有的：开箱即用时，只有"你"能在私聊和群聊里用这个 bot。** 这里的"你" = 创建 / 拥有这个飞书应用的人（也就是扫码把 bot 建起来的那位）。bot 会自动从飞书查出谁是应用 owner，所以**一个人用聊天入口完全不用配置**——你私聊它、在任意群里 @它都正常工作，其他人的聊天消息会被静默忽略（bot 不会回"你没权限"，免得暴露自己的存在）。云文档评论按文档权限生效，见下文。

想让别的同事或某些群也能用，就把他们加进下面三类名单：

| 名单 | 控制谁 | 加入 | 移除 |
|------|--------|------|------|
| **允许私聊的用户** | 谁可以私聊 bot | `/invite user @某人` | `/remove user @某人` |
| **响应的群** | bot 在哪些群里对**群内所有人**响应 | `/invite group`（当前群）/ `/invite all group`（bot 所在的全部群） | `/remove group`（当前群） |
| **管理员** | 谁能改设置、并能在任意群用 bot | `/invite admin @某人` | `/remove admin @某人` |

> `/invite`、`/remove` 这些命令只有**你（创建者）和管理员**能发。命令里 @ 的是**对方**（不是 @ bot），bot 会自动把 @ 解析成对应的人，你不用手动去找 ID。

### 两种"畅通无阻"的身份

- **你（创建者）**：不受任何名单限制——私聊、任意群、所有命令都能用，而且**永远锁不死自己**：哪怕名单配乱了，回到 bot 私聊发 `/config` 总能进来。在飞书后台把应用 owner 转给别人后，bot 也会自动跟着切换。
- **管理员**：能私聊、能用 `/config` 等管理命令，而且**不受"响应的群"名单限制**——无论群在不在名单里，bot 都会回他们。适合给一起维护 bot 的同事。

### 几种常见配置

- **只给自己用** → 什么都不用做，默认就是。
- **让某个同事能私聊 bot** → `/invite user @他`
- **让某个工作群里所有人都能用** → 在那个群里发 `/invite group`
- **第一次配，想把 bot 已经在的群一次性全开放** → 发 `/invite all group` 一键拉取 bot 所在的全部群加入名单，之后再用 `/remove group` 删掉不想要的
- **再拉个人一起当管理员** → `/invite admin @他`

### 还需要知道的

- 改完**下一条消息**就生效，不用重启。
- **群里默认要先 @bot 才会回**（私聊不用 @）。这是另一个独立开关（`/config` →"群里需要 @ bot"），和上面的名单是两回事。
- 陌生人发消息一律静默丢弃，不会有任何回复。唯一的例外：有人在一个还没开放的群里 @bot，bot 会回一句友好提示，告诉他可以让管理员发 `/invite group` 开放这个群。
- 云文档评论按文档权限生效：能在支持的文档里评论并 @bot 的人可以触发回复。

### 高级：直接改配置文件

不想在飞书里点的话，`/invite`、`/config` 背后写的是 `~/.lark-channel/config.json` 中对应 profile 的 `access` 字段。空白名单表示这个名单没人，不表示所有人都能用。下面只是 profile 里的字段片段，不要整段覆盖 `config.json`：

```json
{
  "schemaVersion": 2,
  "profiles": {
    "claude": {
      "agentKind": "claude",
      "access": {
        "allowedUsers": ["ou_xxxxxxxxxxxxx"],
        "allowedChats": ["oc_xxxxxxxxxxxxx"],
        "admins": ["ou_xxxxxxxxxxxxx"],
        "requireMentionInGroup": true
      }
    }
  }
}
```

`allowedUsers` / `admins` 填用户 `open_id`，`allowedChats` 填群 `chat_id`。手动找 ID 最简单的办法：让对方给 bot 发条消息（群里就 @ 它一下），然后看对应 profile 的日志（下例为 `claude`）：

```bash
grep '"event":"enter"' ~/.lark-channel/profiles/claude/logs/bridge-$(date +%Y%m%d).jsonl | tail -5
```

每行都带 `chatId`（群 / 私聊 ID）和 `senderId`（用户 `open_id`）。手改完后**重启 bridge**，或在允许的 admin 上下文里发 `/reconnect` 让它生效。日常调整还是 `/invite` / `/config` 更省事，直接改文件主要用于部署脚本预填。

## Claude 和 Codex 的云文档评论

云文档评论不再需要单独绑定工作目录或维护文档白名单。支持的文档评论里 @bot 后，bridge 会在同一个评论线程里回复。评论运行复用文档级 session key；没有记录过文档 cwd 时回退到用户 home 目录。

## Claude 和 Codex 常见问题

**bot 没反应 / agent 不回复**：通常是本机 `claude` 或 `codex` CLI 没登录，或者当前会话指向了不存在的工作目录。发 `/status` 看当前状态；`/new` 重开会话往往就好。

**agent 子进程假死（卡片停在最后一帧不动）**：支持 idle 探活。agent 一段时间没输出就会被 SIGTERM kill，卡片末尾会标出自动终止原因。默认关闭。开启方式：`/config` 设全局值（分钟），或 `/timeout 10` 只对当前会话生效；`/timeout off` 关掉当前会话的探活；`/timeout default` 清掉会话覆盖，回退到全局设置。

**图片发过去 agent 说看不到**：检查已安装版本，可使用此分支的 GitHub Release 压缩包升级。0.1.0 之前的版本有文件名去重 bug。

## 测试与 CI

本地检查：

```bash
pnpm test
pnpm typecheck
pnpm build
```

`pnpm test` 包含 unit、integration 和 process-level adapter 测试。CI 在 macOS、Ubuntu、Windows 上执行 `pnpm install --frozen-lockfile`、`pnpm test`、`pnpm typecheck` 和 `pnpm build`。

## 可选：遥测（Telemetry）

默认情况下 bridge **不上报任何数据**：没有指标、没有日志离开你的机器，也不引入任何遥测依赖。下面这个钩子在你主动开启前完全是空操作。

想接自己的监控时，用环境变量指向一个 default export（或导出 `createAdapter`）`AdapterFactory` 的模块：

```bash
LARK_CHANNEL_TELEMETRY_MODULE=your-telemetry-package lark-channel-bridge run
```

该模块会收到每一条 `log.*` 事件，以及错误 / 指标钩子，转发到任何你想要的地方。接口从包根导出：

```ts
import type { AdapterFactory, TelemetryAdapter, TelemetryEvent } from 'lark-channel-bridge';

const createAdapter: AdapterFactory = (meta) => ({
  emit(event) {/* 上报事件 */},
  recordError(err, ctx) {/* 上报异常 */},
  recordMetric(name, value, tags) {/* 上报指标 */},
  flush(timeoutMs) {/* 冲刷缓冲事件 */},
});
export default createAdapter;
```

模块不存在、工厂函数不合法、或者 adapter 抛错，都会降级为空操作——遥测永远不会阻止 bridge 启动，也不会打断日志。

## 上游与许可

本项目基于 [zarazhangrui/lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)。原项目的[产品使用说明](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e)介绍了 Claude / Codex 工作流。

[MIT](./LICENSE)

<img src="./assets/feedback-group-qr.png" alt="飞书反馈群二维码" width="360">
