# 真实邮箱接入与测试清单

照着做一遍，大约 40 分钟。建议先用小号。授权码只在终端里输入（不回显），不要发给任何 agent，也不要贴进聊天。
每项做完打勾，没过的记下屏幕上的那句话，发给 PA 架构 session 就行（里面不含授权码）。

## 0. 准备（PA 机器上）

```bash
cd ~/Workspace/AI/pa-mail && npm install --ignore-scripts --registry https://registry.npmjs.org
```
```bash
export PA_MAIL_DIR="$HOME/pa-data/pa-mail"
```
```bash
alias pa-mail="npm exec --prefix $HOME/Workspace/AI/pa-mail -- pa-mail --data-dir $PA_MAIL_DIR"
```

- [ ] 机器在国内：先确认 Gmail 用的代理地址，例如 `socks5://127.0.0.1:7890`。QQ、163 不用代理。

## 1. 拿授权码

| 邮箱 | 去哪 | 注意 |
|---|---|---|
| Gmail | Google 账号 → 安全性 → 两步验证 → 应用专用密码 | 没开两步验证就看不到这一项；16 位，空格可以去掉 |
| QQ | 网页版 → 设置 → 账号 → 开启 IMAP/SMTP → 生成授权码 | 改 QQ 密码后要重新生成 |
| 163 | 网页版 → 设置 → POP3/SMTP/IMAP → 开启 → 新增授权密码 | 可能有有效期，记下到期日 |
| PA 邮箱 | 你选的服务商 | 用 `add custom --owner pa`；Gmail/QQ/163 也可以加 `--owner pa` |

## 2. 加账号、查登录

```bash
pa-mail add gmail --proxy socks5://127.0.0.1:7890
```
```bash
pa-mail add qq
```
```bash
pa-mail add 163
```
```bash
pa-mail check
```

- [ ] 三个邮箱 IMAP、SMTP 都显示成功
- [ ] 记下每个邮箱：`支持 IDLE` 还是 `轮询`；草稿箱和已发送是否识别到（没识别到就 `pa-mail folders <id>`，把路径填进 config.json 的 `folders`）
- [ ] 故意把 163 的授权码改错（`pa-mail login 163`）再 `check`，提示说的是哪个邮箱、怎么重新拿；然后改回来

## 3. 收信，不改已读

```bash
pa-mail run
```
另开一个终端：

- [ ] `pa-mail status` 都是已连接；最近 30 天的信能 `pa-mail search` 到（两个字的中文词也试试）
- [ ] 手机邮件 App 里这些信的未读状态没变
- [ ] 给每个邮箱发一封新信，掐表：支持 IDLE 的 30 秒内、轮询的 2 分半内能 `pa-mail search` 到
- [ ] 新信在 App 里仍是未读
- [ ] 断网 5 分钟再连上，期间到的信都补到
- [ ] 关掉 `run` 几分钟再开，期间的信都在、没有重复
- [ ] 找一封 GBK 老信（银行、学校通知常见）和一封带中文附件名的信，`pa-mail show` 不乱码
- [ ] 放一晚上，第二天 `pa-mail status` 仍连着，`pendingEvents` 是正常数量（没装 pa-agentmsg 会一直涨，正常）

## 4. 草稿

对每个邮箱：

```bash
pa-mail draft --reply-to mail:编号 --body "可以，周四三点见。"
```

- [ ] 手机 App 的草稿箱里能看到，点开是在原来的会话里
- [ ] 在 App 里改几个字，运行 `pa-mail send draft:编号`：应该先告诉你改过，显示新内容，不直接发
- [ ] 再存一份草稿，在 App 里直接发出，然后 `pa-mail send`：应说已经发过，对方只收到一封
- [ ] 再存一份，在 App 里删掉，然后 `pa-mail send`：应说草稿没了，不发

## 5. 发送（发给自己的另一个邮箱）

```bash
pa-mail send draft:编号
```

- [ ] 屏幕显示完整内容，确认后才发；对方收到一封，在原会话里
- [ ] **已发送文件夹里恰好一份**（两份或零份都记下是哪个邮箱，改 `saveSent`）
- [ ] 草稿箱里 PA 那份没了，别的草稿都在
- [ ] QQ：草稿是真的消失，还是只打了删除标记
- [ ] 收件人写一个不存在的地址，提示说清原因，没有重复发

## 6. PA 邮箱（`owner: pa`）

- [ ] 用你的 Gmail 转发一封别人的信给 PA 邮箱，前面写一句“帮我约他周四”：`pa-mail show` 里“主人写的（已验证）”只有你写的那句
- [ ] QQ、163 各转发一次，看转发标记认不认得（认不出时会显示分不清，不会把原文当你的话）
- [ ] 抄送 PA 邮箱一次，同样检查
- [ ] 让朋友用别的邮箱给 PA 邮箱发信：不会被当成主人

## 7. 接 DSH（用真模型，会花少量钱，先定好再跑）

```bash
dsh plugin --profile pa add ~/Workspace/AI/pa-mail/packages/dsh
```

- [ ] 在 DSH Web App 里让 PA 找一封信、写回复、发送：审批卡能完整看到收件人、主题、正文（长信看一下能不能滚动）
- [ ] 点拒绝：没发；点批准：发出一封
