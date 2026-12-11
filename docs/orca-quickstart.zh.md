# Orca Home 中文快速开始

```text
请帮我在运行 Orca 的本机 Mac 上部署一个飞书私聊入口，让我发给专用飞书 App 的普通私聊进入我指定的 Orca Home，并由同一个 App 回复原消息。你是部署执行者。Home 是实际接收消息的另一个本机对话。

先确认本机 Orca 已安装并登录、正在运行，终端的 PATH 能找到 orca，并有 Node.js ≥20.12.0 和 npm。用 orca agent list --environment local --json 查询本机会话，再用 orca agent show <地址> --environment local --json 核对位置。请我确认工作区、对话和完整的 orca_session_id: 地址。目标须为指定的结构化、非群组聊天，已顺利完成一轮对话。我没有指明或你无法确认时，停在选择处等我确认。不要改用你的工作群、其他服务的 Home 或另建一个对话来代替。

请我用有应用管理权限的账号登录飞书开放平台开发者后台 https://open.feishu.cn/app 。打开专用企业自建应用，在「凭证与基础信息 → 应用凭证」查看完整 App ID。用租户、完整 App ID 和对应私聊机器人区分同名应用。请我或 owner 确认 App 和 Home 均未被其他服务使用。目标或归属未确认就停在选择处，缺权限就停在授权处。完全未发布的 App 先启用机器人、配置接收私聊及以机器人身份回复的必要权限，首次发布并等租户批准生效，让 bot-info 能查到机器人身份。已具备这些能力的发布版可跳过首次发布。

和我确认新 profile 名、独立的稳定 npm 安装路径及 LARK_CHANNEL_HOME（配置和状态根）。profile 以 ASCII 字母开头，只含 ASCII 字母、数字、短横线，避开保留名 supervisor。如需常驻，先核对 ai.lark-channel-bridge.bot.<profile> 标签和 ~/Library/LaunchAgents/ai.lark-channel-bridge.bot.<profile>.plist 都未占用。不要复用或修改已有服务的 App、profile、安装、配置、状态、标签或 Home。

只从 Donghao-Zhao/lark-coding-agent-bridge 安装 v0.8.2-orca.1 公开预发布包。把下列文件下载到独立目录，先用 shasum -a 256 -c SHA256SUMS 验证 tarball，再确认其 SHA-256 等于 adbdd649e0cae37b99d2f38bbc85af8d515f1345e66b973a62e144752856ac93。校验通过后，用 npm install --global --prefix <独立安装路径> --cache <独立缓存路径> ./lark-channel-bridge-0.8.2-orca.1.tgz，再用该 prefix 下 bin 里的 lark-channel-bridge 检查 --version。校验失败或版本不符就停下。后续始终使用这个程序和同一 LARK_CHANNEL_HOME。
发布包 https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/download/v0.8.2-orca.1/lark-channel-bridge-0.8.2-orca.1.tgz
SHA256SUMS https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/download/v0.8.2-orca.1/SHA256SUMS
同版 README 账号绑定步骤 https://github.com/Donghao-Zhao/lark-coding-agent-bridge/blob/v0.8.2-orca.1/README.zh.md#一次性绑定飞书账号

请校验和安装公开包，再准备命令。我打开两个仅自己可见的本机交互终端，使用相同的绝对 bridge 路径和 LARK_CHANNEL_HOME。在这两个新部署终端执行 unset ORCA_CLI_COMMAND，把确认的同一个本机 orca 程序所在目录放到 PATH 最前，再用 command -v orca 核对是该绝对路径。前台和常驻都由这套环境经 PATH 找 Orca。请勿修改用户配置或其他服务环境。

第一终端由我运行 profile create <profile> --agent orca --orca-session <完整 Home 地址> --pair-owner --app-id <App ID>，只在终端隐藏提示中输入 App Secret。已有 Lark 国际版 App 时加 --tenant lark。实测扫码向导曾未推进，已有 App ID 加隐藏输入已通过验收，扫码成功率和全自动创建尚未验证。--pair-owner 会创建 dmOnly 空名单。核对创建输出的应用名，再用 profile pair-owner-status <profile> --app-id <App ID> --orca-session <完整 Home 地址> 核对 App、profile、Home 和 ready。运行 run --profile <profile>，等这个空名单 profile 的 WebSocket 连上。尚未发布订阅时，保持该实例在线，在开发者后台「事件与回调 → 事件配置」保存「使用长连接接收事件」，添加 im.message.receive_v1，再发布含订阅的版本，确认生效且我的账号在可用范围内后发码。已有就绪 App 可跳过后台设置及发布。

第二终端由我运行 profile pair-owner <profile> --app-id <App ID> --orca-session <完整 Home 地址>，独占完整的 /pair-owner 配对行。Secret、配对行及本机输出只由我操作，避开执行 bot 可读的终端、工具记录、截图和其他聊天。即使没有本机事件记录，也先以同一组选项查询 pair-owner-status，核对 App、profile、Home、本次 pending 和到期时间。五分钟内由我向确认的 App 私聊发送整行一次，随即用相同组选项再查，核对同一组目标和到期时间下 pending 已变为 claimed。配对消息不会收到回复，桥接自动取得 open_id。

已有合规只读凭证时，我可在本机用同一 App 查询 GET /open-apis/im/v1/messages/{message_id}?user_id_type=open_id，按候选 message_id 核对发送者、chat 和我刚发的消息。无需同事查询或输入 open_id。发出前已 claimed、怀疑配对行外泄或无法确认候选时，停止确认并用同一组选项执行 profile pair-owner-cancel 后再发码。确认是我发的那一条后，我在本机运行 profile pair-owner-confirm <profile> --app-id <App ID> --orca-session <完整 Home 地址>，对照同一候选并输入 yes，再单独运行 pair-owner-status。看到 bound 才在第一终端停掉并重新运行此 profile。本人向同一个 App 发一条带短标记的普通私聊，检查指定 Home 收到提问，且该 App 在飞书原消息下恰好回复一条。

需要常驻时，用同一 Mac 用户的 Aqua GUI 终端。核对 launchctl managername 为 Aqua、manageruid 等于 id -u，且 launchctl print gui/<UID> 成功。确认专用 ASCII 名、bridge 绝对路径、配置根、同一 Orca 路径和选中 App/profile/Home 的 bound 状态。检查对应 plist（含悬空链接）不存在，在成功且格式正常的 launchctl list 中核对标签缺席，且 launchctl getenv ORCA_CLI_COMMAND 成功、值为空或精确等于已选路径。各查询须无 stderr，遇到失败、查错域、异常返回或冲突就保留前台，保持 launchd 全局环境原状。通过后只停止本次前台实例，复查后用相同环境运行 start --profile <profile> 和 status --profile <profile>。保留安装和状态目录。本人另发带不同标记的新私聊，再核对目标 Home 与原消息下恰一条同 App 回复。请分别检查前台、常驻和服务重启后的回复。
```

## 1. 选定本机 Home 和飞书 App

请在运行 Orca 的 Mac 上打开终端，确认 Orca 已安装并登录、正在运行，目标 Home 的 agent 可完成对话。预构建包需要 Node.js **≥20.12.0** 和 npm。下面命令适用于 Bash 和 zsh。[v0.8.2-orca.1 公开预发布版](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/tag/v0.8.2-orca.1)

```sh
node --version
npm --version
command -v orca
orca agent list --environment local --json
```

在 Orca 中打开你要接收消息的聊天，确认它是结构化的非群组聊天，并已完成一轮问答。可从聊天菜单复制 **Copy Orca Session ID**，也可在列表中按工作区和聊天核对 `kind: chat` 与 `orcaSessionId`，再用 `orca agent show 'orca_session_id:<home-id>' --environment local --json` 确认位置。让同事确认有歧义的目标。把确认的 Home 专用于这个入口，避免挑选执行部署的 bot 群聊、现有服务的 Home 或新的替代会话。

用有管理权限的账号打开飞书开放平台开发者后台，选择企业自建应用，在「凭证与基础信息 → 应用凭证」查看完整 App ID。核对租户、完整 App ID 和对应的私聊机器人。同名时请应用负责人核对 ID 和实际机器人。对照部署记录或让负责人确认 App ID 和 Home 均未被其他服务占用。选址或资源归属待确认时停在选择处，后台权限待确认时停在授权处。[飞书开发者后台](https://open.feishu.cn/app)

- **已有就绪 App。** 核对机器人已启用、开通接收私聊及以机器人身份回复的权限、已发布使用长连接订阅 `im.message.receive_v1` 的版本，且我的账号在可用范围内。第 3 步前台连接成功后即可配对。
- **完全未发布的 App。** 先启用机器人、配置上述权限并发布初始版本，等租户批准并生效。SDK 要先通过 `GET /open-apis/bot/v3/info` 查到机器人身份，才能建立 WebSocket。已有版本满足这一步时可以直接创建 profile。长连接订阅在第 3 步连接后发布。[飞书获取机器人信息](https://open.feishu.cn/document/ukTMukTMukTM/uAjMxEjLwITMx4CMyETM.md)

## 2. 安装固定版本

在稳定路径下创建本次安装独占的目录。该目录包含独立的 npm 安装与缓存，随后用其中的 `bridge` 子目录作为 `LARK_CHANNEL_HOME`。每个新部署使用自己的配置、状态和日志，另选本机未使用的 profile 名。Orca 请求锁按本机系统用户和 Home 地址管理，所以即使配置根分开，也要给各入口各自的专用 Home。下载核对失败时在这一步停下。[发布包](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/download/v0.8.2-orca.1/lark-channel-bridge-0.8.2-orca.1.tgz) · [SHA256SUMS](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/download/v0.8.2-orca.1/SHA256SUMS) · [同版 README](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/blob/v0.8.2-orca.1/README.zh.md#安装此分支)

```sh
install_root="$HOME/.local/share/lark-orca-bridge"
mkdir -p "$install_root" &&
bridge_dir="$(mktemp -d "$install_root/install.XXXXXXXX")" &&
(
  cd "$bridge_dir" &&
  release='https://github.com/Donghao-Zhao/lark-coding-agent-bridge/releases/download/v0.8.2-orca.1' &&
  asset='lark-channel-bridge-0.8.2-orca.1.tgz' &&
  sha256='adbdd649e0cae37b99d2f38bbc85af8d515f1345e66b973a62e144752856ac93' &&
  curl -q -fLsS "$release/$asset" -o "$asset" &&
  curl -q -fLsS "$release/SHA256SUMS" -o SHA256SUMS &&
  shasum -a 256 -c SHA256SUMS &&
  printf '%s  %s\n' "$sha256" "$asset" | shasum -a 256 -c - &&
  npm install --global --prefix "$bridge_dir/npm" --cache "$bridge_dir/npm-cache" "./$asset" &&
  "$bridge_dir/npm/bin/lark-channel-bridge" --version
) &&
printf '安装目录：%s\n' "$bridge_dir"
```

确认版本输出为 `0.8.2-orca.1`，保存打印出的安装目录。安装命令中的 `./` 指向刚校验的 tarball，npm 上的同名包是上游项目。[Tag 提交](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/tree/v0.8.2-orca.1)

## 3. 绑定飞书账号，发一条私聊试试

打开两个只对自己可见的本机交互终端。两个终端填同一组值，`orca_bin` 使用第 1 步确认的 `orca` 绝对路径。这次部署需取未使用的专用 profile 名，以 ASCII 字母开头，只含 ASCII 字母、数字和短横线，保留名 `supervisor` 留给共享服务。预备常驻时，取名也核对第 4 步的标签及 plist。只在这两个新终端清除 `ORCA_CLI_COMMAND`，使前台和 LaunchAgent 都通过 `PATH` 找到同一个 `orca` 程序。

```sh
bridge_dir='<刚才打印的安装目录>'
bridge="$bridge_dir/npm/bin/lark-channel-bridge"
orca_bin='<确认的本机 orca 绝对路径>'
export LARK_CHANNEL_HOME="$bridge_dir/bridge"
profile='<新的 ASCII profile 名>'
app_id='<完整 App ID>'
orca_home='orca_session_id:<home-id>'

if [[ "$orca_bin" == /*/orca && -x "$orca_bin" ]]; then
  unset ORCA_CLI_COMMAND && export PATH="${orca_bin%/*}:$PATH"
fi

check_deployment() (
  export LC_ALL=C
  if [[ "$profile" =~ ^[A-Za-z][A-Za-z0-9-]*$ && "$profile" != supervisor &&
        "$bridge_dir" == /* && "$bridge" == "$bridge_dir/npm/bin/lark-channel-bridge" &&
        -x "$bridge" && "$LARK_CHANNEL_HOME" == "$bridge_dir/bridge" &&
        "$orca_bin" == /*/orca && -x "$orca_bin" && -z "${ORCA_CLI_COMMAND+x}" &&
        "$(command -v orca)" == "$orca_bin" ]] &&
     [ "$("$bridge" --version)" = '0.8.2-orca.1' ]; then
    printf 'bridge=%s\nLARK_CHANNEL_HOME=%s\norca=%s\n' "$bridge" "$LARK_CHANNEL_HOME" "$orca_bin"
  else
    printf '%s\n' '请核对专用 ASCII profile 名、安装及配置路径、版本和 Orca CLI。' >&2
    exit 1
  fi
)

check_binding() {
  local binding_output
  binding_output="$("$bridge" profile pair-owner-status "$profile" --app-id "$app_id" --orca-session "$orca_home")" || return 1
  printf '%s\n' "$binding_output"
  printf '%s\n' "$binding_output" | grep -Fxq "Owner binding: $1"
}
```

在第一个终端执行创建并在隐藏提示中输入 App Secret。已有 Lark 国际版 App 时在创建命令末尾加 `--tenant lark`。在自己的本机终端操作 Secret 和后续发码，该窗口及输出留在本机。工作 bot 可以准备命令，Secret 和配对行始终在本机操作，避免进入 bot 的终端、工具记录、截图或其他聊天。实测扫码向导曾停在二维码，使用已有 App ID 和隐藏输入完成了登记及实际收发。扫码成功率和后台全自动配置尚未验证。[同版 README 的一次性绑定步骤](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/blob/v0.8.2-orca.1/README.zh.md#一次性绑定飞书账号)

```sh
check_deployment &&
  "$bridge" profile create "$profile" --agent orca --orca-session "$orca_home" --pair-owner --app-id "$app_id"
```

确认凭证校验输出的应用名正确，创建的是本次选择的 profile。`--pair-owner` 创建 `dmOnly`（仅私聊）空白名单，绑定前普通消息不会触发 Home。下方 `check_binding ready` 用 `pair-owner-status` 核对选定的 App、profile、Home 和 `ready` 状态，通过后才启动前台。

```sh
check_deployment && check_binding ready && "$bridge" run --profile "$profile"
```

先等同一个空名单 profile 的 WebSocket 已连接。**首次设置订阅时保持前台在线**，在开发者后台进入「事件与回调 → 事件配置」，保存「使用长连接接收事件」，添加 `im.message.receive_v1` 并发布含订阅的版本。确认版本已生效、你的账号在可用范围内，再发配对码。已有就绪 App 在前台连通后可直接配对。[飞书设置订阅方式](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/long-connection-mode.md)

在第二个终端生成配对码，直接在这个终端看输出。

```sh
check_deployment &&
  "$bridge" profile pair-owner "$profile" --app-id "$app_id" --orca-session "$orca_home"
```

复制完整的 `/pair-owner` 行，在本机终端先查本次状态。核对同一 App、profile、Home，看到 `pending` 并核对本次到期时间后，才用自己的账号向**确认的 App 私聊**发送整行一次（五分钟有效）。随即用同一个命令再次查询，确认同一组目标和到期时间下，本次 `pending` 已转为 `claimed`。配对消息不会收到回复。

```sh
"$bridge" profile pair-owner-status "$profile" --app-id "$app_id" --orca-session "$orca_home"
```

如果已经有这个 App 的消息只读权限，可以在本机调用 `GET /open-apis/im/v1/messages/{message_id}?user_id_type=open_id`，按候选 `message_id` 核对消息 ID、原发送者、所属聊天和刚发的消息。消息正文留在本机终端。桥接从该 App 的已验证事件取得 `open_id`，无需同事查询或手填。[飞书获取指定消息](https://open.feishu.cn/document/server-docs/im-v1/message/get.md)

若发送前已出现 `claimed`、怀疑配对行暴露、过期，或无法确认候选，先停止确认。用 `profile pair-owner-cancel` 带相同的 profile、`--app-id` 和 `--orca-session` 取消，再重新发码。

确认候选对应刚发的那一条消息后，在第二个终端执行下面的命令，对照同一候选并输入 `yes`。接着查状态，以 `Owner binding: bound` 为准。

```sh
"$bridge" profile pair-owner-confirm "$profile" --app-id "$app_id" --orca-session "$orca_home" &&
  check_binding bound
```

看到 `bound` 后，在第一个终端按 **Ctrl-C** 停止本次前台实例，再执行下面的命令重载。

```sh
check_deployment && check_binding bound && "$bridge" run --profile "$profile"
```

等前台重新连接。给同一个 App 发一条带标记的新普通私聊，例如「请只回复 前台-测试」。在指定 Home 核对这条提问，再检查飞书原消息下恰有一条来自同一个 App 的回复。

## 4. 按需改为常驻

在运行 Orca 的同一 Mac 用户的 **Aqua 图形登录会话**中打开本机终端，沿用第 3 步的终端设置。在前台仍运行时先执行下方检查。它核对 App、profile、Home、安装及状态路径，验证当前 launchd 上下文和 `gui/<UID>`，再从成功列出的服务中确认该标签缺席。覆盖值只接受成功读取的空值或已选 Orca 路径。查询失败、出现 stderr、返回异常或发现冲突时，保留前台运行。以下检查只读 launchd，不修改其全局环境。

```sh
check_launchd() (
  check_deployment && check_binding bound || exit 1
  export LC_ALL=C
  set -o pipefail
  proof_dir="$(mktemp -d)" || exit 1
  trap 'rm -f "$proof_dir/out" "$proof_dir/err"; rmdir "$proof_dir"' EXIT
  refuse() { printf '%s\n' "$1 请保留前台运行。" >&2; exit 1; }
  read_launch() {
    /bin/launchctl "$@" >"$proof_dir/out" 2>"$proof_dir/err" &&
      [ ! -s "$proof_dir/err" ]
  }
  value_is() { printf '%s\n' "$1" | /usr/bin/cmp -s - "$proof_dir/out"; }

  login_uid="$(/usr/bin/id -u)" || exit 1
  if ! read_launch managername || ! value_is Aqua ||
     ! read_launch manageruid || ! value_is "$login_uid"; then
    refuse '当前终端无法确认属于该用户的 Aqua 登录域。'
  fi
  if ! { /bin/launchctl print "gui/$login_uid" | /usr/bin/awk 'NF { found=1 } END { exit !found }'; } 2>"$proof_dir/err" ||
     [ -s "$proof_dir/err" ]; then
    refuse '无法查询目标 GUI 域。'
  fi

  label="ai.lark-channel-bridge.bot.$profile"
  plist="$HOME/Library/LaunchAgents/$label.plist"
  if [ -e "$plist" ] || [ -L "$plist" ]; then
    refuse "已存在 plist $plist。"
  fi
  if ! read_launch list || ! /usr/bin/awk -v label="$label" '
    NR==1 { if (NF!=3 || $1!="PID" || $2!="Status" || $3!="Label") bad=1; next }
    NF!=3 || $1!~/^(-|[0-9]+)$/ || $2!~/^-?[0-9]+$/ { bad=1 }
    $3==label { loaded=1 }
    END { exit (NR==0 || bad || loaded) }
  ' "$proof_dir/out"; then
    refuse "标签 $label 已加载，或无法核对服务列表。"
  fi
  if ! read_launch getenv ORCA_CLI_COMMAND; then
    refuse '无法读取当前 GUI 域的 Orca 覆盖值。'
  fi
  if [ -s "$proof_dir/out" ] && ! value_is '' && ! value_is "$orca_bin"; then
    refuse 'launchd 的 Orca 覆盖值与选定路径不符。'
  fi
  printf '可注册独立服务 %s\n' "$label"
)
check_launchd
```

看到「可注册独立服务」后，只停止本次前台实例（**Ctrl-C**）。在刚才执行检查的终端重新检查并启动。若检查未通过，用第 3 步恢复前台。

```sh
check_launchd && "$bridge" start --profile "$profile" &&
  "$bridge" status --profile "$profile"
```

核对 `status` 显示的是本次独立服务。LaunchAgent 会记录 Node、bridge 路径、`PATH` 和 `LARK_CHANNEL_HOME`，继续使用刚才前台验证过的 Orca 程序。保留安装与状态目录。用不同标记发一条新的普通私聊，例如「请只回复 常驻-测试」，核对指定 Home 收到该提问，且飞书原消息下恰有一条同 App 回复。日后需要重启这个服务时，使用同一套终端设置和 `"$bridge" restart --profile "$profile"`。验收时依次检查前台、常驻及服务重启后的回复。[同版 README 的后台运行](https://github.com/Donghao-Zhao/lark-coding-agent-bridge/blob/v0.8.2-orca.1/README.zh.md#后台运行)


## 5. 查看实时执行记录，或停止一条提问

前台私聊跑通后，可以把一次提问的执行卡和正式回复分开发送。先在飞书开发者后台为该应用启用创建和更新卡片的权限（CardKit），并在「事件与回调」配置长连接接收卡片回调（`card.action.trigger`）。发布版本并等它生效。要显示工具执行明细，还需要用该飞书应用的所有者账号提问，Bridge 会核对应用的 owner。

停止这次的前台进程或后台服务，再打开 `$LARK_CHANNEL_HOME/config.json`。在 `profiles` 里找到这次的 profile，在它已有的 `orca` 对象中加入下面四个字段，按 JSON 语法和原有字段用逗号隔开，保留 `session`、账号绑定和其他已有设置。保存后用原来的安装路径和配置目录重启。

```json
"dmFinalCard": true,
"dmLiveCard": true,
"dmLiveThought": true,
"dmSplitAnswer": true
```

发一条普通私聊。飞书会先在原提问下显示执行卡，任务结束后再单独发正式回复。要停正在处理的提问，可以点执行卡里的「停答」，也可以对**原提问**点「回复」并发送 `/stop`。Orca 桌面端 1.4.298 的停答已在原版飞书接入环境验证，Bridge 会先核对原提问对应的轮次。启用双消息的 V6 账本要由支持 V6 的 Bridge 继续读取。升级已有部署前，先等当前提问完成，并备份原配置和状态目录。
