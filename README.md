# pa-mail

pa-mail 是后台邮件客户端。用户可以继续用原来的邮件 App。pa-mail 用只读 IMAP 收取邮件，在本地 SQLite 归档，并在收到确认后代发草稿。

## 安装与配置

需要 Node.js 24.9 或更新版本。在仓库根目录运行：

```sh
npm install --ignore-scripts
npm exec -- pa-mail --help
```

下文的 `pa-mail` 可以写成 `npm exec -- pa-mail`，也可以从项目的 `node_modules/.bin` 运行。

```sh
pa-mail add gmail
pa-mail check gmail
pa-mail run
```

`add` 会询问邮箱地址、账号 ID、邮箱归属和授权码。Gmail 需要开启两步验证并生成应用专用密码。QQ 邮箱和 163 邮箱在各自的网页版设置中开启 IMAP/SMTP 并生成授权码。CLI 会根据邮箱类型显示具体入口。授权码可以在终端不回显地输入，也可以通过 `--password-stdin` 从标准输入交给 CLI。

自定义账号可以指定服务器和加密方式：

```sh
pa-mail add custom --id pa --owner pa --address pa@example.org \
  --imap-host imap.example.org --imap-port 993 --imap-security tls \
  --smtp-host smtp.example.org --smtp-port 465 --smtp-security tls
```

默认数据目录是 `$PA_DATA_DIR/pa-mail`，其次是 `$DSH_HOME/pa-mail`，最后是 `~/.dsh/pa-mail`。用 `--data-dir /path/to/pa-mail` 可直接指定实际目录。目录权限为 0700，敏感文件权限为 0600。

账号设置在 `config.json`，授权码在独立的 `secrets.json`。服务会重载变更。每个账号可以配置代理（IMAP 和 SMTP 共用）、同步已发送邮件、回填天数和轮询间隔。草稿箱和已发送文件夹默认按服务器的 special-use 标记查找。如果识别失败，运行 `pa-mail folders <id>`，再设置 `folders.drafts` 或 `folders.sent`。将 `folders.drafts` 设为 `"local"` 后，新草稿只存在本地。完整字段见 [实现契约](docs/contract.md)。

## 使用

| 命令 | 用途 |
| --- | --- |
| `pa-mail run` | 常驻收信，可用 Ctrl+C 停止 |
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

`list`、`status`、`check`、`search` 支持 `--json`。

回复已有邮件时，可以在终端保存草稿再确认发送。

```sh
pa-mail draft --reply-to mail:1 --body "可以，周四三点见。"
pa-mail send draft:1
```

新写邮件用 `--account` 选发件邮箱，`--to`、`--cc`、`--bcc` 可重复。用 `--body-stdin` 可从文件或管道读取正文，用 `--draft draft:1` 改写现有草稿。发送要求输入和输出都连接到终端，并输入「发送」。结果不明时请先检查「已发送」。确需重发时加 `--resend-unknown`，并单独再确认一次。

真实邮箱接入和逐项验证见 [真实邮箱接入与测试清单](docs/real-mailbox-checklist.md)。

Core 导出 `createMailService`，支持线程查询、附件按需下载、存草稿、确认后发信和事件发布。首次回填静默入库，同时记录 UID 基线。基线之后的新信逐封写入事件待发表。接上 publisher 后，服务会继续投递待发事件，最长保留 14 天。PA 邮箱的主人文字只有通过可信 DMARC 或本地 DKIM 验证后才会附到事件里，事件仍按外部内容处理。

程序调用 `draft` 存草稿。调用 `prepareSend` 取得服务器上的版本，展示给用户确认后，再把 `draftId`、`revision` 和 `contentHash` 交给 `send`。SMTP 在传送正文后失去响应时，服务会尝试在已发送文件夹核对。结果仍不明时草稿会保留，服务不会自动重发。

## 接入 DSH

插件通过 `@pa-mail/dsh` 工作区提供，按 DSH `0.2.2-rc.5` 的接口开发。先在仓库根目录安装依赖，再把本地 bundle 加到 DSH profile。以下以已有的 `pa` profile 为例。安装本地 bundle 需要 DSH 和 pnpm 在 PATH 上。

```sh
npm install --ignore-scripts
export PA_MAIL_DIR="$HOME/.dsh/pa-mail"
dsh plugin --profile pa add ./packages/dsh
pa-mail --data-dir "$PA_MAIL_DIR" add gmail
pa-mail --data-dir "$PA_MAIL_DIR" check gmail
dsh --profile pa --dump-config
dsh --profile pa
```

`PA_MAIL_DIR` 指向实际数据目录。省略时插件和 CLI 使用相同的默认目录。插件可先加载，账号稍后再加。CLI 与插件可以同时读同一存档，由取得锁的进程收信。

DSH 工具依次用 `mail_search` 找邮件、`mail_read` 读信或取附件、`mail_draft` 保存草稿、`mail_send` 请求用户确认发送。审批会展示发件邮箱、收件人、抄送和密送、主题、正文与附件名。正文超过 8000 字时，审批里会标出全文的位置。审批后草稿有改动时须重新确认，结果不明时先问用户是否接受重复投递的风险。

装有 `paAgentmsg` 时，插件会补投本地待发事件。装有 `paPolicy` 时，进入模型的外部邮件内容会先经过检查。两个服务都支持热插拔。只有单独标出的「主人写的（已验证）」可以作为主人的交代。

`paMailSource.read({ id })` 支持卡片引用的 `mail:编号` 和 `thread:编号`，返回主题、发件人和正文。Gmail 邮件有 Message-ID 时还会返回 `webUrl`。装有通道网关时，网页的 `approval.rules.externalMail` 控制普通 `mail_send` 是否请求审批，投递结果不明时的重发仍会确认。

能运行 shell 的 agent 如果具有同账号的文件读取权限，就能读到 `secrets.json`。能开伪终端的程序也可以模拟输入。请让 DSH 的 bash 沙箱禁止访问整个邮件数据目录，包括通过 `PA_MAIL_DIR` 或 `--data-dir` 指定的路径。

## 已知不足

- 收信和发送在假服务器上验证。Gmail、QQ、163 的真实登录、App 内线程表现、服务器自动保存已发送邮件的策略仍需实测。
- 服务器没有 UIDPLUS 时，pa-mail 先标记确认过的自有草稿，再用 `SEARCH DELETED` 核对。只有这一封待删除时才执行 `EXPUNGE`。其他客户端在两条命令之间标记删除会有短暂的竞争窗口。
- 正文按部分限长，HTML 转文本会跳过常见隐藏元素和内联隐藏样式。附件只下载文件，不解析其内容。
- CLI 和 DSH 工具只能编写纯文本，暂不支持添加发送附件或编辑富文本。邮件 App 中已有的附件和 HTML 会随确认发送的服务器草稿保留。需要编辑这类草稿时，请在 App 中修改原稿。
- 邮件事件逐封发布，合并由 pa-agentmsg 处理。
- 邮件已发出但「已发送」文件夹仍待核对时，CLI 会提示等待。由运行中的 `pa-mail run` 或 DSH 插件继续核对。

## 开发验证

```sh
npm run typecheck
npm test
```

集成测试使用动态端口上的假 IMAP 和 SMTP。DKIM 测试使用注入的 DNS 记录。DSH 测试使用真实 ToolsService 和工具管线，审批、内容检查与事件发布使用测试服务。

验收测试在 `acceptance/`（`bash acceptance/run.sh`，真 DSH 用例见 `dsh.test.mjs` 头部的环境变量）。测试结果、没验证的部分和待决定的问题见 [REPORT.md](REPORT.md)。
