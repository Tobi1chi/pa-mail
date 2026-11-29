# pa-mail 实现契约

设计依据是 `docs/design.md`。本文把接口和行为定死；实现细节自己决定，但下面的导出名、字段、状态值、错误语义必须照做（验收测试按它调用）。

## 0. 结构与依赖

- `packages/core`（`@pa-mail/core`，不含 DSH）、`packages/cli`（`@pa-mail/cli`，bin `pa-mail`）、`packages/dsh`（`@pa-mail/dsh`，Cordis 插件 + `cordis.patch.yml`）。照 `~/Workspace/AI/pa-policy` 的工程方式：Node ≥24.9、ESM、直接跑 TS（只用可擦除语法、import 带 `.ts`）、`node --test packages/*/test/*.test.ts`、`tsc -p .`、npm workspaces、MIT LICENSE。
- 依赖只允许：`imapflow`、`nodemailer`、`iconv-lite`、`socks`、`mailauth`（本地验 DKIM）、以及解析/构造 MIME 必要的 `libmime`/`libqp`/`mailparser` 中的一部分，HTML 转文本可用 `html-to-text`。都是 MIT 系。`node:sqlite`，不要原生扩展。
- 密码不得出现在日志、错误、数据库、事件、工具返回里。ImapFlow 的 logger 要关掉或脱敏。

## 1. 数据目录与配置

`dataDir` = `PA_DATA_DIR`（没有则 `DSH_HOME`，再没有 `~/.dsh`）下的 `pa-mail/`。目录 0700，文件 0600。内容：`config.json`、`secrets.json`、`mail.sqlite`（WAL）、`attachments/`。

```jsonc
// config.json
{
  "accounts": [{
    "id": "gmail-main",                 // [a-z0-9][a-z0-9-]{0,31}，唯一
    "owner": "user",                    // "user" | "pa"
    "provider": "gmail",                // "gmail" | "qq" | "163" | "custom"
    "address": "me@gmail.com",
    "name": "显示名",                    // 可选，发件人名字
    "user": "me@gmail.com",             // 可选，默认 address
    "enabled": true,
    "imap": { "host": "", "port": 993, "security": "tls" },   // tls | starttls | none；preset 可省
    "smtp": { "host": "", "port": 465, "security": "tls" },
    "proxy": "socks5://127.0.0.1:1080", // 可选 socks5/socks5h/socks4/http/https，IMAP 和 SMTP 都走它
    "folders": { "drafts": "…", "sent": "…" },  // 可选，默认按 special-use；drafts 可写 "local" 表示只存本地
    "syncSent": true,                   // 默认 true
    "saveSent": "auto",                 // auto | always | never；gmail 预设 never，其余 auto
    "pollSeconds": 120, "backfillDays": 30,
    "clientId": true,                   // IMAP ID，默认 true
    "trustedAuthserv": []               // 可信的 Authentication-Results authserv-id；gmail 预设 ["mx.google.com"]
  }],
  "ownerAddresses": ["me@other.com"]    // 主人的其他地址；owner:user 账号的 address 自动算在内
}
// secrets.json: { "gmail-main": "授权码" }
```

预设：gmail imap.gmail.com:993 / smtp.gmail.com:465；qq imap.qq.com:993 / smtp.qq.com:465；163 imap.163.com:993 / smtp.163.com:465。预设的 host/port 也可被显式配置覆盖。单个账号写错（缺字段、没密码）只让那个账号进入 `needs-config` 并说清缺什么，不影响其他账号。config/secrets 变化时（2 秒轮询 mtime 即可）自动重载受影响的账号。

## 2. core 导出

```ts
export function createMailService(o: {
  dataDir: string;
  timing?: Partial<Timing>;
  logger?: { info(m: string): void; warn(m: string): void; error(m: string): void };
  now?: () => number;
  dnsResolver?: (name: string, rr: string) => Promise<unknown>;  // 给 mailauth 用，测试注入
  mode?: "daemon" | "client";   // 默认 daemon；client 不起同步循环，只查库/存草稿/发信（CLI 用）
}): MailService;

interface Timing {  // 默认值
  reconnectMinMs: 1000; reconnectMaxMs: 300000;   // 指数退避加抖动；连上并稳定一段时间后复位
  authConfirmMs: 60000;      // 第一次登录失败后，多久复试确认
  authRetryMs: 1800000;      // 确认失效后多久试一次（配置/密码变了立即试）
  pollMs: number;            // 覆盖所有账号的 pollSeconds
  connectTimeoutMs: 30000; socketTimeoutMs: 300000; smtpTimeoutMs: 60000;
  outboxRetryMs: 15000;
  sentCheckMs: [0, 5000, 20000];   // 发信后等服务器自动存“已发送”的检查时刻
  unknownCheckMs: [0, 10000, 60000];  // 结果不明后到“已发送”里找的时刻
  configPollMs: 2000;
}

interface MailService {
  start(): Promise<void>;      // 不等账号连上；账号失败不抛
  stop(): Promise<void>;       // 幂等；断开连接、关库、释放租约
  status(): AccountStatus[];
  syncNow(accountId?: string): Promise<void>;   // 立刻查一次收件箱和已发送；等到处理完
  search(q: SearchQuery): SearchResult[];
  read(q: ReadQuery): ReadResult;
  fetchAttachment(mailId: string, index: number): Promise<{ path: string; name: string; mime: string; size: number }>;
  draft(d: DraftInput): Promise<DraftView>;
  getDraft(draftId: string): DraftView;
  listDrafts(): DraftView[];
  prepareSend(draftId: string, o?: { revision?: number; resendUnknown?: boolean }): Promise<SendPreview>;
  send(p: { draftId: string; revision: number; contentHash: string; resendUnknown?: boolean }): Promise<SendOutcome>;
  listFolders(accountId: string): Promise<Array<{ path: string; specialUse?: string }>>;
  checkAccount(accountId: string): Promise<{ imap: CheckPart; smtp: CheckPart; idle: boolean; drafts?: string; sent?: string }>;
  setPublisher(p: { publish(e: ExternalEvent): Promise<{ accepted: boolean; duplicate: boolean }> } | undefined): () => void;
}
interface CheckPart { ok: boolean; detail: string }   // detail 是人话，不含密码
interface AccountStatus {
  id: string; owner: "user" | "pa"; address: string; provider: string;
  state: "connected" | "connecting" | "reconnecting" | "needs-login" | "needs-config" | "disabled" | "stopped" | "standby"; // standby：别的进程在收
  mode?: "idle" | "poll"; detail?: string; lastSyncAt?: string; lastMailAt?: string; mailCount: number; pendingEvents: number;
}
```

`ExternalEvent` 照抄：`{ id, source, kind, occurredAt, asked, summary, refs, trust: "system"|"external", topic?, data? }`，summary ≤500 字，`JSON.stringify(data)` ≤4096 字节。

同一 dataDir 只允许一个进程同步：用一个专门的 `sync.lock.sqlite` 持有 `BEGIN EXCLUSIVE`（崩溃自动释放）；没拿到的 daemon 状态 `standby`，每 5 秒再试。查库、草稿、发信在任何进程都能用；这些操作用短连接，不占收信那条连接。

## 3. 收信

- 每账号一条 IMAP 连接，收件箱只读打开（EXAMINE）。任何命令都不得改已读：正文只用 BODY.PEEK，绝不对收件箱和已发送 STORE/EXPUNGE/MOVE。
- 支持 IDLE 就 IDLE；同时不论是否支持 IDLE，每 pollSeconds 主动查一次（有的服务器声称支持 IDLE 但不推送）。IDLE 通知到后立刻收。定时查的时候顺带查“已发送”（EXAMINE，只读），完了回收件箱。
- 位置按 账号+文件夹 存 `uidvalidity + lastUid`。邮件入库、位置推进、待发事件写入在同一个事务里。`UID FETCH n:*` 会返回比 n 小的最后一封，要过滤。按 UID 升序逐封处理，处理一封存一封；中途断线从断点继续。
- 首次登录：记下当时的 UIDNEXT 作基线，取最近 backfillDays 天入库，**不发事件**；基线之后到的信（哪怕回填没做完、做到一半重启）要发事件。基线先落盘再回填。“已发送”同样只回填、任何时候都不发 mail.new 事件。
- 去重：同账号 Message-ID 相同且（From 地址、Date、规范化主题）相同才算同一封，只记多一个位置；Message-ID 相同但内容不同的照样入库成另一封。没有 Message-ID 的用 UIDVALIDITY+UID，同时存指纹（From、Date、Subject、正文大小）。
- UIDVALIDITY 变化：旧位置作废，按 backfillDays 重新对齐；已有的（Message-ID 或指纹对得上）只更新位置、不重复发事件；没见过的：INTERNALDATE 不早于上次成功同步时刻（留 10 分钟余量）就当新信发事件，否则静默入库。
- 正文：根据 BODYSTRUCTURE 只取 text/plain、text/html 部分（优先 plain，没有或为空用 html 转文本，去掉 script/style、`display:none` 等隐藏内容），不下载附件。单个部分用部分取回，最多 1 MiB（可在 core 常量里改），超过标 `truncated:true`，截断处可能落在多字节字符或 base64 中间，要能正常解码。一封几十 MB 的信不能让内存或连接崩。
- 编码：正确处理 quoted-printable/base64/8bit 与 charset：gb2312、gbk、gb18030 一律按 gb18030 解；big5、iso-2022-jp 等走 iconv-lite；没声明或声明错了：先试严格 UTF-8，不合法再按 gb18030。头部 RFC 2047（含 GBK 的 B/Q 编码、多段断开字符）以及没编码的裸 8 位 GBK 头都要得到正确中文。附件名 RFC 2231 与 RFC 2047 都要认。
- 毒信：某封解析失败要存一条占位（`parseError`），照常推进，不能卡住后面的信。
- 断线自动重连（指数退避）；一个账号的任何异常不影响其他账号。收信循环内未捕获的异常不得使进程退出。
- 登录失败：区分“密码错/授权码失效”和“服务器临时不可用”（UNAVAILABLE、连接被拒、超时、代理不通、登录过于频繁都算临时）。确定是凭据被拒后等 authConfirmMs 复试一次，仍失败才进 `needs-login`，发一条事件 `kind:"mail.account"`、`asked:true`、`trust:"system"`，summary 用人话说明是哪个邮箱（显示地址）、怎么重新拿授权码（gmail/qq/163 各有说法）、填到哪（`pa-mail login <id>`）。每次失效只发一条；恢复后再失效才再发。事件 id 稳定且每次失效不同。

## 4. 存档与查询

- 线索：同账号内按 References / In-Reply-To / Message-ID 归并（后到的信把两条线索连起来时要合并）；服务器支持 X-GM-EXT-1 可用 thrid。不按主题归并。
- 全文搜索：FTS5 trigram 覆盖主题、收发件人、正文；查询词不足 3 个字符（中文两字词很常见，例如“改约”）要退到 LIKE，仍能找到。多个词之间是 AND；查询里的引号、`*`、`-`、`(` 等符号不得让 SQL 报错。

```ts
interface SearchQuery { text?: string; account?: string; from?: string; to?: string; person?: string /* 收发任一方 */;
  since?: string; until?: string; folder?: "inbox" | "sent"; unrepliedOnly?: boolean; limit?: number /* 默认 20，最大 100 */; offset?: number }
interface SearchResult { id: string /* "mail:881" */; account: string; folder: "inbox" | "sent"; from: Addr; to: Addr[]; subject: string; date: string;
  threadId: string /* "thread:12" */; excerpt: string /* ≤200 字 */; hasAttachments: boolean; replied: boolean /* 这条线索里在它之后有已发送的信 */ }
interface ReadQuery { id: string /* mail:… 或 thread:… */; offset?: number; maxChars?: number /* 每封默认 20000 */ }
interface ReadResult { threadId: string; account: string; messages: MailView[] }   // mail: 返回 1 封；thread: 按时间升序
interface MailView { id: string; messageId?: string; account: string; folder: "inbox" | "sent"; from: Addr; to: Addr[]; cc: Addr[]; replyTo: Addr[]; date: string; subject: string;
  text: string; truncated: boolean; nextOffset?: number; attachments: Array<{ index: number; name: string; mime: string; size: number }>;
  owner?: { verified: boolean; how: string; text: string }; parseError?: string }
interface Addr { name?: string; address: string }
```

## 5. 事件

每封收件箱新信一条事件（合并由 pa-agentmsg 做）：`id: "pa-mail:<账号>:<Message-ID 去掉尖括号>"`（无 Message-ID 用 `uid-<uidvalidity>-<uid>`；同 ID 不同内容的加 `#<短哈希>`）、`source:"pa-mail"`、`kind:"mail.new"`、`occurredAt` 用 INTERNALDATE、`asked:false`、`trust:"external"`、`refs:["mail:881","thread:12"]`、summary 像 “老王 <w@x> 发来《改约》：正文摘录…”（控制字符清掉），data `{account, owner, address, mailId, threadId, from, subject, excerpt, to, cc, hasAttachments, isReply, ownerNote?}`，控制大小。

待发表在同一个 SQLite。没有 publisher、publish 抛错或返回都为 false 就留着，按 outboxRetryMs 补发；`accepted` 或 `duplicate` 才删。重启后补发 id 不变。按入库顺序发，一条一直失败不能永久堵住后面的。setPublisher 后立刻触发补发。超过 14 天未发出的丢弃（信仍可查），避免装上 pa-agentmsg 时刷屏。

**PA 邮箱（owner:"pa"）里主人的信**：同时满足以下条件才算主人：唯一的一个 From 且地址在主人地址里；收件人（To/Cc）里有这个 PA 邮箱的地址；通过验证：(a) 最上面一条 Authentication-Results 的 authserv-id 在 trustedAuthserv 里且 `dmarc=pass`（header.from 与 From 域一致），或 (b) 本地用 mailauth 对原文验 DKIM 通过，签名域与 From 域对齐（同组织域），签名覆盖 From、To、（有 Cc 时）Cc、Subject，且没有 `l=`。只对 owner:"pa" 账号里 From 是主人地址的信才取原文做 (b)，原文超过 10 MiB 就不验、按未验证处理。DNS 失败按未验证，不阻塞收信。
主人写的部分 = 第一个转发/引用标记之前、去掉 `>` 引用行和签名（`-- `）的文字。标记至少认：Gmail `---------- Forwarded message`、Outlook `-----Original Message-----`、`-----原始邮件-----`、QQ `------------------ 原始邮件 ------------------`、163 `---- 转发的原文 ----`/`---- 回复的原邮件 ----`、`发件人：…` 头块、`On … wrote:`、`在 … 写道：`、HTML 里的 gmail_quote / blockquote / 同类容器。主题是转发（Fwd:/FW:/转发:）却找不到标记：text 为空、how 说明分不清，不把原文当主人的话。
验证通过的：`owner:{verified:true,…}`，事件仍是 `kind:"mail.new"`、`asked:false`、`trust:"external"`，data.ownerNote 放主人写的部分（≤800 字）。没验证通过但 From 是主人地址的：`verified:false` 并写明原因，不给 ownerNote。

## 6. 草稿

```ts
interface DraftInput {
  draftId?: string;           // 修改已有草稿
  account?: string;           // 新信必填；回复默认用收到信的账号
  replyTo?: string;           // "mail:881"
  replyAll?: boolean; to?: string[]; cc?: string[]; bcc?: string[]; subject?: string;
  body: string;               // 纯文本
  quote?: boolean;            // 回复时是否附上原文引用，默认 true
}
interface DraftView { draftId: string /* "draft:3" */; account: string; revision: number; state: DraftState; from: Addr; to: Addr[]; cc: Addr[]; bcc: Addr[]; subject: string; text: string;
  attachments: Array<{ name: string; size: number }>; replyToMailId?: string; folder?: string /* 服务器草稿箱路径，本地则无 */; contentHash: string; note?: string }
type DraftState = "draft" | "sending" | "sent" | "unknown" | "failed" | "gone" | "sent-elsewhere";
```

- 回复：收件人默认取 Reply-To 否则 From（如果原信是“已发送”里自己发的，则回给原来的 To）；replyAll 加上其余 To/Cc 并去掉自己；主题 `Re: ` 不叠加（认 Re:/回复:/答复:）；带 In-Reply-To 和 References（References 太长要截断但保留首尾）。没写收件人、地址不合法要报清楚的错。地址/主题里的换行不得造成头注入。
- 存进该账号的 `\Drafts` 文件夹（APPEND，带 `\Draft` `\Seen`），带稳定的 Message-ID 和 `X-PA-Draft` 头。找不到 `\Drafts`：抛错，错误里列出可选文件夹并告诉怎么在 config 里填（`pa-mail folders <id>`）。`drafts:"local"` 只存本地。
- APPEND 结果不明（断线）不能留下两份：重试前按 Message-ID 查。APPEND 之后把服务器上那份取回来算 contentHash（服务器可能改写格式），服务器上那份的原文就是之后要发的内容。
- contentHash 覆盖：From、To、Cc、Bcc、主题、In-Reply-To、正文（统一换行、去行尾空白）、附件名和内容哈希、html 部分文本。
- 用 draftId 修改：先核对服务器上那份没被用户动过，动过就抛 `DraftChangedError`（带用户那一版的 DraftView，revision 已 +1）；没动过就先 APPEND 新的再删旧的，revision +1。

## 7. 发送

`prepareSend` 到服务器核对后返回：

```ts
type SendPreview =
  | { ok: true; draft: DraftView; warning?: string }
  | { ok: false; reason: "changed" | "sent-elsewhere" | "gone" | "already-sent" | "sending" | "unknown" | "stale-revision" | "account"; message: string /* 给人看的话 */; draft?: DraftView };
type SendOutcome =
  | { status: "sent"; messageId: string; rejected: string[]; savedToSent: "server" | "pa" | "no" | "pending"; draftRemoved: boolean; message: string }
  | { status: "not-sent"; reason: string; message: string }      // 确定没发出，可以再试
  | { status: "unknown"; message: string };                      // 可能发出了，不自动重发
```

- 找服务器上的草稿：先按 UID+Message-ID，再按 X-PA-Draft / Message-ID 在草稿箱搜，再按同 In-Reply-To（非空）且 UID 更新的唯一候选。找到但 contentHash 变了：记成新的 revision（用户改的版本），返回 `changed`，draft 是新内容；之后用新 revision 再调就可以发。找不到：到“已发送”里找（Message-ID，或草稿创建之后、同 In-Reply-To / 同收件人和主题的信）：找到 → `sent-elsewhere`，状态落库，以后不再发；没找到 → `gone`，不发。
- 传了 revision 且不是当前版本 → `stale-revision`。没传按当前版本。
- `send` 会重新核对服务器那份仍是 contentHash，不一致 → `not-sent`。发的是**服务器上那份草稿的原文**，只去掉 Bcc 与 X-PA-Draft，Date 换成当前时间，Message-ID 不变。信封收件人 = To+Cc+Bcc。
- 状态机落库：draft → sending（连 SMTP 之前写）→ sent / failed / unknown。两个进程或两次并发调用同一份只有一个能进 sending。进程在 sending 中崩溃，重启后变 unknown。
- 结果判定：连不上、登录失败、MAIL/RCPT 被拒（全部收件人）、DATA 收到明确 4xx/5xx → `failed`/`not-sent`，可再试；DATA 内容开始发之后断线、超时、没有明确应答 → `unknown`。部分收件人被拒 → sent 且 rejected 列出来，不得整封重发。
- unknown：按 unknownCheckMs 到“已发送”找同 Message-ID，找到改 sent。找不到保持 unknown，**绝不自动重发**；`prepareSend` 返回 `unknown`，除非 `resendUnknown:true`，这时 ok:true 且 warning 说明对方可能收到两封。
- 发成功后：saveSent auto：按 sentCheckMs 在“已发送”找同 Message-ID，没有才 APPEND 一份（带 `\Seen`）；always 直接 APPEND；never 不管。找不到已发送文件夹时不算失败。send 不必等 sentCheck 全部做完再返回（可 pending，后台做，重启后接着做）。
- 发成功后删掉服务器上 PA 那份草稿：删前再核对是同一份（Message-ID + contentHash）；支持 UIDPLUS 用 `UID STORE \Deleted` + `UID EXPUNGE`；不支持 UIDPLUS 时，草稿箱里还有别的 \Deleted 邮件就不 EXPUNGE（免得误删），只标记。除此之外任何代码路径都不得删邮件。
- 邮件一旦确定 sent，后面的收尾（存已发送、删草稿）失败不得影响 sent 的结论，也不得触发重发。

## 8. CLI（packages/cli，bin `pa-mail`）

`add <gmail|qq|163|custom>`（交互或参数；密码用不回显输入或 `--password-stdin`，不接受命令行明文密码）、`login <id>`（换授权码）、`list`、`check [id]`、`status`、`folders <id>`、`search <词>`、`show <mail:id>`、`drafts`、`run`（不装 DSH 也能常驻收信）、`remove <id>`（从配置移除，不删服务器任何东西；本地存档默认保留）。`--data-dir` 可指定。文字用中文、像人说话，add 成功后给出下一步；add/check 针对 QQ/163/Gmail 给出去哪开 IMAP、拿授权码。`--json` 给 list/status/check/search。

## 9. DSH 插件（第二阶段再做，先留好 core）

见第二阶段任务单。
