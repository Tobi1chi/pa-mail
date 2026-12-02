<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-mail

**PA 后台邮件客户端：只读 IMAP 收信归档，确认后代发草稿**

**简体中文** · [English](README.en.md)

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Default_Assembly-4150D6?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[文档总览](https://github.com/Tobi1chi/DSH-OpenPA) · [发行组装](https://github.com/Tobi1chi/pa-app) · [模块文档](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-mail.md)

</div>

`pa-mail` 是面向 PA 的后台邮件客户端，用户可以继续使用原有的邮件 App。它通过只读 IMAP 收取邮件并在本地 SQLite 归档，在用户明确确认后再代发草稿。

## 工作区结构

| 包名 | 路径 | 说明 |
| --- | --- | --- |
| `@pa-mail/core` | `packages/core` | 收信归档、草稿/发送状态机、DKIM/DMARC 验真与事件待发表 |
| `@pa-mail/cli` | `packages/cli` | 命令行入口（`pa-mail`） |
| `@pa-mail/dsh` | `packages/dsh` | DSH `0.2.2-rc.5` Cordis 插件与工具集成 |

## 安装与配置

需要 **Node.js 24.9** 或更新版本。在仓库根目录运行：

```sh
npm install --ignore-scripts
npm exec -- pa-mail --help
```

下文的 `pa-mail` 可以写成 `npm exec -- pa-mail`，也可以直接从项目的 `node_modules/.bin` 运行。

```sh
pa-mail add gmail
pa-mail check gmail
pa-mail run
```

- `add` 会依次询问邮箱地址、账号 ID、邮箱归属（`user` / `pa`）和授权码：
  - **Gmail**：需开启两步验证并生成应用专用密码。
  - **QQ 邮箱 / 163 邮箱**：在各自网页版设置中开启 IMAP/SMTP 并生成授权码，CLI 会按邮箱类型提示具体入口。
  - 授权码可在终端不回显输入，也可通过 `--password-stdin` 从标准输入传入。
- **自定义邮箱**可显式指定服务器和加密方式：

```sh
pa-mail add custom --id pa --owner pa --address pa@example.org \
  --imap-host imap.example.org --imap-port 993 --imap-security tls \
  --smtp-host smtp.example.org --smtp-port 465 --smtp-security tls
```

### 数据目录与文件布局

默认数据目录解析顺序为 `$PA_DATA_DIR/pa-mail` → `$DSH_HOME/pa-mail` → `~/.dsh/pa-mail`，也可通过 `--data-dir /path/to/pa-mail` 直接指定。目录权限为 `0700`，敏感文件权限为 `0600`。

- `config.json`：账号配置；`secrets.json`：授权码（服务会自动重载变更）。
- 每个账号可单独配置代理（IMAP 与 SMTP 共用）、同步已发送邮件、回填天数和轮询间隔。
- 草稿箱与已发送文件夹默认按服务器 `special-use` 标记查找；若识别失败，可先运行 `pa-mail folders <id>`，再设置 `folders.drafts` 或 `folders.sent`。
- 将 `folders.drafts` 设为 `"local"` 后，新草稿仅保存在本地。
- 完整配置字段与核心导出契约见 [实现契约](docs/contract.md)。

## 使用

### CLI 命令

| 命令 | 用途 |
| --- | --- |
| `pa-mail run` | 常驻收信，可用 `Ctrl+C` 停止 |
| `pa-mail login <id>` | 更新邮箱授权码 |
| `pa-mail list`、`pa-mail status` | 查看账号和存档状态 |
| `pa-mail check [id]` | 检查 IMAP、SMTP、IDLE 和文件夹 |
| `pa-mail folders <id>` | 列出邮箱文件夹 |
| `pa-mail search 改约` | 搜索本地存档 |
| `pa-mail show mail:1`、`pa-mail show thread:1` | 阅读单封邮件或整个会话，查看附件和主人验证结果 |
| `pa-mail draft` | 创建或改写纯文本草稿 |
| `pa-mail drafts` | 查看草稿状态 |
| `pa-mail send draft:1` | 查看草稿全文并在终端确认发送 |
| `pa-mail remove <id>` | 移除配置和授权码，保留本地存档 |

> `list`、`status`、`check`、`search` 支持 `--json` 输出。

### 草稿与发送

回复已有邮件时，先保存草稿再确认发送：

```sh
pa-mail draft --reply-to mail:1 --body "可以，周四三点见。"
pa-mail send draft:1
```

- 新写邮件用 `--account` 选择发件邮箱，`--to`、`--cc`、`--bcc` 可重复传入。
- 用 `--body-stdin` 可从文件或管道读取正文；用 `--draft draft:1` 改写现有草稿。
- `send` 要求输入和输出都连接到终端，并需键入「发送」确认。
- 发送结果不明时请先检查「已发送」文件夹；确需重发时加 `--resend-unknown` 并单独再确认一次。
- 真实邮箱接入与逐项验证见 [真实邮箱接入与测试清单](docs/real-mailbox-checklist.md)。

### Core 服务（`@pa-mail/core`）

`createMailService` 导出线程查询、附件按需下载、草稿保存、确认后发信与事件发布能力：

- 首次回填静默入库并记录 UID 基线，基线之后的新信逐封写入事件待发表；接上 publisher 后继续投递待发事件，最长保留 14 天。
- PA 邮箱中的主人文字仅在通过可信 DMARC 或本地 DKIM 验证后才会附到事件中，且事件整体仍按外部内容处理。
- 程序调用流程：`draft` 保存草稿 → `prepareSend` 获取服务器版本并展示给用户确认 → 将 `draftId`、`revision` 与 `contentHash` 传给 `send`。
- SMTP 在传送正文后失去响应时，服务会尝试在已发送文件夹核对；结果仍不明时保留草稿，不会自动重发。

## 接入 DSH

插件通过 `@pa-mail/dsh` 工作区提供，按 DSH `0.2.2-rc.5` 接口开发。安装本地 bundle 需要 `dsh` 和 `pnpm` 在 `PATH` 上：

```sh
npm install --ignore-scripts
export PA_MAIL_DIR="$HOME/.dsh/pa-mail"
dsh plugin --profile pa add ./packages/dsh
pa-mail --data-dir "$PA_MAIL_DIR" add gmail
pa-mail --data-dir "$PA_MAIL_DIR" check gmail
dsh --profile pa --dump-config
dsh --profile pa
```

- `PA_MAIL_DIR` 指向实际数据目录；省略时插件与 CLI 使用相同的默认目录。插件可先加载，账号稍后再加。
- CLI 与插件可同时读取同一存档，由取得锁的进程负责收信。
- **工具链路**：`mail_search` 检索邮件 → `mail_read` 读信或取附件 → `mail_draft` 保存草稿 → `mail_send` 请求用户确认发送。
  - 审批卡片展示发件邮箱、收件人、抄送、密送、主题、正文与附件名；正文超过 8000 字时会在审批中标出全文位置。
  - 审批后草稿若有改动须重新确认；投递结果不明时先询问用户是否接受重复投递风险。
- **可选协作服务（支持热插拔）**：
  - 装有 `paAgentmsg` 时，插件会补投本地待发事件。
  - 装有 `paPolicy` 时，进入模型的外部邮件内容会先经过检查；只有单独标出的「主人写的（已验证）」可作为主人交代。
- **来源读取与网关规则**：
  - `paMailSource.read({ id })` 支持卡片引用的 `mail:编号` 和 `thread:编号`，返回主题、发件人和正文；Gmail 邮件存在 Message-ID 时还会返回 `webUrl`。
  - 装有通道网关时，网页 `approval.rules.externalMail` 控制普通 `mail_send` 是否请求审批；投递结果不明时的重发仍会强制确认。

> **安全边界提示**：能够运行 shell 的 agent 若拥有同账号的文件读取权限，即可读取 `secrets.json`，且能开伪终端的程序亦可模拟终端输入。请务必在 DSH 的 bash 沙箱中禁止访问整个邮件数据目录（包括通过 `PA_MAIL_DIR` 或 `--data-dir` 指定的路径）。

## 已知不足

- 收信和发送目前在假服务器上验证；Gmail、QQ、163 的真实登录、App 内线程表现及服务器自动保存已发送邮件的策略仍需实测。
- 服务器不支持 `UIDPLUS` 时，pa-mail 先标记确认过的自有草稿，再用 `SEARCH DELETED` 核对，确认只有这一封待删除时才执行 `EXPUNGE`；其他客户端在两条命令之间标记删除会有短暂竞争窗口。
- 正文按部分限长，HTML 转文本会跳过常见隐藏元素和内联隐藏样式；附件仅下载文件，不解析内容。
- CLI 与 DSH 工具仅支持编写纯文本，暂不支持添加发送附件或编辑富文本；邮件 App 中已有的附件和 HTML 会随确认发送的服务器草稿保留，需编辑这类草稿时请在原 App 中修改。
- 邮件事件逐封发布，合并由 `pa-agentmsg` 处理。
- 邮件已发出但「已发送」文件夹仍待核对时，CLI 会提示等待，由运行中的 `pa-mail run` 或 DSH 插件继续核对。

## 开发与验证

```sh
npm run typecheck
npm test
```

- 集成测试使用动态端口上的假 IMAP 和假 SMTP；DKIM 测试使用注入的 DNS 记录。
- DSH 测试使用真实 `ToolsService` 和工具管线，审批、内容检查与事件发布使用测试服务。
- 验收测试位于 `acceptance/`（执行 `bash acceptance/run.sh`；真 DSH 用例环境变量见 [acceptance/dsh.test.mjs](acceptance/dsh.test.mjs) 头部）。

## 文档与许可

- [设计文档](docs/design.md) · [实现契约](docs/contract.md) · [真实邮箱接入与测试清单](docs/real-mailbox-checklist.md) · [测试报告与遗留问题](REPORT.md)
- 许可证：MIT（见 [LICENSE](LICENSE)）
