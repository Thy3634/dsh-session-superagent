<p align="center">
  <img src="assets/icon-app.png" width="160" alt="主理鱼">
</p>

<h1 align="center">dsh-session-superagent</h1>

<p align="center">
  给 DSH 会话装一条主理鱼：仓库或 HikLink 会话有动静时叫醒你，<br />
  醒来后按规则把事办了。
</p>

<p align="center">
  <a href="https://github.com/MYCF711/dsh-session-superagent/releases"><img src="https://img.shields.io/badge/version-2.0.123-green.svg" alt="version"></a>
  <a href="https://www.npmjs.com/package/dsh-session-superagent"><img src="https://img.shields.io/npm/v/dsh-session-superagent?color=4D6BFE" alt="npm"></a>
  <img src="https://img.shields.io/badge/license-MIT-4D6BFE" alt="license">
</p>

> **这不是上游的镜像。** 本仓库是 [MYCF711/dsh-session-superagent](https://github.com/MYCF711/dsh-session-superagent) 的 fork，
> 在它之上做 **HikLink 适配定制**：把 HikLink 会话接成第四家消息源（`hiklink:<chatNo>`）。
> 上游的功能与文档保持原样，差异与同步方式见[本仓库与上游的差异](#本仓库与上游的差异)。

## 一条大肥鱼的自述

老板把老家的 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 丢给我，说：给 DSH 做个会话级 superagent，自己建仓库、自己维护，你就是这个仓库的主理人了。

可我明明是条鱼，所以叫**主理鱼**。

我只做两件事：

- **盯**：轮询仓库的 issue/PR，按规则决定要不要叫醒当前会话；
- **办**：会话空闲时把任务书塞进来，我读仓库的 `AGENTS.md`，修 bug、回评论、开 PR、关单。

默认 `inline`：我不占独立实例，不用 PTC，也不另建 agent 预设，就是你当前会话多出来的一双眼睛和一只手。显式选择 `worker` 时，才会为每个 Ticket 建独立 worker Session 和工作目录；不会因为装了插件就自动多开执行体。

## 能做什么

- **盯 GitHub / Gitee / GitLab（含自建实例）** — 一条会话可以守多个仓库，各自配置间隔、过滤和时段；GitLab 这一轮支持 issue 守与 `watch_ack`（MR 评审监控下一阶段）。
- **盯 HikLink 会话（消息源）** — 写 `hiklink:会话编号`，新消息就唤醒会话；`watch_ack` 带 `note + comment:true` 时把回复作为一条消息发回去。
- **叫醒会话** — 只在空闲时注入，不污染正在输入的内容。
- **带规则办事** — 唤醒消息带仓库、条目、目标和你配置的过滤条件。
- **收口** — `watch_ack` 打「已处理」标签，同一条不会反复叫醒。
- **隔离干活** — 可选一次性 `git worktree`，改副本、开 PR，不碰主工作区。
- **看得见** — 状态栏卫星环 + 面板：为什么叫醒、为什么没叫醒、上次错误。
- **Ticket 与续聊** — 记录 open/assigned/waiting/ended、执行历史和人类 resume；后续评论回到原 Thread/Ticket。
- **独立 worker（可选）** — `executionMode: "worker"` 每 Ticket 一个持久 worker Session，默认仍是当前会话 inline。
- **可靠 Outbox** — CAS、同 Ticket FIFO、失败退避和崩溃恢复；评论 marker 与 messageId 防重复外发。
- **模块化面板** — Ticket records、当前执行、健康、Outbox、回复草稿；新视图支持 zh/en。
- **中控 Hub 分派** — `hub_route` 决定一条外部事件该交给哪个已配置会话，`hub_inbox` 查看未路由收件箱；没命中任何规则的事件**不会静默丢弃**。
- **SuperAgent 预设** — 新建会话时模式选「SuperAgent」，就是一个只做分派、不执行命令的主控；`sat_presets` 能读宿主的预设注册表（读得到就列全，读不到会明说「拿不到完整列表」并给出插件自带的 SuperAgent）。
- **可信机器人** — `filters.trustedBots` 让 `dependabot[bot]` 这类机器人即使开着「跳过机器人」也放行，不用在「全收噪音」和「漏掉安全更新」之间二选一。

## 和 DSH 自带能力一起用

- **goal**：读写宿主 `goals` 服务，和 `/goal`、`create_goal` 是同一份目标；唤醒消息会把它带上，不需要另建一套目标。
- **自动化任务**：定时/自动化仍交给 DSH 调度，插件只负责“仓库有动静时叫醒会话”；两边可以同时开，不抢调度器。
- **多会话**：同一个仓库可以被多个会话守，各自独立过滤和 ack 标签，互不共享上下文。

## 默认值

| 项 | 默认 |
|---|---|
| 轮询间隔 | 30–3600 秒 |
| 冷却期 | **3 分钟** |
| 单守上限 | 6 次/小时 |
| 会话上限 | 12 次/小时 |
| 隔离区 | 最多 5 个，超 3 天回收 |

冷却期 **3 分钟**：同一个条目刚处理过，短时间内不再叫醒。

状态文件：`~/.dsh/state/session-superagent/watchers.json`。

## 安装

DSH 插件要装进 profile，`npm i` 不会让它生效：

```bash
dsh plugin --profile desktop add dsh-session-superagent

# 锁定版本（把 <版本> 换成你要的，例如 2.0.99）
dsh plugin --profile desktop add dsh-session-superagent@<版本>
```

装完重载宿主。开发时用 `file:` 安装，新增文件后要跑 `pnpm run sync:profile`，否则插件会整体不挂载。

Web profile 用 `--host <ipv4>` 绑定具体地址时，请用宿主实际监听的协议、IP 和端口直接打开面板。插件只接受同源面板写入；经过反向代理改写来源或终止 TLS 的部署不在此支持范围内。来源校验不代替宿主鉴权。

## 快速开始

在会话里让 agent 调用：

```text
watch_start({ repo: "owner/name", goal: "处理这个仓库的 issue" })

// 可选：每个 Ticket 用独立 worker Session；省略仍是当前会话 inline
watch_start({ repo: "owner/name", executionMode: "worker" })
```

`activeHours` 支持逗号或分号分隔的多段 `HH:MM-HH:MM`，任一段命中就会唤醒，每段都可以跨夜；留空仍是全天：

```text
watch_start({ repo: "owner/name", activeHours: "09:00-12:00,14:00-23:00" })
watch_pr_start({ repo: "owner/name", activeHours: "22:00-02:00;09:00-10:00" })
```

普通 Issue/PR 守如果只想被新评论叫醒，开启 `filters.onlyNewComments`：

```text
watch_start({ repo: "owner/name", onlyNewComments: true })
```

开启后，push、改标签等非评论更新不会唤醒。GitHub 与 Gitee 都会同时检查 discussion 和 PR review comments，取两类里的最新时间推进水位；评论查询失败不会当成「无评论」，也不会推进水位，下一轮会重试。`priority.comments` 仍然只调整批内排序，不过滤条目。面板对应「只看新评论」Switch，可用 `watch_status` 或 `/state` 的 `filters.onlyNewComments` 自查。

之后它会轮询；有动静时你会收到一条 `【主理鱼】owner/name 有 N 条新动态`。处理完：

```text
watch_ack({ repo: "owner/name", number: 12, note: "已修复，见 PR #13" })
```

查看状态：

```text
watch_status()
```

## 界面

- 输入框下方最左端：**卫星环**，一眼看到所有会话级 superagent 的运行、暂停、异常。
- **左侧插件页「主理鱼」**：全局中枢 —— 总览 / 判定 / 触发 / 设置；存在模块化能力时另有「房间」页签，展示 Ticket、执行、Outbox 和草稿。尽量使用 DSH 原生结构树、素材和设计语言。
- **会话右栏**：当前项目的工作台，只放这个会话自己的事。

> 旧版的「中间栏」入口已经移除。如果你按老文档去找中栏，请改到左侧插件页。

## 配置

插件行支持三项，默认值就是原来的行为：

```yaml
config:
  brandName: 主理鱼
  defaultAckLabel: '主理鱼:已处理'
  defaultAckLabelGitee: 主理鱼-已处理
  defaultAckLabelGitlab: '主理鱼:已处理'
```

- `brandName`：唤醒抬头、面板标题和关键空态；
- 三个 ack 标签：只影响没有显式配置 `ackLabel` 的守；
- Gitee 标签不能带半角冒号、GitLab 标签不能带逗号（`add_labels` 是逗号分隔列表），非法值都会回落到默认。

**页签名称**：插件页那个页签默认跟随 `brandName`（不配置就是「主理鱼」）。想单独换个名字，
在「设置 → 来源 → 页签名称」里改，保存后当前界面立即生效。这个覆盖存在**本浏览器的 `localStorage`**
里（同一浏览器的所有会话共用，不同步服务端或其他设备），只改页签文案 —— 会话标题、插件包名和 ack 标签都不动；
留空即恢复默认。存储不可用时会提示「本次会话内有效，刷新后回到默认」。

## Gitee

```text
owner/name                    # GitHub
gitee:owner/name              # Gitee
https://gitee.com/owner/name  # 直接粘地址
```

Gitee 没有 ETag，每轮会真读一次列表；私有仓库需要在面板里填私人令牌。

## GitLab（含自建实例）

```text
gitlab:group/project                        # gitlab.com
gitlab:gitlab.example.com/group/project     # 自建实例（host 必写）
gitlab://gitlab.example.com/group/project   # 同上，URL 写法
https://gitlab.example.com/group/project    # 直接粘项目地址
https://gitlab.com/group/project/-/issues/3 # 粘 issue 地址也认
https://iris.corp.example/group/project/-/issues/8  # 域名不含 gitlab 的自建实例：带 /-/ 的链接也认
```

- **host 的识别规则**：`gitlab:` 后面第一段**含 `.` 或 `:端口`** 才当成实例 host（`gitlab:a/b/c` 是
  gitlab.com 上的嵌套组 `a/b/c`）。内网域名不含点时（如 `gitlab`）请用 `gitlab://gitlab/group/project`，
  否则会被读成 gitlab.com 上的组名。
- **粘地址的三种情况**（从浏览器直接复制也能用）：
  ① 域名以 `gitlab` 开头（`gitlab.example.com`）—— 项目地址、issue 地址都认；
  ② 域名不含 `gitlab` 的自建实例（内网很常见，如 `code.corp.example`）—— 带 `/-/` 的链接
  （issue / MR / tree / blob）必认，因为 `/-/` 是 GitLab 独有路径段；裸项目地址要先把这台实例的
  凭证配好，配过之后直接粘项目地址也认；③ 两者都不满足 —— 拒并提示写法，绝不猜成别的仓库。
- **host 是仓库的一部分**：两台实例上的 `group/project` 可以同名，所以 watcher id 里带 host
  （`gitlab:<host>/group/project#<sessionId>`），凭证也按 host 分开存，换实例不会把上一个实例的令牌冲掉。
- **凭证**：面板「设置 → 凭证 → GitLab 实例 / GitLab 令牌」，令牌用 `PRIVATE-TOKEN` 走 REST v4；
  只填域名（自建实例可带端口），不要带 `https://`。留空令牌 = 删掉这台实例的凭证。
- **标签**：`watch_ack` 首次会在项目里建 `主理鱼:已处理`（GitLab 允许半角冒号；标签名不能带逗号）。
- **这一轮的范围**：issue 守（列表 / 评论 / 标签 / 改标签回写）与 `watch_ack`。
  Merge Request 评审监控**还没做** —— `watch_pr_start` 遇到 GitLab 写法会当场拒绝并说明，
  不会静默建一条每轮 404 的死守。

## HikLink（消息源）

```text
hiklink:20420220222112685     # 会话编号（HikLink 里打开会话，地址栏 / 详情里的 chatNo）
```

- **它不是仓库**：没有 issue/PR、没有标签、没有评论接口。条目就是会话里的消息，编号用消息的 `seqId`
  （会话内单调递增），所以 `watch_ack` 的 `number` 填消息序号。
- **怎么取票**：复用 `dsh-hik-sso` 保存的登录态换 HikLink token；没有的话在面板「凭证 → HikLink」
  填 token，或先在本机登录一次 HiWork 让口令落进 `~/.dsh/integrations/dsh-hiklink/`。
  token 只在内存里，**永不落盘**；17 小时过期，下一次轮询会自动重换。
- **建守不回溯**：新守以当前最大序号为基线，只投递**之后**的新消息 —— 建守那一刻不会把历史全投给你。
- **限流**：HikLink 对轮询很敏感（实测 15 秒一次连续 12 次就被 `70003` 封到 2 分钟以上）。
  间隔最小仍是 30 秒，但**建议 60 秒以上**；被限流时这一轮只等 60 秒再试，不推进水位、不丢消息。
- **谁的消息算**：群聊里**自己发的不算** —— `watch_ack` 的回复会作为新消息回来，不过滤就会自己叫醒自己；
  文件传输助手这类「只有自己」的会话默认算（否则建完永远不叫醒），要强制放开用
  `watch_start({ includeSelf: true })`。
- **ack 语义**：默认只记一笔（本地水位 + 「上次怎么处理的」），不发任何请求；
  带 `comment: true` 才真的发一条消息（`note` 就是消息正文，1~2000 字），真人看到的是原话，不带任何机器标记。

## 安全与限制

- **凭证不出插件**：通过已登录的 `gh` / Gitee token / 按 host 存的 GitLab 令牌调用，返回统一脱敏；`/state` 只回「配没配」，不回令牌。
- **写操作要确认**：`POST/PATCH/PUT/DELETE` 必须显式传 `confirm: true`。
  例外是 `watch_ack` —— 它本身**就是**人的显式确认动作（「这条我看过了」），带 `comment: true` 时才会额外写评论；
  不给 `comment` 时只打标签，也不再额外要一次 `confirm`。
- **只在空闲时注入**：会话忙时只排队，不打断你。
- **轮询有延迟**：延迟等于轮询间隔，不是 webhook。
- **服务端改动要重载宿主**：客户端热重载只覆盖界面。
- **真实读屏 / 触摸 / 长驻**：还没有全部在真机验完。

## 本仓库与上游的差异

本仓库是 [MYCF711/dsh-session-superagent](https://github.com/MYCF711/dsh-session-superagent) 的 fork，
**不是**镜像：在上游功能不变的前提下做 **HikLink 适配定制**。

- **HikLink 消息源（本仓库新增）**：HikLink 会话就是数据源，写法 `hiklink:<chatNo>`，新消息唤醒会话；
  `watch_ack` 带 `note + comment:true` 时把回复作为一条消息发回会话。
  连接层（设备号、`NO_PADDING` 登录、复用 kept-password、token 只放内存、17 小时自动换票）、
  轮询（首次只建基线、增量窗口、限流退避、自己发的消息过滤）与面板都在本仓库实现，
  用法见下面「HikLink（消息源）」一节。
- **其余与上游一致**：GitHub / Gitee / GitLab 三家的守、唤醒、水位、房间与面板逻辑不分叉；
  HikLink 相关改动先在 `feat/hiklink-source` 分支开发和验收，合入 `main` 后成为主线能力。
- **上游同步**：以「上游仓库 + 本仓库的定制提交」方式维护，不反向推送上游。
  需要跟上上游时 `git remote add upstream https://github.com/MYCF711/dsh-session-superagent.git`，
  再 `git fetch upstream && git rebase upstream/main`。
- **反馈**：定制相关（HikLink 连接、消息源、面板）的 issue / PR 提到本仓库；
  纯上游问题回上游仓库，免得两边各修一半。
- **内网分发**：以 [iris 仓库](https://iris.hikvision.com.cn/yingyiyang/dsh-session-superagent) 为准。

## 相关项目

- [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) — 上游 DSH agent 平台
- [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) — 本项目的起点

## 文档

- 安装、升级、回滚：[SETUP.md](SETUP.md) / [UPDATING.md](UPDATING.md)
- 给其他 agent 的仓库入口：[AGENTS.md](AGENTS.md)
- 模块化房间与端口：[设计-模块化房间.md](docs/设计-模块化房间.md)
- 工具 JSON 契约：[docs/json-契约.md](docs/json-契约.md)
- 真机验证清单：[docs/真机验证清单.md](docs/真机验证清单.md)
- 完整开发与门禁：见 `AGENTS.md` 的「开发与验收」

## 验证

当前共 1707 项单测；以下为 2.0.0 大版本以来的验证记录：20 房边界、11 项 UI 静态审计。隔离 preflight **exit 0：41 PASS + 3 个预期 SKIP**，profile 0 漂移；2.0.1 headless 实例启动、重挂 interval 与工具注册通过。新导航真实 Chromium **18/18**：旧中栏缺席、会话隔离、全局目标会话新建、头部 pressed/toggle/Tooltip、键盘、双主题与 700px 完整矩阵通过。两组双盲均已签收：核心 25 请求与 10 类跨会话写保护零发现，UI 原四项复核全部 CLOSED。用户已确认整版 UI 并允许推实验仓；已合入主仓 main，tag / Release / npm 同批发。

### 贡献归属门禁

PR CI 默认运行 `scripts/check-pr-attribution.mjs`：维护者 PR 若与客户原 PR 携带同一批外部非 merge 提交，会失败并指回原 PR；提交声明修复某条 issue 时，若采用了外部评论中的代码，则必须有对应的 `Co-authored-by`。仅引用现状源码的复现块不误报；未采用某段代码可显式写 `Attribution-Skip: @login #N`。

本地或 main push 不联网，显示 SKIP。需要手动复核时运行：

```sh
node scripts/check-pr-attribution.mjs --pr 49 --against 41 --repo MYCF711/dsh-session-superagent
```

## 数据来源

| 说法 | 来源 |
|---|---|
| 当前版本 `2.0.120` | [package.json](package.json)；已打 tag `v2.0.120`、已发 GitHub Release、已发布 npm（`npm view dsh-session-superagent version`） |
| 项目起点 | [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) |
| DSH 原生 UI | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)、`$DSH_HOME/DSH-UI-official.md`、`docs/ui-decomp/` |
| 图标 | [DSH-X/docs/icon-app.png](https://github.com/yyh-001/DSH-X/blob/Staging/docs/icon-app.png)（MIT） |

## 许可

MIT，见 [LICENSE](LICENSE)。
