/**
 * dsh-session-superagent — session-level superagent for DeepSeek Harness.
 *
 * Two capabilities, one package:
 *   1. `github` / `repo_here` — call the GitHub API; the credential stays inside
 *      the plugin and every result is redacted before the model sees it.
 *   2. `watch_start` / `watch_status` / `watch_stop` — watch one repository and
 *      wake THIS session when something changes, by queueing a follow-up turn.
 *
 * Design constraints (see MAINTENANCE.md):
 *   - never inject while the agent is running (draft-replay hazard);
 *   - per-item watermarks, so our own writes never wake us (no self-echo);
 *   - advance the watermark only after a wake actually landed.
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { zstdDecompressSync } from 'node:zlib'

import Schema from '@deepseek-ai/schemastery'

import { redact } from './redact.js'
import { decodeBody, truncateUtf8 } from './body.js'
import { quotaDeferText, isOfflineMode, lastCommentArgs, parseLastComment, latestIdFromJqLines, buildPrSearchQuery, parsePrSearch } from './gh-format.js'
// PR 响应监控：纯函数层单独一个文件（水位/判定/措辞都要能离线钉住）。
// 注意别拿错 `pruneSeen`/`advanceSeen` —— PR 版操作 `{prNumber: commentId}`，
// issue 版（lib/watch.js，见下面那段导入）操作 `{number: updatedAt}`，签名不同。
import {
  normalizeSelf, isForkPr, pickNewComments, pickNewReviews, buildPrWakeText,
  prCursor, parsePrCursor, foreignCommit, PR_CURSOR_PREFIX,
} from './pr-watch.js'
// 未挂守仓库扫描：`watch_doctor` 里那段只读诊断的纯函数层（批量化 + 认人 + 渲染）。
// 单独一个文件的原因：它要能被离线测（注入 exec），而 index.js 里全是宿主装配。
import { runRepoScan, formatRepoScanLines, repoScanPayload, summarizeWatched, REPO_SCAN_TIMEOUT_MS } from './repo-scan.js'
// 图片（v1）：issue 正文 / PR 评论里的截图存本地，唤醒文本给绝对路径，模型用宿主的
// read_image 读。纯逻辑 + 注入 fetch，全部可离线测（见 lib/images.js 顶部注释）。
import { DEFAULT_IMAGE_LIMITS, appendImageLines, downloadImages, extractImageUrls, imageDirFor, imageNoteLines } from './images.js'
// PR 列表与评论：Gitee 没有 gh，只能自己发 HTTP；同一文件里其它 Gitee 调用走那条导入。
import { listGiteePrs, fetchGiteePrComments, fetchGiteeItemComments } from './gitee.js'
import { listGiteeItems, fetchGiteeLastComment, giteeWhoami, giteeRepo, mapGiteeRepoAccess, DEFAULT_ACK_LABEL_GITEE, giteeLabels, giteeHasLabel, isValidGiteeLabel, suggestGiteeLabel } from './gitee.js'
// GitLab（含自建实例）：同样没有 gh CLI，走 REST v4；host 是条目的一部分（自建实例与
// gitlab.com 的 group/project 会重名），所以每个调用都要带 host。
import {
  GITLAB_DEFAULT_HOST, DEFAULT_ACK_LABEL_GITLAB,
  listGitlabItems, fetchGitlabLastComment, fetchGitlabItemComments,
  gitlabWhoami, gitlabProject, mapGitlabRepoAccess, gitlabLabels, gitlabHasLabel,
  isValidGitlabLabel, suggestGitlabLabel,
} from './gitlab.js'
// 门禁实现已经抽到独立包（G2）：主插件只消费包的稳定接口，不再内嵌规则。
// `lib/gates.js` 保留成兼容 re-export，旧调用点（历史测试 / 外部脚本）不用改。
import { createGate, loadGateConfig, lintText, optimizePrompt, listModels, readGateScope, writeGateConfig, validateConfig } from '@mycf711/dsh-gate'
import { migrateState, CURRENT_STATE_SCHEMA } from './state-migration.js'
import { migrateV1Watermark, observe as observeV2, handle as handleV2, mergeWatermarkStates } from './rooms/watermark-state.js'
import { decideWatermark } from './rooms/watermark-decision.js'
import { issueCursor, issueKey, createGithubProvider, createGiteeProvider, createGitlabProvider } from './rooms/data-provider.js'
import { createHiklinkProvider, mapMessageToItem } from './rooms/hiklink-provider.js'
import { createHiklinkTokenSource, getChatDetail, readMessageRange, tokenUsername } from './hiklink.js'
import { commitDeliveryReceipt } from './rooms/delivery.js'
import { projectRecords, projectExecution, projectDeployment } from './rooms/ticket-projection.js'
import { createSourceRegistry } from './rooms/source-registry.js'
import { createDraft, editDraft, clearDraft } from './rooms/draft.js'
import { ensureTicket, routeRuntimeEvent, completeRuntimeTicket, startRuntimeAssignment, runtimeThreadKey, evaluateAdmission, renderRuntimePrompt } from './rooms/modular-runtime.js'
import { createModularOutboxHost } from './rooms/modular-outbox-host.js'
import { createDshExecutor } from './rooms/executor-host.js'
import { runExclusiveUpdate, spawnPluginUpdate, validateUpdateBody } from './update.js'
import { compareSemver, isStrictSemver } from './semver.js'
import {
  effectiveIntervalMs, planWakeSettlement, applyWatcherAction, batchFresh, decideWake, clearBackoff, DEFAULT_ACK_LABEL, DEFAULT_BRAND_NAME, DEFAULT_PRIORITY, formatWatchText,
  defaultAckLabelFor, normalizeBrandName,
  wakeQuality,
  parseRepoSpec, markGiteeReopened,
  TRIAGE_SIGNALS, accessNote, wakeCriteria, sessionMissingVerdict, autoStopMissingSession, buildCommentBatchQuery, classifyGhError, commentSummaryLine, parseCommentBatch, pickSuggestion, repoStructureNote, countReasons, filterReason, formatGhCall, diagnoseEmptyBody, diagnoseBadBody, isAuthBroken, hasAckLabel, jitterMs, parseGhInclude, retryAfterMs, throttleDelayMs, inActiveHours, nextDelayMs, enterActiveHoursDefer, recordOtherError, permanentBackoffMs, RETRY_BUDGET_ATTEMPTS, RETRY_SLOW_CAP_MINUTES, pushFiltered, normalizeFilters, passesFilters,
  shouldRunCleanup,
  bumpDailyWakes,
  busierThanUsual,
  countCapped,
  statusView, pollHealth, STOPPED_STATES, isWatcherEnabled,
  dailySummary,
  suggestSessionCap,
  itemTrace,
  splitBatch,
  mergeFilters, mergePollResult, mergeWakeTexts, pushEvent, silentStreak, msUntilActiveWindow, nextWaketimeAt, sessionWakesLastHour, pruneWakeTimes, pushHistory, staleWorktrees, worktreePlan,
  formatHiklinkText,
  validateActiveHours,
  resolveTarget, pushUnrouted, pushUnroutedDedup, unroutedKey, unroutedExplain, dropUnrouted, UNROUTED_MAX, receiptState,
  scanStaleTickets,
} from './watch.js'
// 会话创建：把「插件能建会话」变成显式、可审计的入口（用户 2026-12-05 要求）。
import { planCreateSession, interpretCreateResult, createSessionCreator } from './rooms/session-create.js'
// Hub 阶段 1：resolveTarget（寻址纯函数）与 pushUnrouted（未路由收件箱）来自上面这块导入。

export const name = 'dsh-session-superagent'
/** 服务端版本：随 package.json 同步（meta 测试守着）。客户端据此挑「最新的那个实例」。 */
export const SERVER_VERSION = '2.0.123'
export const inject = ['tools', 'agents', 'webServer']
/** 一条会话每小时最多被唤醒几次（跨所有守累计）。单守上限挡不住多守叠加。 */
// 本进程启动时刻：用来区分「刚重启还没轮到」与「定时器真的丢了」
const PROCESS_STARTED_AT = Date.now()
// 「未变化」那句两处要一模一样：单点改文案不会漏另一处
// 记错误时同时记时间：面板要能说「这是 12 分钟前的」而不是默认它刚刚发生
function setEntryError(entry, text, code) {
  entry.lastError = text
  entry.lastErrorAt = new Date().toISOString()
  // 同时更新 deferReason —— 它是面板分档的唯一依据（「等待中」灰 vs 「需要关注」警告色）。
  // 实测踩到：一条守的目标会话已消失 1210 分钟，lastError 明明写着「会话已不在」，
  // 但 deferReason 还停在上一轮的 'etag-stale'（属于「等待中」那一档），
  // 于是面板把它渲染成温和的“还在等”，用户完全看不出这是条废守。
  // 不传 code 时清空：旧的 deferReason 属于上一轮状态，不能跨越一次报错继续生效。
  if (code) entry.deferReason = code
  else delete entry.deferReason
}
// 面向使用者的话：他关心「仓库有没有新动静」，不关心 304 是什么。
// 技术细节留在 watch_status / watch_doctor 里给排障用。
const UNCHANGED_TEXT = '仓库没有新动静（这一轮不用处理）'
// GitHub 的 issues 列表 ETag 偶尔不会因为「新增评论」而变化（真机 #11：
// 18:21 的评论已经改了 updated_at，18:31 带旧 ETag 仍回 304）。
// 304 不能无限信任：超过这个时长强制一次全量，宁可多花一次请求。
const ETAG_MAX_AGE_MS = 10 * 60 * 1000

/**
 * 304 的统一结算：gh 把 304 当 exit 1，所以必须同时服务
 * 「res.code !== 0 + stderr 是 304」和「parsed.status === 304」两条入口。
 * 返回稳定原因，方便测试直接断言行为（而不是源码里有没有那行）。
 */
export function settleNotModified(entry, now = Date.now()) {
  const freshAt = Date.parse(entry.lastFreshAt || '')
  const stale = !Number.isFinite(freshAt) || now - freshAt > ETAG_MAX_AGE_MS
  entry.lastError = null
  entry.needsReauth = false
  entry.consecutiveFailures = 0
  entry.nextAt = null
  if (stale) {
    delete entry.etag
    entry.lastDeferred = 'ETag 可能过期（超过 10 分钟没全量刷新）：下一轮强制全量'
    entry.deferReason = 'etag-stale'
    noteEvent(entry, 'unchanged', entry.lastDeferred)
    return 'etag-stale'
  }
  entry.lastDeferred = UNCHANGED_TEXT
  entry.deferReason = 'unchanged'
  noteEvent(entry, 'unchanged', entry.lastDeferred)
  return 'unchanged'
}
// Gitee 没有 ETag/304：说「304」会让客户以为在省额度，其实每轮都真读
const UNCHANGED_TEXT_GITEE = '未变化（Gitee 无 ETag：这一轮是真空读的）'
const UNCHANGED_TEXT_GITLAB = '未变化（GitLab 无 ETag：这一轮是真空读的）'
/** 走 REST 的两家共用同一段轮询逻辑，只有平台名与「未变化」措辞不同。 */
function restPlatformName(entry) { return isGitlab(entry) ? 'GitLab' : 'Gitee' }
function restUnchangedText(entry) { return isGitlab(entry) ? UNCHANGED_TEXT_GITLAB : UNCHANGED_TEXT_GITEE }
// 追溯找不到任何痕迹时的那句话：两个入口（工具 / HTTP）必须一模一样
const noTraceText = (number, scope) => '#' + number + ' 在' + (scope || '所有守') + ' 里都没有痕迹 —— 可能还没被轮询到，或者编号写错了。'

/** 工具与面板共用同一份追溯文本，别再各写一套缩进、标点和省略规则。 */
const formatTraceText = (traces) => {
  const lines = []
  for (const trace of traces || []) {
    lines.push('#' + trace.number + ' @ ' + (trace.repo || '?') + '：' + trace.verdict)
    // 例外优先：一切正常时一行说完，只有「被过滤/被吸收/唤醒失败」才展开细节。
    const quiet = trace.filtered.length === 0 && (trace.absorbed || []).length === 0
      && trace.wakes.length > 0 && trace.wakes.every((item) => item.ok)
    if (!quiet) {
      if (trace.seen) lines.push('  水位 seen：' + trace.seen)
      if (trace.reported) lines.push('  上次上报：' + trace.reported)
      for (const item of trace.filtered) lines.push('  被过滤（' + (item.reason || '未知') + '）：' + item.at)
      for (const item of trace.absorbed || []) lines.push('  被冷却期吸收：' + item.at)
      for (const item of trace.wakes) lines.push('  唤醒尝试：' + item.at + '　' + (item.ok ? '成功' : '失败（' + (item.reason || '未知') + '）'))
    } else if (trace.wakes.length > 0) {
      lines.push('  最近一次唤醒：' + trace.wakes[trace.wakes.length - 1].at + '（成功）')
    }
  }
  return lines.join(String.fromCharCode(10))
}

const DEFAULT_SESSION_WAKES = 12
// 两条守（issue / PR）共用同一句回执文案：各写一份就会悄悄漂移，
// 而客户/模型都靠这句话判断「仓库名该怎么写」。
const REPO_SPEC_ERROR = '仓库要写成 owner/name、gitee:owner/name、gitlab:host/group/project 或 hiklink:会话编号，这些不对：'
// 取 provider 一律写 `entry.provider || 'github'` 并 toLowerCase()：
// 老状态文件可能没有这个字段，手改过的可能是 'Gitee'。裸用会让 SourceRegistry.get 直接抛错
// （双盲 A 组实测：只有 watch_ack 抛未捕获异常，其余工具正常）。
const OBSERVE_FLAG_TEXT = 'observe-only（只记录不唤醒）'
// 写盘失败时的公共文案：四条 stop/start 路径都要说同一句话，抽出来避免整句重复（门禁要求）。
const WRITE_FAIL_DELETE_HINT = "）—— 这条守**还在**，请检查状态目录权限后重试。"
const WRITE_FAIL_PAUSE_HINT = "）—— 这条守**仍在运行**，请检查状态目录权限后重试。"
/** 单次唤醒最多铺开几条（面板的占位符要显示这个真值，不能写死）。 */
const DEFAULT_BATCH_LIMIT = 5
// 面板里的「默认值提示」也要从这里来：JSON Schema 的 default 就是给表单做提示用的
// 出处：https://json-schema.org/understanding-json-schema/reference/annotations
const DEFAULT_WAKES_PER_HOUR = 6
const DEFAULT_ISOLATE_KEEP_DAYS = 3
// watch.js 的 DEFAULT_PRIORITY 是排序规则的事实源；stale 是后加的扩展键，默认同样关闭。
const DEFAULT_TOOL_PRIORITY = Object.freeze({ ...DEFAULT_PRIORITY, stale: false })
// 一条会话最多挂多少守：再多轮询压力与上下文都会失控（20 条 × 每 60 秒已很密）
const MAX_WATCHERS_PER_SESSION = 20

/**
 * 工具的错误返回（审核 T32 M2）：`format: 'json'` 时必须是**结构化**的。
 * 以前这些分支一律返回纯文本 `[error: …]`，而文档承诺「成功/失败都靠 ok 判断」——
 * 模型拿到纯文本再 JSON.parse 就直接抛错。
 */
function toolError(args, message) {
  if (args && args.format === 'json') return JSON.stringify({ schemaVersion: 1, ok: false, error: message })
  return '[error: ' + message + ']'
}
function ackWatcherReplacedMessage(id) {
  return '远端标签可能已写入，但本地水位未推进：守 ' + id + ' 在 ack 结算前已被删除或替换'
}
/** 全局上限：每条守一个定时器，无限建等于自造 DoS（审核 T19）。 */
const MAX_WATCHERS_TOTAL = 200

/**
 * 插件配置（issue #11）：品牌名 + 两家默认 ack 标签。
 *
 * 为什么用官方 schemastery：DSH 的 loader 会在 `apply()` 之前按这份 schema 校验并补默认值，
 * 设置页也直接吃它的 `default` / `description`。手写一遍校验等于把同一套规则维护两次。
 *
 * 三个字段各自独立：`brandName` 只影响抬头与面板标题；两个 ack 标签按 provider 分开，
 * 因为 Gitee 的标签名不允许半角冒号（真机 2026-11-05 实测），默认值本来就不一样。
 */
export const Config = Schema.object({
  brandName: Schema.string().default(DEFAULT_BRAND_NAME)
    .description('唤醒抬头与面板标题里的品牌名（默认「' + DEFAULT_BRAND_NAME + '」）'),
  defaultAckLabel: Schema.string().default(DEFAULT_ACK_LABEL)
    .description('新建 GitHub 守的默认已处理标签（默认「' + DEFAULT_ACK_LABEL + '」）'),
  defaultAckLabelGitee: Schema.string().default(DEFAULT_ACK_LABEL_GITEE)
    .description('新建 Gitee 守的默认已处理标签；只能用 Gitee 允许的字符，不能带半角冒号（默认「' + DEFAULT_ACK_LABEL_GITEE + '」）'),
  defaultAckLabelGitlab: Schema.string().default(DEFAULT_ACK_LABEL_GITLAB)
    .description('新建 GitLab 守的默认已处理标签；不能带半角逗号（GitLab 的 add_labels 是逗号分隔列表，默认「' + DEFAULT_ACK_LABEL_GITLAB + '」）'),
})

/**
 * ack 标签归一化：trim、空值回落、Gitee 校验非法字符。
 *
 * Gitee 的规则比 GitHub 严（见 lib/gitee.js 的 `isValidGiteeLabel`）——
 * 配一个带半角冒号的值如果不校验，每次 `watch_ack` 都会 404，而错误信息还指向仓库。
 * 宁可回落默认，也不要让整条守废掉。
 */
export function normalizeDefaultAckLabel(value, provider, fallback) {
  const text = String(value ?? '').trim()
  if (provider === 'gitee') {
    if (!text || !isValidGiteeLabel(text)) return fallback || DEFAULT_ACK_LABEL_GITEE
    return text
  }
  // GitLab 的标签名比 Gitee 宽（允许半角冒号），但 `add_labels` 是逗号分隔列表 ——
  // 带逗号的名字永远加不上，宁可回落默认，也不让每条 watch_ack 都失败。
  if (provider === 'gitlab') {
    if (!text || !isValidGitlabLabel(text)) return fallback || DEFAULT_ACK_LABEL_GITLAB
    return text
  }
  if (!text) return fallback || DEFAULT_ACK_LABEL
  // 与手工填写的上限一致（watch_start / 面板保存都截 60）
  return text.slice(0, 60)
}

/**
 * 把 `apply()` 的 options 归一成运行时品牌配置。
 *
 * 正常情况下 options 是 cordis 用 `Config` 校验后的对象（默认值已补齐）；
 * 单测/直接调用会传 `{}` 或只传更新 runner —— 这里必须自己兜住默认值。
 */
export function resolveBrandConfig(options = {}) {
  const source = options && typeof options === 'object' ? options : {}
  return Object.freeze({
    brandName: normalizeBrandName(source.brandName),
    defaultAckLabels: Object.freeze({
      github: normalizeDefaultAckLabel(source.defaultAckLabel, 'github', DEFAULT_ACK_LABEL),
      gitee: normalizeDefaultAckLabel(source.defaultAckLabelGitee, 'gitee', DEFAULT_ACK_LABEL_GITEE),
      gitlab: normalizeDefaultAckLabel(source.defaultAckLabelGitlab, 'gitlab', DEFAULT_ACK_LABEL_GITLAB),
    }),
  })
}
/** 隔离区回收的最小间隔：没有超额时不必每次唤醒都跑 git。 */
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000

// `gh api` 只有显式 `--input -` 才从 stdin 读取请求体；只写 child.stdin 会发空 body。
function githubApiRequest(method, path, body) {
  const write = !['GET', 'HEAD'].includes(method)
  const argv = ['api', '-X', method, path, '--header', 'Accept: application/vnd.github+json']
  const input = write && body ? body : undefined
  if (input !== undefined) argv.push('--input', '-')
  return { argv, input }
}

/**
 * 仅供测试：`runManualPoll` 的分流目标可被替换（同 `authStatusCache` 的做法）。
 * 平时是 null，生产路径完全不受影响 —— 这是模块级状态，`__test.setManualPoller`
 * 与 `apply()` 里的 `runManualPoll` 必须看到同一份。
 */
let manualPollerOverride = null

/**
 * 仅供测试：未挂守扫描的 `gh` 执行器可被替换（同 `manualPollerOverride` 的做法）。
 *
 * 为什么需要这个缝：那三条验收（只报外部待办 / API 失败降级 / 只读）都必须
 * **离线可复现**。没有缝就只能靠真机手动跑，等于没法回归 —— 而这功能的整个卖点
 * 正是「不漏」，漏了却没人拦是最糟的结果。
 * 传 `null`/非函数即还原。生产路径完全不受影响。
 */
let repoScanExecOverride = null

/**
 * 仅供测试：读「这条守还有没有排着、且还能真 fire 的 boot tick」。
 *
 * `bootTimers` 活在 `apply()` 里（每次挂载一份），所以这里留一个指向当前实例的读数函数，
 * `apply()` 挂载时把它接上。没挂载过就是「没有」，生产路径不受影响。
 *
 * 为什么需要它：`startWatcher` 会给新守排一个 0~5 秒的 boot tick（`jitterMs` 按 id 定死，
 * `pr:o/revive#s1` 是 3338ms）。「恢复只补跑一轮」的用例若只 `sleep(150)` 再数调用数，
 * boot tick 还没 fire —— 把撤销逻辑删掉它也照样绿，挡不住要守的那个回归。
 *
 * 为什么读数要看句柄而不是「map 里有没有这个 key」：撤销块是
 * `clearTimeout(boot)` + `bootTimers.delete(id)` 两件事，只删前一行时 key 照样没了，
 * 于是「map 里没有 = 已撤销」是个假的等号；而那个 timer 3.4 秒后仍会 fire、真再跑一轮
 * （对抗性审计 m2 变体实测）。所以 `apply()` 另记一份**不删**的 `bootArmed`，
 * 这里读句柄的 `_destroyed`：`clearTimeout` 之后（以及 fire 之后）它才是 true。
 * Node 的 Timeout 没有公开的存活判断，`_destroyed` 是唯一可观测信号；万一哪天字段没了
 * 会读到「还活着」而让用例变红（fail-loud），不会静默放过回归。
 */
let bootTimerProbe = () => false

/** 仅供测试覆盖进程启动时刻；生产始终走 PROCESS_STARTED_AT。 */
let bootProbeOverride = () => undefined
function bootPollBootAt() {
  return Number(bootProbeOverride()) || Number(PROCESS_STARTED_AT) || 0
}

/**
 * 仅供测试：这条守的 interval 定时器是否还在。
 *
 * 与上一条互补：上一条问「boot tick 撤了没」，这条问「interval 还在不在」。
 * 少了它，「恢复后根本没有任何定时器」（= 用户报的「恢复后不触发」）也会绿 ——
 * 因为那一步把 `bootTimers` 也一起变空了，两个否定式断言同时满足（对抗性审计 m3 变体）。
 */
const watchTimerProbe = (id) => sharedTimers.has(String(id))

/** 仅供测试：读写状态文件（生产代码不要用）。 */
export const __test = {
  readState, writeState, mergeUnrouted, commitModularState, hardenSecretsFile, wakeMerged, flushWakeQueue, wakeQueueCount, clearWakeQueues,
  // 面板分档依赖它（deferReason 决定「等待中」灰 vs 「需要关注」警告色），单测要能直接打
  setEntryError,
  outboxMarker, withOutboxMarker, hasOutboxMarker, findOutboxComment,
  projectModular: (state) => buildModularProjection(state, {}),
  recordRuntimeDelivery, deliverWorkerItem, deliverWorkerBatch, filterAdmissionBatch, completeRuntimeForAck, mutateRuntime,
  pollWithItems, pollPrOnce, settleNotModified, githubApiRequest,
  pollHiklinkOnce, hiklinkTokenSource, parseRepoSpecForUser, watcherIdFor, repoSpecOf, precheckRepo, sendRuntimeOutboxMessage,
  // 图片段的生产入口（PR #76 review：单测必须走 index.js 这组参数，别只测 downloadImages）
  collectImageLines, shortErrText,
  // 目标会话解析（Hub 分派阶段 0）：单测要能直接打零配置等价与拒绝分支
  resolveSessionTarget,
  canManageWatcher,
  // 唤醒消息的 source 事实推导（kind/repo/cause）—— 单测要能直接打这三种首行格式
  wakeSourceFacts, wake,
  setAuthStatusCache: (text) => { authStatusCache = { at: text ? Date.now() : 0, text } },
  setBootAt: (at) => {
    bootProbeOverride = at === null || at === undefined ? () => undefined : () => Number(at)
    return () => { bootProbeOverride = () => undefined }
  },
  /**
   * 仅供测试：替换「人工触发轮询」真正调用的 poller。
   *
   * 为什么要这个缝：路由层要断言「恢复后真的补跑了一轮、且只跑一轮」，
   * 而真实 poller 会去打 GitHub / Gitee；离线开关 `DSH_SUPERAGENT_NO_POLL`
   * 又会把轮询整个关掉 —— 两者之间没有可观察的接缝。
   * 传 `null` 还原。返回还原函数，`t.after` 里调用即可（避免用例间互相污染）。
   */
  setManualPoller: (fn) => {
    manualPollerOverride = typeof fn === 'function' ? fn : null
    return () => { manualPollerOverride = null }
  },
  /**
   * 仅供测试：这条守是否还排着一个**能真 fire** 的 boot tick。
   * **纯只读**：没有还原语义（不像上一条要换绑什么），读数函数由 `apply()` 接上。
   * 注意它读的是**最近一次 `apply()` 那份实例**的账；跨实例断言请用
   * `import('../lib/index.js?cachebust=…')` 拿独立模块（各自独立的 probe）。
   */
  bootTimerPending: (id) => bootTimerProbe(id),
  /** 仅供测试：这条守的 interval 定时器还在不在（只读）。 */
  watchTimerPending: (id) => watchTimerProbe(id),
  /**
   * 仅供测试：替换未挂守扫描的 `gh` 执行器。传 `null` 还原，返回还原函数。
   * 桩只该回读请求 —— 那三条验收里有一条就是「调用期间没有任何写请求」。
   */
  setRepoScanExec: (fn) => {
    repoScanExecOverride = typeof fn === 'function' ? fn : null
    return () => { repoScanExecOverride = null }
  },
  /**
   * 仅供测试：替换「会话在磁盘上是否存在」的判据。传 `null` 还原，返回还原函数。
   *
   * 为什么要这个缝：真实磁盘上会话日志是按宿主工作区分桶的，单测不可能造出
   * 一整套 `$DSH_HOME/sessions/<group>/<sessionId>/session.v4.jsonl.zstd`。
   * 更关键的是**注入验证**必须能把它短路成 false —— 若测试不因此变红，
   * 就说明那些断言根本没测到「磁盘判据」这条行为（绿得毫无意义）。
   */
  setSessionExistsOnDisk: (fn) => {
    sessionExistsOnDiskOverride = typeof fn === 'function' ? fn : null
    return () => { sessionExistsOnDiskOverride = null }
  },
  /** 仅供测试：磁盘索引重建了几次（断言 TTL 复用，不许每轮扫盘）。 */
  sessionIndexBuilds: () => sessionFileCache.builds,
  /** 仅供测试：清掉磁盘索引缓存，让下一条用例从干净状态开始。 */
  resetSessionIndex: () => { sessionFileCache.at = 0; sessionFileCache.byId.clear(); sessionFileCache.builds = 0 },
  /** 仅供测试：直接打「内存没有 / 磁盘有没有 / 取不取得到服务」的判定组合。 */
  sessionPresence,
  sessionExistsOnDisk,
  /** 仅供测试：内存查不到时用 list() 兜底的匹配逻辑（三种 ctx 场景的核心）。 */
  findLiveAgent,
  /** 仅供测试：替换「把持久化会话恢复成 agent」的实现。传 null 还原，返回还原函数。 */
  setSessionResumer: (fn) => {
    sessionResumerOverride = typeof fn === 'function' ? fn : null
    return () => { sessionResumerOverride = null }
  },
}

// 审核 T30：这四个路径以前在**模块加载那一刻**定死 ——
// 测试里改 `process.env.DSH_SUPERAGENT_STATE` 之后，已经加载的实例仍然指着老目录，
// 于是「写进真实状态目录」这种事就会发生（`o/parity` 那条假守就是这么进去的）。
// 改成惰性求值：每次用到时现读 env。
const stateDir = () => (process.env.DSH_SUPERAGENT_STATE
  ? String(process.env.DSH_SUPERAGENT_STATE)
  : join(homedir(), '.dsh', 'state', 'session-superagent'))
const secretsFile = () => join(stateDir(), 'secrets.json')
const stateFile = () => join(stateDir(), 'watchers.json')
const triggerFile = () => join(stateDir(), 'trigger.json')
// 客户端探针只认这几个键（别的键一律丢弃，防止被任意网页写盘）
// sat_presets 只扫到 patch 时用的说明：必须让读的人知道「这不是完整名单」。
// 官方内置 bundle 的预设其 patch 在 asar 内，文件系统读不到。
const PARTIAL_PRESET_NOTE = '只包含能从 patch 文件读到的预设。官方内置 bundle 的预设其 patch 在 asar 内，'
  + '本工具读不到，因此这里是**不完整**列表；完整名单看 GUI 新建会话时的模式选择器。'

const CLIENT_NOTE_KEYS = new Set(['client-version', 'client-base', 'apply', 'desk-registered', 'desk-fail', 'orbit-registered', 'orbit-fail', 'orbit-mount', 'badge-registered', 'badge-mount', 'badge-state', 'error'])
const DEFAULT_COOLDOWN_MS = 180_000

/**
 * 当前挂在这个进程上的路由 disposer。
 *
 * 宿主重载时若没走 dispose，旧实例会继续吃 HTTP 请求，而它的 ctx 可能已经 dispose ——
 * 真机表现：面板建的 watcher 第一轮就报
 * `cannot get required service "agents" in inactive context`（2026-11-02 复验）。
 *
 * 关键：宿主重载常常是**重新 import 一份模块**（模块级变量全新），所以光用模块级数组
 * 接不过去 —— 必须挂在 `globalThis` 上（用 Symbol.for 做键，多个模块实例共享同一个）。
 */
// 这三个结构必须跨模块实例共享：宿主重载常常是重新 import 一份模块，
// 模块级变量全新，但进程只有一个。新实例要能清掉旧实例的路由与定时器，
// 也要能看见旧实例「正在跑的那轮」（否则并发闸形同虚设）。
const TIMERS_KEY = Symbol.for('dsh-session-superagent.timers')
const INFLIGHT_KEY = Symbol.for('dsh-session-superagent.inFlight')
const sharedTimers = (globalThis[TIMERS_KEY] ||= new Map())
const sharedInFlight = (globalThis[INFLIGHT_KEY] ||= new Set())

const DEFAULT_ROUTE_BASE = '/session-superagent'
const ROUTE_GEN_KEY = Symbol.for('dsh-session-superagent.routeGeneration')
/** 本实例实际使用的路由前缀（正常情况下等于默认前缀）。 */
let activeBase = DEFAULT_ROUTE_BASE
const ROUTES_KEY = Symbol.for('dsh-session-superagent.activeRoutes')
const activeRoutes = (globalThis[ROUTES_KEY] ||= [])

// 最后一次成功读取的来源：正常 / 备份恢复 / 全新。面板与 /diagnose 会带上它。
let stateSource = 'new'

/**
 * 读状态文件。主文件坏了就退回上一次的备份（`.bak`），而不是直接当空状态 ——
 * 当空的后果是「客户所有守一夜消失」，这比多留一个备份文件糟糕得多。
 * 思路同 SQLite 的 WAL：**先保证有一份已提交的好副本**，再覆盖。
 */
/** 最近一次写盘失败（null = 没失败过）。给 /state 与 doctor 用。 */
let lastWriteError = null

/** 未路由收件箱：读（容错，坏数据当空）。与 watchers 同级存放，但不进 watchers 以免被当成守。 */
/**
 * 已配置过的会话集合：从状态文件里出现过的 sessionId / ownerSessionId 反推。
 *
 * 为什么不枚举宿主会话：实测插件只用到 `sessions.get()` 与 `sessionQuery.observeSession()`，
 * **没有枚举能力**（全仓没有 list / all / query）。所以候选不从宿主取，而从「已经配过守的会话」取
 * —— 这正好对上产品语义：「分派到**以及配置好的**项目的 session id」。
 */
function knownSessions(callerSessionId) {
  const out = new Set()
  const me = String(callerSessionId || '').trim()
  try {
    const state = readState()
    for (const w of Object.values(state.watchers || {})) {
      if (!w) continue
      const receiver = String(w.sessionId || '')
      const owner = String(w.ownerSessionId || '')
      // 只返回「与调用方有关系」的会话：接收方 / 建守人 / 调用方自己。
      // 以前无条件返回**全部**会话 id —— 任意会话调一次 hub_route 就能拿到别人的 id
      // （双盲 A 组实测：CAROL 一次调用拿到 ALICE/BOB）。候选列表是给"派给谁"用的，
      // 不该变成会话清单泄露通道。
      // **拿不到调用方就一个都不给**（双盲 A 组 2026-12-04 Low）：
      // 这里原来是 `!me || …` —— 没有 initiator 或宿主没有 agents 服务时 me 为空，
      // 于是把所有会话 id 都当成「有关系」列出来（实测列出 ALICE / BOB）。
      // 候选列表是给「派给谁」用的，不该变成会话清单泄露通道；
      // 不知道自己是谁的时候，沉默比猜更安全。
      const related = me !== '' && (receiver === me || owner === me)
      if (!related) continue
      if (receiver && receiver !== me) out.add(receiver)
      if (owner && owner !== me) out.add(owner)
    }
  } catch {}
  // 调用方自己不必放进候选（自己不需要"派给自己"）
  if (me) out.delete(me)
  return [...out]
}

function readUnrouted() {
  try {
    const raw = readFileSync(stateFile(), 'utf8')
    const list = JSON.parse(raw).unrouted
    if (!Array.isArray(list)) return []
    // 读路径也要夹上限，与写入侧的 UNROUTED_MAX 一致。
    //
    // 工具描述写的是「keeps at most 50, and adding a 51st evicts the oldest」，
    // 但读路径原来是原样返回整份列表 —— 一旦状态文件被手改、或旧版本写入过超限数据，
    // 面板/工具就会看到比 50 更多的条目，而写入侧仍按 50 截断，两边口径不一致。
    // 双盲 A 组指出的是这个不一致，不是「多几条会崩」。
    return list.length > UNROUTED_MAX ? list.slice(list.length - UNROUTED_MAX) : list
  } catch {
    return []
  }
}

/**
 * 把一条未路由事件记进收件箱。
 *
 * 为什么必须持久化而不是塞 `filteredLog`：`pushFiltered` 是 5 条滑动窗口，
 * 未路由事件三轮轮询就被挤掉了 —— 那就是静默丢弃。收件箱是给人/预设处理的队列，
 * 上限 50 条（见 watch.js 的 pushUnrouted 默认值），且**不推进水位**（下一轮仍会重新判定，不丢）。
 */
/**
 * Hub 判定结果的**内存计数**：让用户看清「如果开着自动，这些事件会派给谁」。
 *
 * 为什么放内存而不是落盘：
 *   - 落盘 = 每次 hub_route 都多一次写（实测单次约 12ms），这是**每一条事件**的成本；
 *   - 塞进收件箱 = 挤掉真实的未路由事件（上限 50 条），那是把统计变成故障。
 * 内存计数两个代价都没有。唯一的代价是**重启即清零** —— 所以回执里带 `since`，
 * 让用户知道这是「从什么时候开始算的」，不会误读成历史总量。
 *
 * 这是取经 HiSeax/dsh-windows-superagent 的 `accept: observe` 一档：
 * 先让用户看「本来会怎么做」，再让他打开自动。（见 docs/kb/observe-before-auto.md）
 */
const HUB_STATS_MAX_SESSIONS = 50
const hubDecisionStats = {
  routed: new Map(), // sessionId -> 次数
  unrouted: 0,
  lastAt: null,
  since: null,
}

function bumpHubDecision(decision) {
  const now = new Date().toISOString()
  if (!hubDecisionStats.since) hubDecisionStats.since = now
  hubDecisionStats.lastAt = now
  const target = decision && decision.targetSessionId
  if (!target) { hubDecisionStats.unrouted += 1; return }
  const key = String(target)
  // 上限只为**有界内存**，不是产品限制：超出就丢最早看到的那个会话。
  if (!hubDecisionStats.routed.has(key) && hubDecisionStats.routed.size >= HUB_STATS_MAX_SESSIONS) {
    const oldest = hubDecisionStats.routed.keys().next().value
    hubDecisionStats.routed.delete(oldest)
  }
  hubDecisionStats.routed.set(key, (hubDecisionStats.routed.get(key) || 0) + 1)
}

/** 给回执用的快照（按次数降序，方便直接展示「派得最多的那个」）。 */
function hubDecisionStatsSnapshot() {
  const rows = [...hubDecisionStats.routed.entries()]
    .map(([sessionId, count]) => ({ sessionId, count }))
    .sort((a, b) => b.count - a.count)
  return {
    // 重启会清零，所以必须带窗口起点 —— 不给这个，用户会把「从本次启动算」当成历史总量。
    since: hubDecisionStats.since,
    lastAt: hubDecisionStats.lastAt,
    routed: rows,
    routedTotal: rows.reduce((n, r) => n + r.count, 0),
    unrouted: hubDecisionStats.unrouted,
  }
}

function recordUnrouted(record) {
  try {
    // **必须在锁内基于盘上最新值计算**，不能用入口读到的快照算完再写。
    //
    // 原来是这样：`readState()` → `pushUnroutedDedup(state.unrouted, …)` → `writeState(…)`。
    // 读快照在锁外，两个进程可能读到同一份旧列表；各自的 `state.unrouted` 都只含自己那条，
    // 虽然 `writeState` 里还有 `mergeUnrouted(disk, state)` 兜底，但那条兜底合并的是
    // **两份完整列表**，而这里传进去的是「旧快照 + 我这一条」——
    // 一旦 `mergeUnrouted` 里去重键在极端时序下把两条判成同一个 key，
    // 就会安静地少一条（全量高负载下偶发，单独跑几十轮不出现）。
    //
    // 改成 `unroutedMutator`：`writeState` 拿到写锁之后才把**盘上当前的列表**交给回调，
    // 计算与落盘之间没有任何窗口。
    let count = 0
    let dropped = 0
    let added = false
    const state = readState()
    // M1 修复（双盲 A 组实测）：以前只把 mutator 跑过就当成功 ——
    // 而 writeState 会**静默吞掉写盘失败**（「不该让一个 turn 崩掉」）。
    // 结果把状态文件设成只读时，回执照样说「已记进收件箱，不会丢」，实际盘上 0 条。
    // 产品最核心的承诺被自己推翻。现在看返回值：拿不到 merged 就是没写成。
    const merged = writeState({ ...state }, {
      unroutedMutator: (current) => {
        const base = Array.isArray(current) ? current : []
        const before = base.length
        const next = pushUnroutedDedup(base, {
          at: new Date().toISOString(),
          ...record,
        })
        count = next.length
        // M2 修复：`before + 1 - next.length` 会把「去重合并」算成丢弃。
        // 同一条事件重复投递时 pushUnroutedDedup 是就地合并、长度不变 → 报 dropped=1，
        // 于是文本回执谎报「另有 1 条更早的被上限挤掉」，实际一条都没丢。
        // 判据改成：**本次是真的新增了条目**（长度变大）才算进来了一条，
        // 只有这样「超限丢最旧」才是真的挤掉了东西。
        // 判据不能只看长度：满箱（50 条）时新增一条，next.length 仍是 50 ——
        // 长度没变但**内容变了**（最旧那条被挤掉），那也是真的丢了一条。
        // 所以按「这一条的 key 原来在不在」判断是不是新增。
        const key = unroutedKey({
          at: new Date().toISOString(),
          ...record,
        })
        const existedBefore = base.some((row) => unroutedKey(row) === key)
        added = !existedBefore
        // 只有真新增、且已经顶到上限时，才有「挤掉更早的」这回事。
        // 去重合并（existedBefore = true）一律报 0 —— 那条数据并没有消失。
        // 判据要同时看两件事，缺一个就会算错：
        //
        // ① `pushUnroutedDedup` 内部**已经截断**到上限了，所以 `next.length > MAX` 永远不成立
        //    （双盲 C 组第一条建议按这个改是错的，会把 dropped 永远钉成 0）；
        // ② 但 `next.length >= MAX` 又会把「49 条旧 + 新增 1 条 = 正好 50」误报成挤掉了 1 条
        //    （C 组实测：49 条全保留、新条目也在，却报「另有 1 条更早的被上限挤掉」）。
        //
        // 正确判据：新增了、且达到上限、且**确实有旧条目消失**。
        //
        // 并且要报**真实条数**，不是恒为 1 —— 双盲核心组 2026-12-04 实测：
        // 盘上 60 条时新增 1 条，实际丢 11 条，回执却说「另有 1 条更早的被上限挤掉」。
        // 方向没错（没说「没丢」），但严重程度被低估，用户会以为只丢了一条。
        const keptKeys = new Set(next.map((row) => unroutedKey(row)))
        const lostCount = base.filter((row) => !keptKeys.has(unroutedKey(row))).length
        dropped = added && lostCount > 0 ? lostCount : 0
        return next
      },
    })
    // 没拿到合并结果 = 没写成。此时 count/dropped 一律清零，让调用方如实报告。
    if (!merged || typeof merged !== 'object') return { count: 0, dropped: 0, ok: false }
    // 回读确认**这一条**真的落盘了。
    //
    // 双盲核心组 2026-12-04 打穿：判据原来是 `onDisk > 0` —— 那是「盘上有没有东西」，
    // 不是「我这条进去了」。盘上本来就有历史条目时（真实使用中的常态），
    // 写盘失败也会被判成功，回执说「已记进收件箱，不会丢」，而事件根本没落盘。
    //
    // 只有在**空收件箱**时旧判据才会正确报错 —— 而那恰恰是罕见状态。
    // 我 2.0.71 声称修过这个 M1，实际只修了另一条路径，这里没动。
    //
    // 正确判据：按 unroutedKey 找得到本次这条。
    const wantKey = unroutedKey(record)
    const onDiskList = readUnrouted()
    const mineOnDisk = onDiskList.some((row) => unroutedKey(row) === wantKey)
    return { count: onDiskList.length, dropped, ok: mineOnDisk }
  } catch {
    return { count: 0, dropped: 0, ok: false }
  }
}

/**
 * 合并两份未路由收件箱（纯函数）：按 `at + subject + reason` 去重，保序，截断到上限。
 *
 * 为什么需要：`writeState` 是「读旧快照 → 合并 → 落盘」，两个实例交替写时，
 * 后写的那个会拿自己那份陈旧 `unrouted` 覆盖掉别人刚写的 —— 事件就消失了。
 * 收件箱是「绝不静默丢弃」的最后一道保障，不能是最后写入者赢。
 */
function mergeUnrouted(a, b) {
  const out = []
  const seen = new Set()
  for (const list of [Array.isArray(a) ? a : [], Array.isArray(b) ? b : []]) {
    for (const row of list) {
      if (!row || typeof row !== 'object') continue
      // key 不能带 `at`：每条新事件时间都不同，带上就永远去不了重。
      // 与 watch.js 的 unroutedKey 同一判据（subject + reason），两处必须一致。
      const key = unroutedKey(row)
      const at = out.findIndex((prev) => unroutedKey(prev) === key)
      if (at < 0) {
        seen.add(key)
        out.push(row)
        continue
      }
      // 同一个 key 出现两次（磁盘一份、内存一份）：保留**累计次数高的那份**。
      // 以前直接 `continue` 保留先到的（磁盘旧快照），于是 seenCount 永远停在 1，
      // 重复噪音看起来"只出现过一次"，掩盖了它其实已经来了 N 次。
      const prev = out[at]
      if ((Number(row.seenCount) || 0) > (Number(prev.seenCount) || 0)) out[at] = row
    }
  }
  // 截断必须**按时间**丢最旧，不能按拼接位置。
  //
  // 原来写的是 `out.slice(out.length - UNROUTED_MAX)` —— 保留拼接顺序的**后段**。
  // 而调用是 mergeUnrouted(disk, state)：盘上在前、调用方快照在后。
  // 于是总长超上限时，被保下来的是**调用方那份可能过期的快照**，盘上更新的事件整批被扔。
  // 双盲 A 组实测：盘上 50 条 NEW + A 的旧快照 50 条 OLD → 回写后 NEW 保留 0/50，
  // 末条变成 OLD49。走真实 HTTP 面板路径同样复现（建守时 precheckRepo 那几秒进的
  // 所有事件全消失）。这与「没命中规则的事件不会静默丢弃」直接冲突。
  if (out.length <= UNROUTED_MAX) return out
  // 稳定排序：时间解析不出来（NaN）的按「更旧」处理 —— 它们本来就该先被丢。
  const stamped = out.map((row, index) => {
    const t = Date.parse(String((row && row.at) || ''))
    return { row, index, t: Number.isFinite(t) ? t : -Infinity }
  })
  stamped.sort((x, y) => (x.t === y.t ? x.index - y.index : x.t - y.t))
  return stamped.slice(stamped.length - UNROUTED_MAX).map((x) => x.row)
}

function readState() {
  let raw
  try {
    raw = readFileSync(stateFile(), 'utf8')
  } catch {
    stateSource = 'new'
    return { watchers: {} }
  }
  try {
    // 先显式迁移，再做兼容归一；未来版本会抛错并落到 .bak，不盲目按旧代码读取。
    const parsed = migrateState(JSON.parse(raw)).state
    for (const [id, value] of Object.entries(parsed.watchers || {})) {
      const entry = migrateV1Watermark(value)
      if (entry.kind === 'pr' || id.startsWith('pr:')) syncPrCommentsProjection(entry)
      normalizePaused(entry); normalizeAckLabel(entry)
      parsed.watchers[id] = entry
    }
    stateSource = 'ok'
    return parsed
  } catch {
    // 主文件坏了：试试备份
    try {
      const backup = migrateState(JSON.parse(readFileSync(stateFile() + '.bak', 'utf8'))).state
      for (const [id, value] of Object.entries(backup.watchers || {})) {
        const entry = migrateV1Watermark(value)
        if (entry.kind === 'pr' || id.startsWith('pr:')) syncPrCommentsProjection(entry)
        normalizePaused(entry); normalizeAckLabel(entry)
        backup.watchers[id] = entry
      }
      stateSource = 'backup'
      // 从备份恢复时**也要**把坏文件留一份。
      //
      // 双盲 A 组 2026-12-04 High：以前只有「备份也坏了」才 rename 出 `.corrupt-*`，
      // 而「从备份恢复」这条更常见的路径直接把坏文件覆盖掉了 ——
      // 于是 watch_doctor 那句「原文件留在 .corrupt-* 里，可人工检查」是空话，
      // 用户想查「为什么坏」时什么都找不到。
      try { renameSync(stateFile(), stateFile() + '.corrupt-' + Date.now()) } catch {}
      // 把备份写回主文件，避免下次还走恢复路径
      try { writeFileSync(stateFile(), JSON.stringify(backup, null, 2)) } catch {}
      return backup
    } catch {
      // 备份也没了/也坏了：把坏文件留个证据，再从空状态开始
      stateSource = 'corrupt'
      try { renameSync(stateFile(), stateFile() + '.corrupt-' + Date.now()) } catch {}
      // 审核 T36 W5：`.corrupt-*` 以前没有数量上限 —— 每次损坏留一份，反复损坏会把目录撑大。
      // 只留最近 3 份（够人排查），更早的删掉。
      try {
        const dir = stateDir()
        const olds = readdirSync(dir)
          .filter((name) => name.startsWith('watchers.json.corrupt-'))
          .sort()
        for (const name of olds.slice(0, Math.max(0, olds.length - 3))) {
          try { unlinkSync(join(dir, name)) } catch { /* 删不掉就留着 */ }
        }
      } catch { /* 目录读不了就算了，不影响主流程 */ }
      return { watchers: {} }
    }
  }
}

// 暂停的守不再轮询，它的 lastError 就不是「现在」的事实了。
// 真机现场：一条停在旧版本暂停的守，重启后仍显示「异常」，红点一直在。
// 依据同 KB paused-means-no-new-facts.md。读取时顺手归一，写盘时自然带走。
// Gitee 的标签名不允许半角冒号（真机 2026-11-05 实测）。0.9.184 之前建的守存的是「主理鱼:已处理」，
// 而 watch_ack 里 `entry.ackLabel ||` 会短路掉新默认值 —— 那些守永远建不出标签，每次都 404。
// 读取时归一，写盘时自然带走（同 normalizePaused 的思路）。
function normalizeAckLabel(entry) {
  if (!entry) return entry
  // issue #11：**没有** ackLabel 的历史守不能在这里补默认值 —— 补了就会把插件配置的
  // `defaultAckLabelGitee` 短路掉（`entry.ackLabel ||` 永远先命中旧默认）。
  // 这里只修「存了一个该平台建不出来的旧标签」，空值留给调用方按配置派生。
  if (typeof entry.ackLabel !== 'string' || !entry.ackLabel.trim()) return entry
  if (isGitee(entry)) {
    if (!isValidGiteeLabel(entry.ackLabel)) entry.ackLabel = suggestGiteeLabel(entry.ackLabel)
  } else if (isGitlab(entry)) {
    // GitLab 允许冒号，但 `add_labels` 是逗号分隔列表：带逗号的旧标签永远加不上。
    if (!isValidGitlabLabel(entry.ackLabel)) entry.ackLabel = suggestGitlabLabel(entry.ackLabel)
  }
  return entry
}

/**
 * 这条守是不是启用着。
 *
 * `watchers.json` 是**人也会手改**的文件（真机踩过：`enabled: "false"` 字符串让守照常轮询）。
 * 所以不能只判 `=== false`：字符串 "false"、数字 0、"0" 都算暂停，缺省才算启用。
 */
function isEnabled(entry) {
  return isWatcherEnabled(entry)
}

function normalizePaused(entry) {
  if (!entry || isEnabled(entry)) return entry
  if (entry.lastError || entry.lastErrorAt || entry.consecutiveFailures) {
    entry.lastError = null
    entry.lastErrorAt = null
    entry.consecutiveFailures = 0
    entry.needsReauth = false
  }
  return entry
}
/**
 * 合并同一个 watcher 的两份记录：**水位只许前进**。
 *
 * 真机事故（0.9.194 审核 M2）：`watch_ack` 把 `seen[42]` 推到 05:00，
 * 但并发的那次 tick 手里是 04:59 的快照，收尾整份覆盖 → 水位后退 →
 * 180 秒冷却期一过，同一条又被算成「新动态」再叫醒一次。
 */
function mergeWatermark(diskEntry, memEntry) {
  if (!diskEntry) return migrateV1Watermark(memEntry)
  if (!memEntry) return migrateV1Watermark(diskEntry)
  const out = { ...diskEntry, ...memEntry }
  const seen = { ...(diskEntry.seen || {}) }
  for (const [key, at] of Object.entries(memEntry.seen || {})) {
    if (!seen[key] || Date.parse(at) >= Date.parse(seen[key])) seen[key] = at
  }
  out.seen = seen
  if (diskEntry.lastPoll && (!out.lastPoll || Date.parse(diskEntry.lastPoll) > Date.parse(out.lastPoll))) out.lastPoll = diskEntry.lastPoll
  const v2 = mergeWatermarkStates(migrateV1Watermark(diskEntry), migrateV1Watermark(memEntry))
  out.watermarkVersion = v2.watermarkVersion
  out.round = v2.round
  out.obs = v2.obs
  return out
}

// KB: concurrent-isolation.md —— 跨进程写锁必须覆盖完整 read-merge-rename。
/**
 * 本进程这次的锁标识：用于释放时确认「这把锁还是我的」。
 * 每次获取锁都换新值，避免两次获取共用同一个 token 造成误删。
 */
let LOCK_TOKEN = ''

function acquireStateWriteLock() {
  const path = stateFile() + '.lock'
  // 崩溃残留的锁要**立刻**回收，不能先空转满整轮再回收。
  //
  // 双盲 A 组实测：进程被 kill / OOM / 断电留下锁文件后，60 秒内每一次 writeState
  // 都要走满 600 次重试 —— 单次 hub_route 阻塞 **35.6 秒**，期间 10ms 心跳应触发
  // 3560 次、实际 0 次（事件循环完全冻结，整个宿主所有会话停摆）。
  // 而且锁一旦超过 60 秒本来就要回收，先等再收纯属白等。
  const STALE_MS = 60000
  // 锁里的 token 形如 `<pid>:<ts>:<rand>`，把 pid 解析出来做**存活检测**。
  //
  // 为什么不能只看 mtime（双盲 C 组指出的真实缺口）：
  // 进程刚崩溃就重启时，锁的 mtime 就是崩溃时刻 —— 必然 < 60 秒。
  // 于是「最常见的场景」（崩溃后立刻重启）反而要白等满 60 秒才回收，
  // 实测单次写入阻塞 35624ms（2.0.70 收紧预算后降到 3002ms，但根子没解决）。
  //
  // 本仓 scripts/gate-lock.mjs 早就是「pid 存活 + maxAge」双判据，状态锁没照做 ——
  // 同一个仓库两套判据不一致。这里补齐。
  //
  // pid 会被复用，所以**两个判据都要**：pid 活着但仍看 maxAge 兜底（gate-lock 的注释
  // 记过 2026-11-05 的真机事故：一次被 timeout 杀掉的进程留下锁，下一个对着复用 pid 白等 180 秒）。
  const ownerPid = () => {
    try {
      const raw = readFileSync(path, 'utf8')
      const n = Number(String(raw).split(':')[0])
      return Number.isInteger(n) && n > 0 ? n : null
    } catch { return null }
  }
  const pidAlive = (pid) => {
    if (!pid) return false
    if (pid === process.pid) return true
    try { process.kill(pid, 0); return true } catch (e) {
      // EPERM = 进程在但没权限（视为活着，不能抢）；ESRCH = 真没了
      return e && e.code === 'EPERM'
    }
  }
  const isStale = () => {
    let age = null
    try { age = Date.now() - statSync(path).mtimeMs } catch { return false }
    if (age > STALE_MS) return true
    // 未超龄，但持有者进程已经不在了 —— 那就是崩溃残留，立刻可回收。
    // 只对「token 里能解析出 pid」的锁这么做，老格式（无 pid）仍按 mtime 判，行为不变。
    const pid = ownerPid()
    if (pid && !pidAlive(pid)) return true
    return false
  }
  // 先看一眼：已经过期的锁直接清掉，省掉整轮空转。
  if (isStale()) { try { unlinkSync(path) } catch { /* 别人刚收走 */ } }
  LOCK_TOKEN = process.pid + ':' + Date.now() + ':' + Math.random().toString(36).slice(2, 10)
  // 重试**总预算**要有上限，不能光看次数。
  //
  // 600 次 × 每次最多 50ms ≈ 30 秒 —— 实测活锁（别人的新鲜锁一直占着）时
  // 单次写入阻塞 35.6 秒，期间整个宿主事件循环完全冻结。
  // 而且这段时间里本来就**不可能**成功：锁是别人的、又没过期，等到天荒地老也一样。
  //
  // 改成 3 秒预算：正常竞争（毫秒级）完全够用，真拿不到就快速失败，
  // 由 writeState 的 catch 把 `state write lock timed out` 记进 writeError，
  // 让上层能看见「这次没写成功」而不是傻等半分钟。
  const LOCK_BUDGET_MS = 3000
  const deadline = Date.now() + LOCK_BUDGET_MS
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (attempt > 0 && Date.now() > deadline) break
    try {
      const fd = openSync(path, 'wx')
      // 锁里写上自己的 token：释放时要确认「这把锁还是我的」。
      // 双盲 A 组实测：原来 finally 里 unlinkSync(stateFile() + '.lock') 是**按路径盲删** ——
      // 本进程的锁被当成过期回收后，别的进程新建的锁会被这次调用一并删掉，
      // 于是两把锁同时失效，临界区重叠。
      try { writeFileSync(path, LOCK_TOKEN) } catch { /* 写不进也不影响持有，只是释放时不删 */ }
      return fd
    } catch (error) {
      // Windows create-new 竞争会返回 EPERM；锁文件也可能在查询前被另一方删除。
      // 有界重试避免 TOCTOU；持续 ACL 错误最终以 writeError 暴露，不伪装成功。
      const contended = error && (error.code === 'EEXIST' || error.code === 'EPERM')
      if (!contended) throw error
      // 进程崩溃可能留下锁文件；超过 60 秒才允许回收，活锁不能被抢。
      if (isStale()) { try { unlinkSync(path); continue } catch { /* 下一轮重试 */ } }
      // 单次等待也收到 20ms 以内：预算只有 3 秒，睡太久会让「已超时」的判断滞后。
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(20, 5 + attempt))
    }
  }
  throw new Error('state write lock timed out')
}

const MODULAR_STATE_KEYS = Object.freeze(['tickets', 'subscriptions', 'assignments', 'outbox', 'draft', 'promptConfig', 'locale', 'executorPaused'])

function buildModularProjection(state, ctx = {}) {
  const tickets = state.tickets
  const subscriptions = state.subscriptions && state.subscriptions.subscriptions !== undefined
    ? state.subscriptions.subscriptions
    : state.subscriptions
  const assignments = state.assignments
  const outbox = state.outbox && Array.isArray(state.outbox.outbox) ? state.outbox.outbox : state.outbox
  const workerActive = Object.values(assignments || {}).some((assignment) => assignment && String(assignment.sessionId || '').startsWith('worker-') && assignment.status !== 'ended')
  const workerUnavailable = workerActive && !optionalService(ctx, 'sessionController')
  const health = []
  if (lastWriteError) health.push({ name: 'state', state: 'error', detail: lastWriteError.message || null })
  if (workerActive || Object.keys(tickets || {}).length > 0) {
    health.push({ name: 'executor', state: workerUnavailable ? 'paused' : 'ready', detail: workerUnavailable ? 'sessionController unavailable for worker' : workerActive ? 'worker' : 'inline' })
  }
  // 陈旧 Ticket 扫描（取经客服工单 SLA，文档 A2 项）。
  // **零代价**：纯函数、由已有投影顺带算一次，不新增定时器也不新增 I/O。
  // 没有它的话，卡在 running 的 Ticket 和正在跑的看起来完全一样，
  // 用户只能靠「怎么还没动静」的直觉去翻面板。
  const staleTickets = scanStaleTickets(tickets, Date.now())
  return {
    // 空数组也返回，让面板能区分「扫过且没有」与「没扫」
    staleTickets,
    records: projectRecords({ tickets, subscriptions, assignments, outbox }),
    execution: projectExecution({ tickets, subscriptions, assignments, outbox, health, paused: state.executorPaused === true || workerUnavailable }),
    deployment: projectDeployment({ health, stateDir: stateDir(), problem: lastWriteError }),
    draft: state.draft || null,
    actions: true,
    locale: state.locale === 'en' ? 'en' : 'zh',
  }
}

function requestSessionScope(req, body = {}) {
  const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
  const querySession = String(url.searchParams.get('sessionId') || '').trim()
  const bodySession = String(body && body.sessionId || '').trim()
  if (querySession && bodySession && querySession !== bodySession) {
    return { error: 'query and body sessionId must match' }
  }
  const scope = String(url.searchParams.get('scope') || body && body.scope || '').trim()
  if (scope && scope !== 'global') return { error: 'scope must be global when supplied' }
  const sessionId = bodySession || querySession
  if (scope === 'global' && sessionId) return { error: 'scope=global cannot be combined with sessionId' }
  return {
    sessionId,
    explicitGlobal: scope === 'global',
    // 无 sessionId 是旧全局面板的兼容入口；只有显式 scope=global 才回显会话 goal/草稿。
    legacyGlobal: !sessionId && scope !== 'global',
  }
}

function directSessionId(value) {
  const text = String(value || '').trim()
  return text && !text.startsWith('worker-') ? text : ''
}

function ticketSessionIds(state, ticket) {
  const ids = new Set()
  const directOwner = directSessionId(ticket && ticket.ownerSessionId)
  if (directOwner) return new Set([directOwner])
  const assignment = ticket && state.assignments && state.assignments[ticket.assignmentId]
  const assignmentSession = directSessionId(assignment && assignment.sessionId)
  if (assignmentSession) return new Set([assignmentSession])
  const subscriptions = state.subscriptions && state.subscriptions.subscriptions !== undefined
    ? state.subscriptions.subscriptions
    : state.subscriptions
  for (const row of Object.values(subscriptions || {})) {
    if (!row || row.ticketId !== ticket.id || row.active !== true) continue
    const sessionId = directSessionId(row.sessionId)
    if (sessionId) ids.add(sessionId)
  }
  if (ids.size > 0) return ids

  const workerOwned = String(ticket && ticket.ownerSessionId || '').startsWith('worker-')
    || String(assignment && assignment.sessionId || '').startsWith('worker-')
    || Object.values(subscriptions || {}).some((row) => row && row.ticketId === ticket.id
      && String(row.sessionId || '').startsWith('worker-'))
  if (!workerOwned) return ids
  // worker Ticket 的 owner 是 worker-*；项目会话只能由唯一匹配的 worker watcher 反推。
  // 同仓库若有多会话 worker 守，旧数据没有足够归属证据，必须 fail closed。
  const threadKey = String(ticket && ticket.threadKey || '')
  const separator = threadKey.lastIndexOf('#')
  const threadPrefix = separator > 0 ? threadKey.slice(0, separator) : ''
  for (const watcher of Object.values(state.watchers || {})) {
    if (!watcher || watcher.executionMode !== 'worker') continue
    const prefix = providerKind(watcher.provider) + ':' + repoRefOf(watcher)
    const sessionId = directSessionId(watcher.sessionId)
    if (threadPrefix && prefix === threadPrefix && sessionId) ids.add(sessionId)
  }
  return ids
}

function ticketBelongsToSession(state, ticket, sessionId) {
  if (!ticket || !sessionId) return false
  const owners = ticketSessionIds(state, ticket)
  return owners.size === 1 && owners.has(sessionId)
}

function modularOutboxRows(state) {
  return Array.isArray(state.outbox) ? state.outbox
    : state.outbox && Array.isArray(state.outbox.outbox) ? state.outbox.outbox : []
}

function outboxBelongsToSession(state, message, sessionId) {
  if (!message || !sessionId) return false
  const ticket = state.tickets && state.tickets[message.ticketId]
  if (ticket) return ticketBelongsToSession(state, ticket, sessionId)
  const watcherId = String(message.channel && message.channel.watcherId || '')
  const watcher = watcherId && state.watchers && state.watchers[watcherId]
  if (watcher) return watcher.sessionId === sessionId
  return false
}

function scopeModularStateToSession(state, sessionId) {
  const tickets = Object.fromEntries(Object.entries(state.tickets || {})
    .filter(([, ticket]) => ticketBelongsToSession(state, ticket, sessionId)))
  const ticketIds = new Set(Object.keys(tickets))
  const subscriptionRows = state.subscriptions && state.subscriptions.subscriptions !== undefined
    ? state.subscriptions.subscriptions
    : state.subscriptions
  const subscriptions = Object.fromEntries(Object.entries(subscriptionRows || {})
    .filter(([, row]) => row && ticketIds.has(row.ticketId)))
  const assignments = Object.fromEntries(Object.entries(state.assignments || {})
    .filter(([, row]) => row && ticketIds.has(row.ticketId)))
  const outbox = modularOutboxRows(state).filter((message) => outboxBelongsToSession(state, message, sessionId))
  const draftTicketId = String(state.draft && (state.draft.ticketId
    || state.draft.value && state.draft.value.ticketId
    || state.draft.base && state.draft.base.ticketId) || '')
  return {
    ...state,
    tickets,
    subscriptions: state.subscriptions && state.subscriptions.subscriptions !== undefined
      ? { ...state.subscriptions, subscriptions }
      : subscriptions,
    assignments,
    outbox: state.outbox && !Array.isArray(state.outbox) && Array.isArray(state.outbox.outbox)
      ? { ...state.outbox, outbox }
      : outbox,
    draft: draftTicketId && ticketIds.has(draftTicketId) ? state.draft : null,
  }
}

function modularVersionOf(state) {
  return Number.isSafeInteger(state && state.modularVersion) && state.modularVersion >= 0 ? state.modularVersion : 0
}

async function mutateRuntime(mutator, attempts = 4) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const current = readState()
    const result = await mutator(current)
    const next = result && result.state ? result.state : result
    const written = commitModularState(modularVersionOf(current), () => next)
    if (!written.writeError) return result && result.state ? { ...result, state: written } : written
    // CAS 冲突可重试；其它写盘失败（EPERM / ENOSPC / EISDIR…）重试也没用。
    //
    // 双盲 A 组 2026-12-04 High：这里以前**直接抛异常**，于是 watch_ack 在写盘失败时
    // 抛出 OUTBOX_MODULAR_COMMIT_FAILED，而其余 7 个写工具都返回 {ok:false, error}。
    // 同一类故障，两种对外形态 —— 调用方拿不到可读建议，只有一个栈。
    // 改成：把失败当结果返回，让每个调用方按自己的口径如实上报（和 writeState 一致）。
    if (!/CAS conflict|MODULAR_CAS_CONFLICT/i.test(written.writeError.message)) return written
  }
  throw new Error('modular state CAS retries exhausted')
}

async function recordRuntimeDelivery(entry, item, ctx = null) {
  const threadKey = threadKeyOf(entry, item.number)
  const mode = entry.executionMode === 'worker' ? 'worker' : 'inline'
  const workdir = entry.workdir || process.cwd()
  const event = {
    threadKey,
    id: String(item.cursor || item.updated_at || item.key || `${threadKey}:initial`),
    type: item.lastComment ? 'comment' : 'update',
    actor: !item.lastComment ? 'system'
      : item.lastComment.self || /\[bot\]$|^bot$|(?:^|[-_])bot$/i.test(String(item.lastComment.login || '')) ? 'agent'
        : 'human',
    body: String(item.lastComment && item.lastComment.text || item.title || ''),
    at: new Date().toISOString(),
  }
  return mutateRuntime(async (state) => {
    const routed = await routeRuntimeEvent(state, event, {
      mode, sessionId: entry.sessionId, workdir, deferExecution: true,
      executor: optionalService(ctx, 'sessionController') ? createDshExecutor(ctx) : undefined,
    })
    if (routed.disposition === 'eval' && !routed.ticket) {
      const ensured = ensureTicket(routed.state, {
        threadKey, sessionId: entry.sessionId, workdir, mode,
        at: event.at, eventId: event.id,
      })
      return { ...ensured, disposition: 'deliver' }
    }
    return routed
  })
}

async function completeRuntimeForAck(ctx, entry, number, eventId) {
  const ticketId = `ticket:${providerKind(entry.provider)}:${repoRefOf(entry)}#${number}`
  return mutateRuntime(async (state) => {
    if (!state.tickets || !state.tickets[ticketId]) return { state }
    return completeRuntimeTicket(state, ticketId, {
      mode: entry.executionMode === 'worker' ? 'worker' : 'inline',
      executor: entry.executionMode === 'worker' ? createDshExecutor(ctx) : undefined,
      reason: 'completed', eventId, at: new Date().toISOString(),
    })
  })
}

async function sendRuntimeOutboxMessage(ctx, message, providers = []) {
  const channel = message.channel || {}
  if (channel.type === 'worker') {
    const receipt = await startRuntimeAssignment(await readState(), {
      ticketId: message.ticketId,
      executor: createDshExecutor(ctx),
      prompt: message.body,
      messageId: message.id,
    })
    return { ok: true, receipt }
  }
  if (channel.type !== 'ack') return { ok: false, error: 'unknown outbox channel: ' + String(channel.type) }
  const state = readState()
  const entry = state.watchers && (state.watchers[channel.watcherId] || Object.values(state.watchers).find((watcher) => watcher && watcher.repo === channel.repo))
  if (!entry) return { ok: false, error: 'watcher not found for outbox ack: ' + String(channel.repo) }
  if (channel.watcherCreatedAt && entry.createdAt && channel.watcherCreatedAt !== entry.createdAt) {
    return { ok: false, error: 'watcher generation changed for outbox ack: ' + String(channel.repo) }
  }
  const sources = createSourceRegistry([
    createGithubProvider({ run, env: ghEnv() }),
    createGiteeProvider({ token: String(readSecrets().giteeToken || '') }),
    // GitLab 的令牌按 host 存，所以 provider 必须拿条目自己的 host 构造；
    // registry 里同名只放一个，条目来自哪台实例由 entry.host 决定。
    createGitlabProvider({ host: gitlabHostOf(entry), token: gitlabTokenFor(gitlabHostOf(entry)) }),
    // 第四家：HikLink 消息源。条目就是消息（seqId 当编号），ack 的语义是回一句话。
    createHiklinkProvider({ tokenSource: hiklinkTokenSource() }),
    ...providers,
  ])
  const provider = sources.get(providerKind(entry.provider), 'ack')
  let alreadySent = false
  if (channel.comment && !isHiklink(entry)) {
    const marker = await findOutboxComment(entry, channel.number, channel.kind, message.id)
    if (!marker.ok) return { ok: false, stage: 'comment', error: marker.error }
    alreadySent = marker.found
  }
  const ack = await provider.acknowledge({
    repo: channel.repo, number: channel.number, label: channel.label, kind: channel.kind,
    // HikLink 没有评论可回读，跳过幂等标记（上面已经跳过了探针）——
    // 把 `<!-- dsh-outbox:… -->` 塞进发给真人的消息里只会让人莫名其妙。
    note: channel.comment && !alreadySent
      ? (isHiklink(entry) ? message.body : withOutboxMarker(message.body, message.id))
      : '',
  })
  return { ...ack, alreadySent }
}

const RUNTIME_OUTBOX_HOSTS_KEY = Symbol.for('dsh-session-superagent.modularOutboxHosts')
const runtimeOutboxHosts = (globalThis[RUNTIME_OUTBOX_HOSTS_KEY] ||= new Map())

function runtimeOutbox(ctx, providers = []) {
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
    return createModularOutboxHost({
      readState: async () => readState(), commitModularState,
      send: (message) => sendRuntimeOutboxMessage(ctx, message, providers),
    })
  }
  const key = stateFile()
  let slot = runtimeOutboxHosts.get(key)
  if (!slot) {
    slot = { ctx, providers, host: null }
    slot.host = createModularOutboxHost({
      readState: async () => readState(), commitModularState,
      send: (message) => sendRuntimeOutboxMessage(slot.ctx, message, slot.providers),
    })
    runtimeOutboxHosts.set(key, slot)
  }
  // 热重载会换 ctx 与模块实例，但同一 stateFile 的 flush/recover 世代必须共享。
  slot.ctx = ctx
  slot.providers = providers
  return slot.host
}

function workerOutbox(ctx) {
  return runtimeOutbox(ctx)
}

async function deliverWorkerItem(ctx, entry, item, prompt) {
  const runtime = await recordRuntimeDelivery(entry, item, ctx)
  const ticket = runtime.ticket
  if (!ticket || ticket.status === 'ended') return { ok: false, key: String(item.key || item.number), error: runtime.reason || 'ticket ended' }
  const id = 'worker:' + createHash('sha1').update(JSON.stringify([ticket.id, item.updated_at || '', item.body || ''])).digest('hex').slice(0, 24)
  const host = workerOutbox(ctx)
  await host.enqueue({
    id, ticketId: ticket.id,
    channel: { type: 'worker', repo: entry.repo, number: String(item.number) },
    body: String(prompt || ''),
  })
  if (readState().executorPaused === true) return { ok: true, status: 'queued', paused: true, state: await host.read() }
  const report = await host.flush({ ticketId: ticket.id, limit: 4 })
  const current = report.results.find((result) => result.id === id)
  const persisted = await host.read()
  const messages = Array.isArray(persisted.outbox) ? persisted.outbox : persisted.outbox && persisted.outbox.outbox || []
  const stored = messages.find((message) => message.id === id)
  const ok = current && current.status === 'sent' || stored && stored.status === 'sent'
  return {
    ok: Boolean(ok), key: String(item.key || item.number), ticketId: ticket.id,
    status: current && current.status || stored && stored.status || 'unknown',
    error: current && current.error || (!ok ? 'worker delivery not settled' : null),
  }
}

/**
 * 把正文里的图片下到本地，返回要并进唤醒文本的行（issue / PR 共用）。
 *
 * 背景：唤醒消息是纯文本，模型看不到 issue / 评论里贴的截图（真机实测：只贴截图的
 * issue，处理会话只能回「拿不到图片内容」）。宿主自带 `read_image`（参数 `file_path`，
 * 读本地 PNG/JPEG/WebP/GIF），所以服务端先把图存成**本地绝对路径**，唤醒文本里点名
 * 用 read_image 读 —— 提取 / 白名单 / 下载的全部规则都在 lib/images.js（可离线测）。
 *
 * 三条边界：
 * 1. **只覆盖 GitHub**：白名单就是 GitHub 的图片域（私有附件 / camo / user-images /
 *    附件 302 的 S3）。Gitee 的附件域不在名单里，硬下只会得到一屏「不在白名单」噪音。
 * 2. **只降级、不阻断**：位置在唤醒前、`collectImageLines` 内部吞掉所有异常 ——
 *    下不动图，唤醒照发（图片是附加信息，不是前提）。
 * 3. **离线开关下不发真实请求**：与 `gh` 的 offlineGhReply 同一条纪律；单测要覆盖下载
 *    路径时注入 `deps.fetchImpl`（显式注入视为「测试已接管取图」）。
 *
 * @returns {Promise<string[]>} 0~2 行中文说明（wake 文本用；成功时是路径行 + 安全边界行）
 */
async function collectImageLines({ repo, kind, number, texts, urls: extraUrls, provider, token, fetchImpl, label }) {
  // 图片白名单只有 GitHub 的附件域：Gitee / GitLab 的附件域不在名单里，硬下只会得到噪音。
  if (provider !== 'github' && provider !== undefined) return []
  const urls = []
  const add = (url) => { if (url && !urls.includes(url)) urls.push(String(url)) }
  for (const text of Array.isArray(texts) ? texts : []) {
    for (const url of extractImageUrls(text)) add(url)
  }
  // issue 的「最后评论」正文不在唤醒文本里（只显示 login/at），图片 URL 由
  // gh-format 的 parseLastComment 提前提取好传进来 —— 否则正文纯文字、截图在评论里
  // 的 issue 永远读不到图。
  for (const url of Array.isArray(extraUrls) ? extraUrls : []) add(url)
  if (urls.length === 0) return []
  const injected = typeof fetchImpl === 'function'
  if (!injected && isOfflineMode()) return ['【图片】' + label + ' 有图片，但当前是离线模式，没有下载（联网后重新唤醒即可）']
  try {
    const result = await downloadImages({
      urls,
      dir: imageDirFor(stateDir(), repo, kind, number),
      token: String(token || ''),
      fetchImpl: injected ? fetchImpl : undefined,
      maxCount: DEFAULT_IMAGE_LIMITS.maxCount,
      // 整批预算：一条 issue / PR 的图最多占 45 秒墙钟，别让轮询被图片拖住（审计：最坏 40s/条）
      deadlineMs: DEFAULT_IMAGE_LIMITS.deadlineMs,
    })
    return imageNoteLines({ label, files: result.files, failures: result.failures })
  } catch (error) {
    // 图片段自己炸了也不能把整条唤醒带走（目录不可写 / fetch 不可用都走这里）。
    //
    // 但**不能一律静默 `return []`**（PR #76 对抗审计打穿点）：`budgetInt` 对
    // 预算参数缺失/非法会抛 `TypeError`——那是**编程错误**，不是环境问题。以前
    // 这里吞成 `[]`，于是「预算参数漏了」在生产表现为「这条 issue 完全没有图片提示」，
    // 用户以为本来没图，比原来的「每张图都失败（下载超时）」**更难发现**——
    // 修复把显眼失败降级成隐形消失，是回归性退步。
    // 现在分两类：编程错误要**响亮降级**（写进唤醒文本，客户/日志能看见），
    // 环境错误（目录不可写等）仍旧安静跳过（那确实不该打断唤醒）。
    if (error instanceof TypeError) {
      return ['【图片】' + label + ' 的图片处理内部错误（这是程序缺陷，请反馈）：' + shortErrText(error)]
    }
    return []
  }
}

/** 一行可读的错误摘要（唤醒文本里用，不超过 120 字）。 */
function shortErrText(error) {
  const text = String((error && error.message) || error || '').replace(/\s+/g, ' ').trim()
  return [...text].slice(0, 120).join('') || '未知错误'
}

/** 每条 issue 的图片行；按 listed 的顺序取，失败的那条没有行。 */
async function collectIssueImageLines(entry, listed, deps = {}) {
  const token = String(readSecrets().token || '')
  const pairs = await Promise.all(listed.map(async (item) => [
    String(item.number),
    await collectImageLines({
      repo: entry.repo,
      kind: 'issue',
      number: item.number,
      texts: [item.body],
      urls: item.lastComment && Array.isArray(item.lastComment.images) ? item.lastComment.images : [],
      provider: providerKind(entry.provider),
      // 图片下载只支持 GitHub（collectImageLines 对 Gitee/GitLab 直接返回空）。
      // 这里也不把 GitHub token 传进非 GitHub 调用，避免以后新增分支时误用。
      token: isGithub(entry) ? token : '',
      fetchImpl: deps.fetchImpl,
      label: '#' + item.number,
    }),
  ]))
  const map = new Map()
  for (const [key, lines] of pairs) if (lines.length > 0) map.set(key, lines)
  return map
}

async function deliverWorkerBatch(ctx, entry, listed, promptForItem) {
  const results = []
  for (const item of listed) {
    try {
      results.push(await deliverWorkerItem(ctx, entry, item, promptForItem(item)))
    } catch (error) {
      results.push({ ok: false, key: String(item.key || item.number), error: String(error && error.message || error) })
    }
  }
  const deliveredItems = listed.filter((item, index) => results[index] && results[index].ok)
  const firstError = results.find((result) => !result.ok)
  return {
    ok: deliveredItems.length > 0,
    results,
    deliveredItems,
    reason: firstError && firstError.error || null,
  }
}

/**
 * 可选服务读取器（Cordis 安全）。
 *
 * Cordis 的 Context 是代理：**未在 `inject` 里声明的服务，直接读属性会抛**
 * `cannot get property "X" without inject`。`ctx.get(name)` 才是可选服务入口。
 *
 * 为什么需要它（2026-12-08 真机）：本插件 `inject = ['tools','agents','webServer']`，
 * 而 Ticket 登记到处读 `ctx.sessionController` →
 *   `Ticket 登记失败（唤醒已送达）：cannot get property "sessionController" without inject`
 * 唤醒其实已经发出去了，却因为这一句读属性被记成「异常 / 轮询停了」。
 * 这类服务全部是**可选**的（宿主没提供就退回 inline），所以必须走 `ctx.get()`。
 */
function optionalService(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const service = ctx.get(name)
      if (service) return service
    }
  } catch {}
  // 测试与普通对象宿主仍允许直接挂属性；Cordis 代理抛错时按未提供处理。
  try { return ctx && ctx[name] } catch { return undefined }
}

async function filterAdmissionBatch(ctx, items, deps = {}) {
  const gate = deps.admissionGate || optionalService(ctx, 'admissionGate') || (() => 'accept')
  const assessment = deps.admissionAssessment || optionalService(ctx, 'admissionAssessment') || (() => 'accept')
  const accepted = []
  for (const item of items) {
    const result = await evaluateAdmission({ candidate: item, gate, assessment })
    if (result.disposition === 'accept') accepted.push(item)
  }
  return accepted
}

function commitModularState(expectedVersion, mutate) {
  if (typeof mutate !== 'function') throw new TypeError('modular state mutator is required')
  return writeState(readState(), { expectedModularVersion: expectedVersion, modularMutator: mutate })
}

function writeState(state, options = {}) {
  let lockFd = null
  let tmpPath = ''
  try {
    mkdirSync(stateDir(), { recursive: true })
    // 单写者锁覆盖整个 read-merge-rename：round 的读取与递增顺序由锁决定，
    // 不是两个实例各自拿旧快照后靠时钟猜谁新。
    lockFd = acquireStateWriteLock()
    // 合并写：调用方手里的 state 可能是很久以前读的快照（宿主重载、两个实例交替写），
    // 直接整份覆盖会把别人刚建的 watcher 抹掉 —— 真机上丢过两条（一条是用户的）。
    // 规则：盘上有、内存里没有的条目一律保留；只有墓碑里的 id 才允许消失。
    const disk = readState()
    const tombstones = { ...(disk.deleted || {}), ...(state.deleted || {}) }
    // 只有显式的 watch_start 才能解除墓碑（用户要求重建同 id 的守）。
    // 普通旧快照写入没有这个选项，仍然不能绕过墓碑把已删守复活。
    for (const id of (Array.isArray(options.revive) ? options.revive : [])) delete tombstones[id]
    const merged = { ...disk, ...state }
    // 模块化状态不走旧快照覆盖：普通 watcher 写入保留盘上最新值；只有锁内
    // CAS mutator 可以修改 Ticket/Outbox 等字段。
    for (const key of MODULAR_STATE_KEYS) {
      if (disk[key] !== undefined) merged[key] = disk[key]
      else if (!options.modularMutator) delete merged[key]
    }
    // 未路由收件箱：**按内容并集**，不是旧快照覆盖。
    // `{...disk, ...state}` 会让一个读到旧快照的实例把别人刚写进去的事件抹掉 ——
    // 4 进程各写 20 条（上限 50）实测只剩 24 条，丢了 26 条（2026-12-02 双盲 A 组 + Lead 复现）。
    // 这里按 `at+subject+reason` 去重合并，再按 pushUnrouted 的规则截断到上限。
    if (typeof options.unroutedMutator === 'function') {
      // 锁内变更：拿到 disk（锁保护下的最新值）之后才计算新列表。
      // 清理（drop/clear）必须走这条路 —— 用入口读到的旧快照算出新列表再整体替换，
      // 会把「读快照之后、写回之前」别人写进来的事件整条抹掉（双盲 B 组 Blocker，本机已复现：
      // 旧快照 drop 之后 CONCURRENT 那条消失）。
      const base = Array.isArray(disk.unrouted) ? disk.unrouted : []
      const changed = options.unroutedMutator(base)
      merged.unrouted = Array.isArray(changed) ? changed.slice() : base.slice()
    } else if (Array.isArray(disk.unrouted) || Array.isArray(state.unrouted)) {
      // 清理（hub_inbox 的 drop / clear）必须是**权威删除**，不能被并集合回来 ——
      // 否则「清空」写完盘上还是原来那些，用户点了没反应。
      // 只有显式传 `options.unroutedReplace` 才走替换；其余路径仍按并集，
      // 防止陈旧快照把别人刚写的事件抹掉（那是另一个方向的问题）。
      merged.unrouted = options.unroutedReplace === true
        ? (Array.isArray(state.unrouted) ? state.unrouted.slice() : [])
        : mergeUnrouted(disk.unrouted, state.unrouted)
    }
    if (disk.modularVersion !== undefined) merged.modularVersion = disk.modularVersion
    else if (!options.modularMutator) delete merged.modularVersion
    if (options.modularMutator) {
      const expected = options.expectedModularVersion
      if (!Number.isSafeInteger(expected) || expected < 0 || modularVersionOf(disk) !== expected) {
        const error = new Error(`modular state CAS conflict: expected ${String(expected)}, actual ${modularVersionOf(disk)}`)
        error.code = 'MODULAR_CAS_CONFLICT'
        throw error
      }
      const next = options.modularMutator(disk)
      if (!next || typeof next !== 'object') throw new TypeError('modular state mutator must return an object')
      for (const key of MODULAR_STATE_KEYS) {
        if (Object.hasOwn(next, key)) merged[key] = next[key]
      }
      merged.modularVersion = expected + 1
    }
    merged.watchers = { ...(disk.watchers || {}) }
    for (const [id, watcher] of Object.entries(state.watchers || {})) {
      merged.watchers[id] = mergeWatermark(merged.watchers[id], watcher)
    }
    const now = Date.now()
    for (const [id, at] of Object.entries(tombstones)) {
      delete merged.watchers[id]
      // 墓碑留 7 天足够覆盖任何迟到写入
      if (now - Date.parse(at) > 7 * 24 * 3600 * 1000) delete tombstones[id]
    }
    if (Object.keys(tombstones).length > 0) merged.deleted = tombstones
    else delete merged.deleted

    merged.schemaVersion = CURRENT_STATE_SCHEMA
    // **先剔掉 writeError 再序列化**（双盲 A 组实测）：
    // 原来顺序反了 —— `merged` 里如果带着上一次失败留下的 `writeError`，
    // 它会先被 JSON.stringify 写进盘，然后才 `delete merged.writeError`。
    // 于是这个错误**永久粘在状态文件里**出不来（注入后连续 3 次正常读写都在），
    // 而 /state 的 health 又读不到它 —— 状态文件被污染但面板显示一切正常。
    // `writeError` 只在内存里表示「上一次写失败了」，不该成为持久状态的一部分。
    delete merged.writeError
    const text = JSON.stringify(merged, null, 1)
    // 原子写：写一半崩掉不该把全部 watcher 清空。
    //
    // **临时文件名必须唯一**（2026-12-04 实测丢数据）：原来固定叫 watchers.json.tmp，
    // 多进程并发时它们写的是**同一个文件** —— A 写完准备 rename 的瞬间，B 又把它覆盖/截断，
    // 于是 A rename 出去的内容可能缺一段，那条事件就静默消失了。
    // 表现是「4 进程各写 10 条，偶尔只剩 39 条」，单独跑几十轮都看不到。
    // 用 pid + 随机后缀，每个进程只碰自己的临时文件；锁仍然保证同一时刻只有一个在 rename。
    // 写失败要清掉自己的临时文件（双盲 A 组实测：写 20 次失败留下 21 个 .tmp，
    // 状态目录会一天一天涨）。变量挂在 try 外面，catch 里才能删。
    tmpPath = stateFile() + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp'
    writeFileSync(tmpPath, text)
    // 覆盖前先把「当前这份好的」留成备份：主文件将来被写坏（断电、磁盘满、手改），
    // readState 还能退回来，而不是把客户所有守当成空状态。
    try {
      const current = readFileSync(stateFile(), 'utf8')
      JSON.parse(current) // 只有当前文件是好的才备份，别把坏文件备份成"好版本"
      writeFileSync(stateFile() + '.bak', current)
    } catch {}
    try {
      renameSync(tmpPath, stateFile())
      tmpPath = ''
    } catch {
      // rename 失败、兜底直写成功时，**临时文件仍要清掉** ——
      // 双盲 C 组实测：这条路径会永久留下 watchers.json.<pid>.<rand>.tmp，
      // 而写盘结果报成功（writeError: null），没人会去清。
      writeFileSync(stateFile(), text)
      try { unlinkSync(tmpPath) } catch { /* 已经不在了 */ }
      tmpPath = ''
    }
    // 第一次写入时盘上还没有好文件，`.bak` 会是空的 —— 那就等于没有备份。
    // 主文件一坏（断电/手改/磁盘满）就会丢掉全部守。所以这里补一份引导备份。
    if (!existsSync(stateFile() + '.bak')) {
      try { writeFileSync(stateFile() + '.bak', text) } catch {}
    }
    lastWriteError = null
    // writeError 已在序列化前剔除，这里不用再删（留注释免得以后有人加回来）。
    return merged
  } catch (error) {
    // 先清掉自己这次没成功 rename 出去的临时文件，不留给用户去猜。
    if (tmpPath) { try { unlinkSync(tmpPath) } catch { /* 已被 rename 或本就不存在 */ } tmpPath = '' }
    // 写盘失败以前是**静默**的：唤醒已经发出去了，`seen` 却没落盘 → 下一轮重复唤醒，
    // 而 /state 显示一切正常（审核 M3）。把失败记进状态，让它能被看见。
    lastWriteError = {
      at: new Date().toISOString(),
      message: String((error && error.message) || error).slice(0, 200),
    }
    try {
      const live = state && state.watchers ? state : { watchers: {} }
      live.writeError = lastWriteError
      return live
    } catch { return state /* 兜底：写状态的失败不该让一个 turn 崩掉 */ }
  } finally {
    if (lockFd !== null) {
      try { closeSync(lockFd) } catch {}
      // 只删**自己的**锁：先读回来比对 token。读不到（已被回收）或内容不符就什么都不做。
      try {
        const lockPath = stateFile() + '.lock'
        if (readFileSync(lockPath, 'utf8') === LOCK_TOKEN) unlinkSync(lockPath)
      } catch { /* 锁已不在或已被别人接手 —— 都不该动 */ }
    }
  }
}

/** Credentials the operator typed in the panel. Never returned in plain text. */
function readSecrets() {
  try {
    const raw = JSON.parse(readFileSync(secretsFile(), 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch { return {} }
}

function writeSecrets(next) {
  try {
    mkdirSync(stateDir(), { recursive: true })
    writeFileSync(secretsFile(), JSON.stringify(next, null, 1), { mode: 0o600 })
    // mode 在 Windows 上几乎无效，补 ACL（见 hardenSecretsFile 注释）
    hardenSecretsFile(secretsFile())
  } catch {}
}

/**
 * HikLink 消息源的取票口：面板/环境里配了 token 就用它，否则拿本机保存的口令换一张。
 * token 只在内存（没有登出接口，落盘就是长期泄露面），口令只在换票那一刻进请求体。
 * 状态目录会随测试/多实例变化，所以这里按目录缓存实例，换目录就重建（别把 pcCode 写串）。
 */
let hiklinkTokens = null
function hiklinkTokenSource() {
  const dir = stateDir()
  const current = hiklinkTokens && hiklinkTokens.status && hiklinkTokens.status().stateDir
  if (!hiklinkTokens || current !== dir) {
    hiklinkTokens = createHiklinkTokenSource({
      stateDir: dir,
      readToken: () => String(readSecrets().hiklinkToken || process.env.HIKLINK_TOKEN || ''),
      account: () => String(readSecrets().hiklinkAccount || process.env.HIKLINK_ACCOUNT || ''),
    })
  }
  return hiklinkTokens
}

/** A masked view of what is configured: shape only, never the value. */
function secretsSummary() {
  const s = readSecrets()
  return {
    token: s.token ? 'configured' : 'none',
    // 只回「有没有配」：连首尾各 4 个字符也算信息泄露
    tokenHint: s.token ? 'configured' : null,
    sshKeyPath: s.sshKeyPath ? 'configured' : 'none',
    // 从不在面板回显路径（Windows 路径里的反斜杠曾让掩码整段漏出）
    sshKeyHint: null,
    // 「用哪个 gh 账号」同理：只回配没配，不回路径（取自 PR #7 的设计）
    ghConfigDir: s.ghConfigDir ? 'configured' : 'none',
    giteeToken: s.giteeToken ? 'configured' : 'none',
    // GitLab 按 host 分开存（自建实例与 gitlab.com 的令牌互不通用）：
    // 只回「哪些 host 配了」，值永远是 'configured'，绝不回显令牌本身。
    gitlabHosts: gitlabHostsSummary(s),
    ghConfigDirHint: null,
    updatedAt: s.updatedAt ?? null,
  }
}

// ── GitLab（含自建实例）的 provider 口径 ────────────────────────────────────
//
// 为什么要一组小函数而不是到处写 `entry.provider === 'gitee' ? … : …`：
// 主路径原来是「GitHub / Gitee」二元分支（全仓 60 多处），加第三家时任何漏写的一处
// 都会把 GitLab 守当成 GitHub 去跑 `gh` —— 表现是每轮 404、而面板看起来「正常守着」。
// 这里把「provider → 行为」的差异收成命名函数，调用点只问「是不是 REST 类」「拿哪个令牌」。
//
// 注意：**host 属于条目**，不是 provider 的常量。两条不同自建实例上的 group/project
// 完全可能同名，所以 id、线程键、令牌查找都必须带上 host。
const PROVIDERS = Object.freeze({ GITHUB: 'github', GITEE: 'gitee', GITLAB: 'gitlab', HIKLINK: 'hiklink' })

/**
 * provider 归一：**只小写 + 缺省补 github**，不把不认识的 provider 改写成 github ——
 * 线程键 / Ticket id / source registry 里的 provider 名必须与条目上写的一致，
 * 否则测试/第三方注入的 provider（`fake`）会被改写成 github，id 全部对不上，
 * 表现为「守建了但永远不唤醒」。
 */
function providerKind(value) {
  const text = String(value ?? '').trim().toLowerCase()
  return text || PROVIDERS.GITHUB
}

function isGitee(entry) { return providerKind(entry && entry.provider) === PROVIDERS.GITEE }
function isGitlab(entry) { return providerKind(entry && entry.provider) === PROVIDERS.GITLAB }
function isGithub(entry) { return providerKind(entry && entry.provider) === PROVIDERS.GITHUB }
/** HikLink 消息源：条目是 IM 消息，没有仓库/标签/评论接口，走自己那条轮询。 */
function isHiklink(entry) { return providerKind(entry && entry.provider) === PROVIDERS.HIKLINK }
/**
 * 走 HTTP REST、不走 `gh` 的两家。
 * 刻意写成「是 Gitee 或 GitLab」而不是「不是 GitHub」：状态文件里手写/第三方注入的
 * 未知 provider 必须仍然落回旧的 GitHub 路径（旧代码就是这么分支的），
 * 否则一条 provider 拼错的老守会突然开始打 REST 端点并报一堆看不懂的 404。
 */
function isRestProvider(entry) { return isGitee(entry) || isGitlab(entry) }

/** 条目的 GitLab host：缺省 gitlab.com（老状态/手写的条目没有 host 也不能炸）。 */
function gitlabHostOf(entry) {
  const host = String((entry && entry.host) || '').trim().toLowerCase().replace(/\/+$/, '')
  return host || GITLAB_DEFAULT_HOST
}

/** 线程键里的仓库标识：GitLab 必须带 host，否则两个实例的同名项目会共用一个 Ticket。 */
function repoRefOf(entry) {
  return isGitlab(entry) ? gitlabHostOf(entry) + '/' + String((entry && entry.repo) || '') : String((entry && entry.repo) || '')
}

/** 唤醒消息 / 面板里给人看的仓库写法：GitLab 显示 `gitlab:host/group/proj`。 */
function repoSpecOf(entry) {
  if (!entry) return ''
  const kind = providerKind(entry.provider)
  if (kind === PROVIDERS.GITLAB) return 'gitlab:' + gitlabHostOf(entry) + '/' + String(entry.repo || '')
  if (kind === PROVIDERS.GITEE) return 'gitee:' + String(entry.repo || '')
  if (kind === PROVIDERS.HIKLINK) return 'hiklink:' + String(entry.repo || '')
  return String(entry.repo || '')
}

/**
 * watcher id：GitHub `<repo>#<sid>`、Gitee `gitee:<repo>#<sid>`，**这两种保持原样**，
 * 否则升级后已有守全部失联（id 变了 = 找不到旧守 = 静默新建一条）。
 * GitLab 带 host：不同实例的同名项目必须能并存。
 */
function watcherIdFor({ provider, host, repo, sessionId, kind } = {}) {
  const kindName = providerKind(provider)
  const prefix = kindName === PROVIDERS.GITLAB ? 'gitlab:' + String(host || GITLAB_DEFAULT_HOST).trim().toLowerCase().replace(/\/+$/, '') + '/'
    : kindName === PROVIDERS.GITEE ? 'gitee:'
      : kindName === PROVIDERS.HIKLINK ? 'hiklink:' : ''
  return (kind === 'pr' ? 'pr:' : '') + prefix + String(repo || '') + '#' + String(sessionId || '')
}

// 输入校验的**唯一事实源**（面板 / 工具 / 状态文件三处共用）：
// 只接受主机名（可带端口），不接受 scheme / 路径 —— 存成 `https://x/` 之后
// 拼 API 地址会得到 `https://https://x//api/v4/...`，而报错只会说「连不上」。
const GITLAB_HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/
// GitLab 的 PAT 是 `glpat-` + 20 位以上；也兼容老式 20 位以上字母数字令牌。
const GITLAB_TOKEN_RE = /^[A-Za-z0-9_-]{20,}$/
/** 归一用户输入的 host；非法时返回空串（调用方自己决定报什么错）。 */
function normalizeGitlabHostInput(value) {
  const host = String(value || '').trim().toLowerCase().replace(/\/+$/, '')
  return GITLAB_HOST_RE.test(host) ? host : ''
}

/** secrets 里按 host 存的 GitLab 令牌（读不到 = 空串，公开项目仍可读）。 */
function gitlabTokenFor(host) {
  const map = readSecrets().gitlabHosts
  if (!map || typeof map !== 'object') return ''
  const row = map[String(host || GITLAB_DEFAULT_HOST).trim().toLowerCase().replace(/\/+$/, '')]
  return String((row && row.token) || '')
}

/** 条目的 REST 令牌：Gitee 一份、GitLab 按 host。GitHub 走 gh CLI，这里回空串。 */
function restTokenFor(entry) {
  return isGitlab(entry) ? gitlabTokenFor(gitlabHostOf(entry)) : isGitee(entry) ? String(readSecrets().giteeToken || '') : ''
}

/** 面板 / 诊断用的摘要：host → 'configured'，绝不回显令牌。 */
function gitlabHostsSummary(secrets) {
  const map = secrets && secrets.gitlabHosts
  if (!map || typeof map !== 'object') return {}
  const out = {}
  for (const [host, row] of Object.entries(map)) {
    if (row && row.token) out[String(host)] = 'configured'
  }
  return out
}

/** 配过凭证的 GitLab 实例 host 列表（给 parseRepoSpec 当「已知实例」用）。 */
function configuredGitlabHosts() {
  const summary = gitlabHostsSummary(readSecrets())
  return Object.keys(summary)
}

/**
 * 解析用户粘进来的仓库写法。
 *
 * 和裸 parseRepoSpec 的唯一区别：把「已配置凭证的 GitLab 实例」一并告诉它 ——
 * 自建实例的域名常常不含 gitlab（内网常见），用户刚在面板配过，再让他背
 * `gitlab:host/group/proj` 是多余的；配过的实例直接粘项目地址就该认。
 */
function parseRepoSpecForUser(raw) {
  return parseRepoSpec(raw, { gitlabHosts: configuredGitlabHosts() })
}

/** 有几条 GitLab 守（诊断文案用）。 */
function visibleGitlabCount(watchers) {
  return (watchers || []).filter((w) => w && isGitlab(w)).length
}

/** 唤醒回执里报给会话的渠道名（与 provider 同名，便于状态文件里一眼认出来）。 */
function wakeChannelOf(entry) {
  return providerKind(entry && entry.provider)
}

/** 模组线程键：`<provider>:<repoRef>#<number>`；repoRef 对 GitLab 带 host。 */
function threadKeyOf(entry, number) {
  return runtimeThreadKey({ provider: providerKind(entry && entry.provider), repo: repoRefOf(entry), number })
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
// 审核 T36 W3：这个 Map 只增不减 —— 客户换过几十个会话之后，几十条会话标题一直挂在内存里。
// 加个上限：超过就把最早的几条扔掉（它只是缓存，扔了下次重读文件即可）。
const titleCache = new Map()
const TITLE_CACHE_MAX = 32
function putTitleCache(sessionId, value) {
  titleCache.set(sessionId, value)
  while (titleCache.size > TITLE_CACHE_MAX) {
    const oldest = titleCache.keys().next().value
    titleCache.delete(oldest)
  }
}

/** Decompress a multi-frame zstd session log into text. */
function readFrames(buffer) {
  const starts = []
  let index = 0
  while ((index = buffer.indexOf(ZSTD_MAGIC, index)) !== -1) { starts.push(index); index += 4 }
  if (starts.length === 0 || starts[0] !== 0) starts.unshift(0)
  const parts = []
  for (let k = 0; k < starts.length; k += 1) {
    const end = k + 1 < starts.length ? starts[k + 1] : buffer.length
    try { parts.push(zstdDecompressSync(buffer.subarray(starts[k], end)).toString('utf8')) } catch {}
  }
  return parts.join('')
}

/** 会话根目录：`$DSH_HOME/sessions`（宿主按工作区分 group 桶）。 */
function sessionHomeRoot() {
  const home = process.env.DSH_HOME && String(process.env.DSH_HOME).trim()
    ? String(process.env.DSH_HOME).trim()
    : join(homedir(), '.dsh')
  return join(home, 'sessions')
}

/**
 * 会话目录索引缓存：sessionId → 它所在的 group 目录（60 秒 TTL）。
 *
 * 形态是「→ 目录」而不是「→ 日志绝对路径」：路径由调用方按
 * `<dir>/<sessionId>/session.v4.jsonl.zstd` 拼。两个收益：
 *   1. 建索引不再逐条 `existsSync`（7457 会话实测 **449ms → 8ms**，只两次 readdir）；
 *   2. 「会话在不在」与「读会话标题」共用同一份索引，不必各扫一遍。
 * 真正存不存在在命中后再做一次单文件 `existsSync`（~0.03ms），正确性不降。
 *
 * `builds` 只给单测断言「一段时间内只扫一次盘」用，生产代码不读。
 */
const sessionFileCache = { at: 0, byId: new Map(), builds: 0 }

/**
 * 取会话索引，必要时按 60 秒 TTL 重建。
 *
 * **miss 也要走 TTL（负缓存）** —— 只要有一个 watcher 的会话日志不存在，
 * 每次 /state 都全量重建会把 0.6ms 拖成 130-500ms（终审实测 200/800 会话两种规模）。
 */
function sessionFileIndex() {
  if (Date.now() - sessionFileCache.at <= 60 * 1000) return sessionFileCache.byId
  const root = sessionHomeRoot()
  sessionFileCache.byId.clear()
  for (const group of readdirSync(root)) {
    const dir = join(root, group)
    let names = []
    try { names = readdirSync(dir) } catch { continue }
    for (const name of names) sessionFileCache.byId.set(name, dir)
  }
  sessionFileCache.at = Date.now()
  sessionFileCache.builds += 1
  return sessionFileCache.byId
}

/** 会话日志文件的绝对路径；磁盘上没有就是 null（不解压、不读内容）。 */
function sessionLogFile(sessionId) {
  if (!sessionId) return null
  const dir = sessionFileIndex().get(sessionId)
  if (!dir) return null
  const file = join(dir, sessionId, 'session.v4.jsonl.zstd')
  return existsSync(file) ? file : null
}

/** 仅供测试：把「磁盘上有没有」短路成任意结果（注入验证用）。 */
let sessionExistsOnDiskOverride = null

/**
 * 会话在**磁盘上**是否还在。
 *
 * 为什么要有它（2026-12-09 真机事故）：会话存活判定以前只查内存
 * `agents.get(sessionId)`，而宿主重启后旧会话不在内存里 —— 磁盘数据完好
 * （1.3–1.8MB 的 `session.v4.jsonl.zstd`）也被判「已删除」，满 60 分钟就自动停用。
 * 用户 10 条守全部 `enabled:false / autoStopReason:session-missing`，而那个会话
 * 一直开着（用户就在里面）。判据必须落到**磁盘证据**上：目录 + 日志文件还在 ⇒ 仍算存在。
 *
 * 判据只到「文件存在」：解压读内容是 `sessionTitle()` 的活，代价大，这里不碰。
 * 索引复用 `sessionFileIndex()` 的 60 秒 TTL 缓存 —— 绝不每轮扫盘。
 */
function sessionExistsOnDisk(sessionId) {
  try {
    if (typeof sessionExistsOnDiskOverride === 'function') return sessionExistsOnDiskOverride(sessionId) === true
    return sessionLogFile(sessionId) !== null
  } catch { return false }
}

/**
 * 从 agents 服务里找出这个会话的 agent 对象。
 *
 * **`get()` 拿不到时必须再用 `list()` 兜底一次**，理由是两条各自独立的真机事实：
 *
 * 1. `get(id)` 只查宿主内存里的那一个 Map（`dsh-agent/lib/index.js:596`：
 *    `return this.store.get(id)?.agent`）。它**不查磁盘、不查 sessionQuery**，
 *    所以「会话还在磁盘上、只是当前没被 resume 成 agent」时必然拿不到。
 * 2. 定时器回调跑在非活跃上下文里，`ctx.get('agents')` 会**静默返回 undefined**
 *    （cordis 的 `ctx.get(name, strict=true)` 只在提供方 fiber 处于 active 时返回值，
 *    见 `cordis/lib/index.js:1347-1360`）。这种时候连 `get()` 都调不到。
 *
 * 所以判据不能只有一条路。`list()` 是宿主自己提供的公开面
 * （`dsh-agent/lib/index.js:614`），它和 `get()` 读的是同一个 store，
 * 但**是按数组遍历**——即使 `get()` 因为 id 拼写的细微差异（大小写 / 前缀）
 * 对不上，`list()` 里仍能按字符串等价匹配回来。多这一条兜底不会带来任何副作用：
 * 拿不到仍然是拿不到，拿得到就多救回一条守。
 *
 * @returns {{ agent: object|undefined, via: 'get'|'list'|null }}
 */
function findLiveAgent(agents, sessionId) {
  if (!agents || !sessionId) return { agent: undefined, via: null }
  if (typeof agents.get === 'function') {
    try {
      const viaGet = agents.get(sessionId)
      if (viaGet) return { agent: viaGet, via: 'get' }
    } catch { /* 单个查到抛错不该让整轮判定失败 */ }
  }
  // `list()` 兜底：宿主自己的公开面，读同一个 store 的数组形态。
  if (typeof agents.list === 'function') {
    try {
      const all = agents.list()
      if (Array.isArray(all)) {
        const wanted = String(sessionId)
        // 先按 id 精确匹配（`agent.id` 是宿主里的稳定身份，见 enter() 里
        // `if (id !== agent.session.id) throw` —— agent.id 恒等于 session.id）。
        for (const candidate of all) {
          if (candidate && String(candidate.id || '') === wanted) return { agent: candidate, via: 'list' }
        }
        // 再退一步按 session.id 匹配：老宿主 / 自定义 factory 不一定有 `agent.id`。
        for (const candidate of all) {
          const sid = candidate && candidate.session && candidate.session.id
          if (sid && String(sid) === wanted) return { agent: candidate, via: 'list' }
        }
      }
    } catch { /* list() 抛错时按「没找到」处理，由磁盘判据兜底 */ }
  }
  return { agent: undefined, via: null }
}

/**
 * 目标会话的存活事实：内存里有没有、磁盘上有没有、**为什么拿不到**。
 *
 * 三者分开返回，是因为**文案不能混**：
 *   - 内存有 → 正常，照旧投递；
 *   - 内存无、磁盘有 → 会话数据还在，只是当前没挂在宿主里。**不能判死、不能自动停用**；
 *   - 内存无、磁盘也无 → 才是真的归档/删除。
 * 旧代码把前两种压成同一个 `!aliveNow`，于是「宿主重启」被讲成「会话已删除」——
 * 这是错误的事实陈述，比不方便严重得多（用户会以为会话被删了）。
 *
 * `serviceUnavailable` 是 2026-12-11 事故新增的第三维（见 SESSION_ON_DISK_DEFER 的注释）：
 * 「拿不到 agents 服务」与「拿到了但里面没有这个会话」是**两种完全不同的故障**，
 * 前者是插件的上下文问题（重载宿主才能好），后者是会话没打开（打开就好）。
 * 以前两者压进同一句「没挂进宿主」，用户照着那句话去开窗口，开了也不会好 ——
 * 这轮排查就被这句话骗了整整一轮。
 */
function sessionPresence(ctx, sessionId) {
  const agents = agentsService(ctx)
  const serviceUnavailable = !agents
  const found = findLiveAgent(agents, sessionId)
  if (found.agent) return { alive: true, inMemory: found.agent, onDisk: true, via: found.via, serviceUnavailable: false }
  const onDisk = sessionExistsOnDisk(sessionId)
  return { alive: onDisk, inMemory: undefined, onDisk, via: null, serviceUnavailable }
}

/** The human title the sidebar shows for a session, read from its own log. Cached by file mtime. */
function sessionTitle(sessionId) {
  try {
    if (!sessionId) return null
    const file = sessionLogFile(sessionId)
    if (!file) return null
    const stat = statSync(file)
    const cached = titleCache.get(sessionId)
    if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached.title
    let title = null
    const lines = readFrames(readFileSync(file)).split(String.fromCharCode(10))
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]
      if (!line || line.indexOf('"session/title"') === -1) continue
      try {
        const parsed = JSON.parse(line)
        if (parsed && parsed.type === 'session/title' && parsed.data && typeof parsed.data.title === 'string') {
          title = parsed.data.title
          break
        }
      } catch {}
    }
    putTitleCache(sessionId, { mtime: stat.mtimeMs, size: stat.size, title })
    return title
  } catch { return null }
}

/**
 * The session's real goal, read through the host's own goal service — the same
 * one `/goal` and the create_goal tool use. Returns null when the host has no
 * goal service or the session has no current goal.
 */
function goalView(ctx, sessionId) {
  try {
    if (!sessionId || typeof ctx.get !== 'function') return null
    const goals = ctx.get('goals')
    const agents = ctx.get('agents')
    if (!goals || !agents || typeof goals.get !== 'function') return null
    const agent = agents.get(sessionId)
    if (!agent) return null
    const view = goals.get(agent)
    if (!view) return null
    return {
      objective: view.objective ?? null,
      phase: view.phase ?? null,
      revision: view.ref ? view.ref.revision : (view.revision ?? null),
    }
  } catch { return null }
}

// `gh` 单次调用的超时（毫秒）。到时被杀会返回 `code: 'timeout'`，不能当仓库/网络错误退避。
const GH_TIMEOUT_MS = 45000
// gh 命令超时后的重试间隔（毫秒）：网络抖一下，30 秒后再来，别进 30 分钟的指数退避。
const GH_TIMEOUT_RETRY_MS = 30000

/**
 * 判断一次 gh 调用是不是「超时被杀」，而不是命令本身出错。
 * `run()` 超时时 resolve({ code: 'timeout' })；spawn 失败是 'spawn-error'。
 * 另兼容 stderr 里带 timeout 字样（gh 有时自己打 `timeout executing gh` 但退出码非 0）。
 */
function isGhTimeout(res) {
  if (!res) return false
  if (res.code === 'timeout') return true
  const text = String(res.stderr || '') + String(res.stdout || '')
  return /timeout executing|context deadline exceeded|i\/o timeout/i.test(text)
}

/**
 * gh 超时的统一处理：**不** bumpFailure，只记一句人话 + 短间隔重试。
 *
 * 为什么不能复用 `classifyGhError`：它把超时归到 `network` 分类，而 `network` 走
 * 指数退避 —— 最长 30 分钟。steam++ 一抖，每轮都是 `timeout executing gh`，
 * 但 GitHub 那边明明有东西；退避半小时正好是用户抱怨的「一抖就长时间不叫」。
 *
 * 两个调用点（issue 守的列表失败 / PR 守的列表失败）必须共用：上一版只修了 issue 守，
 * PR 守仍按 `classifyGhError` 退避到 30 分钟（PR #65 review 实测
 * `{"consecutiveFailures":1,"nextAt":"…","lastError":"pr poll: timeout executing gh"}`）。
 *
 * 返回 `true` 表示「已按超时处理，调用方直接 return」。
 */
function absorbGhTimeout(entry, res) {
  if (!isGhTimeout(res)) return false
  entry.lastError = 'gh 命令超时（' + Math.round(GH_TIMEOUT_MS / 1000) + ' 秒）—— 多半是网络或代理卡住，'
    + Math.round(GH_TIMEOUT_RETRY_MS / 1000) + ' 秒后重试'
  entry.nextAt = new Date(Date.now() + GH_TIMEOUT_RETRY_MS).toISOString()
  entry.deferReason = 'timeout'
  entry.needsReauth = false
  noteEvent(entry, 'timeout', entry.lastError)
  return true
}

/** Environment for every gh call: a panel token wins over the CLI login. */
function ghEnv() {
  const s = readSecrets()
  const env = { ...process.env }
  // 为什么要 GH_CONFIG_DIR：`gh` 的登录态按平台存在各自配置目录里
  // （Windows 在 %APPDATA%\GitHub CLI，POSIX 在 ~/.config/gh）。不指定时插件用的是
  // 「跑 DSH 这个人的账号」—— 替团队干活的守，每条评论都会挂在操作者名下。
  // 指向一个只登录了智能体账号的目录即可换身份；该目录没登录时 gh 直接失败（fail-closed）。
  // 设计取自 PR #7（@ysl289）。
  if (s.ghConfigDir) env.GH_CONFIG_DIR = String(s.ghConfigDir)
  // 面板里显式配的 token 优先级最高：它就是要覆盖目录里可能存在的登录态。
  if (s.token) env.GH_TOKEN = String(s.token)
  return env
}

/**
 * 安全地取 agents 服务。
 * 定时器回调跑在「非活跃上下文」里，直接读 `ctx.agents` 会抛
 * `cannot get required service "agents" in inactive context`（2026-11-02 真机复验踩到）；
 * `ctx.get(name)` 不抛，取不到就返回 undefined。
 */
// 两个 start 工具的同一个参数共用一句说明：文案门禁会拦「同一句出现两次」，
// 而且宁可共用一份，也不要两处各写一句、将来改一处漏一处。
const TARGET_SESSION_DESC = '把这条守的内容唤醒到哪个会话（Hub 分派用）。不传 = 唤醒本会话（与旧版行为完全一致）。传了必须是宿主里活着的会话，否则拒绝；不能是 worker- 子会话。'

function agentsService(ctx) {
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get('agents')
      if (viaGet) return viaGet
    }
  } catch {}
  try { return ctx.agents } catch { return undefined }
}

/**
 * 目标会话解析：Hub 分派用。
 *
 * 不传 `targetSessionId` 时**完全不看目标**，直接返回调用方自己 —— 轻量路径零成本、
 * 行为与 2.0.5 逐字段相同（`test/watch-target-session.test.mjs` 有等价性断言锁住）。
 *
 * 三条硬取舍：
 * 1. 目标必须**活着**：否则又造一条死守，那正是 #80 的症状（唤醒时报「会话已不在」）；
 * 2. 拒 `worker-`：worker 会话由 `executor-host.js` 与 assignment 管，塞守进去会和它打架；
 * 3. `owner` 与 `target` 分开返回：守的 `sessionId` 是「谁被唤醒的」，管理类写保护按它判，
 *    而「谁建的」用于让建守的人仍能改/停自己建的守。
 */
/**
 * 一条守归谁管：`sessionId` 是「谁被唤醒的」，`ownerSessionId` 是「谁建的」（只在真正分派时才有）。
 *
 * 为什么必须两者都算：分派建立的守，接收方要能用（ack / 看自己的水位），
 * 建守的 Hub 要能管（改间隔、停掉）。只认一个是死局 —— 只认 sessionId，Hub 建完改不了；
 * 只认 owner，接收方连自己的守都操作不了。
 *
 * **不是"全放开"**：既不是 owner 也不是 target 的第三个会话，必须被拒。
 * 这条谓词是「跨会话写保护」在分派场景下的唯一判据，不要在各处另写一套。
 */
function canManageWatcher(watcher, sessionId) {
  if (!watcher || !sessionId) return false
  if (watcher.sessionId === sessionId) return true
  return watcher.ownerSessionId === sessionId
}

function resolveSessionTarget(ctx, args = {}) {
  const agents = agentsService(ctx)
  const caller = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
  const self = (caller && caller.id) || undefined
  if (!self) return { error: 'no live session — 必须在会话回合里调用' }
  const wanted = String((args && args.targetSessionId) || '').trim()
  if (!wanted) return { target: self, owner: self, routed: false }
  if (wanted.length > 200) return { error: 'targetSessionId 太长（最多 200 字符）' }
  if (wanted === self) return { target: self, owner: self, routed: false }
  // 大小写不敏感：拒绝判据不该依赖 id 的拼写大小写。
  if (/^worker-/i.test(wanted)) {
    return { error: 'targetSessionId 不能指向 worker- 子会话（worker 由执行器与 assignment 管理）' }
  }
  // #80 同源修复（2026-12-11）：判「目标在不在」以前只有 `agents.get()` 一条路。
  // 宿主重启/会话交接后旧会话不在内存 store 里，于是一条**仍然有效**的守被判成
  // 「目标会话不在宿主里」，用户只能重建 —— 而会话数据在磁盘上完好无损。
  // 现在与投递路径用**同一个** findLiveAgent（get + list 兜底）+ 磁盘证据：
  // 拿得到就放行；拿不到但磁盘在，也放行（投递时会自动把它挂回来，见 recoverOrDeferSession）。
  const resolved = findLiveAgent(agents, wanted)
  if (!resolved.agent && !sessionExistsOnDisk(wanted)) {
    return { error: 'targetSessionId 指向的会话不在宿主里，磁盘上也没有（' + wanted + '）—— 确认 id 是否正确，或先在那个会话里打开一次' }
  }
  return { target: wanted, owner: self, routed: true, revived: !resolved.agent }
}

/**
 * 目标会话能不能真的收消息？返回 null = 能，否则返回人话原因。
 *
 * 判据必须与 `resolveSessionTarget` **完全一致**（长度 / worker- 前缀 / 宿主里存不存在），
 * 否则两个入口给出相反答案：hub_route 说"已路由"，watch_start 却拒绝投递 ——
 * 事件就这么没了（双盲 A 组 Blocker 1）。
 *
 * 与 `resolveSessionTarget` 的区别：这里**不要求调用方自己是活会话**，
 * 因为 hub_route 是在做"这条事件该给谁"的判定，不是在建守。
 */
function unwakeableTargetReason(ctx, sessionId) {
  const wanted = String(sessionId || '').trim()
  if (!wanted) return '目标会话 id 为空'
  if (wanted.length > 200) return '目标会话 id 太长（最多 200 字符）'
  if (/^worker-/i.test(wanted)) return '不能指向 worker- 子会话（由执行器与 assignment 管理）'
  const agents = agentsService(ctx)
  if (!agents) return '宿主没有提供会话查询能力，无法确认目标存在'
  // 与 resolveSessionTarget 用同一套判据（get + list 兜底 + 磁盘证据）——
  // 两个入口给出相反答案会让事件凭空消失（双盲 A 组 Blocker 1 的老问题）。
  const resolved = findLiveAgent(agents, wanted)
  if (!resolved.agent && !sessionExistsOnDisk(wanted)) {
    return '目标会话不在宿主里，磁盘上也没有（' + wanted + '）—— 确认 id 是否正确'
  }
  return null
}

/**
 * 查这个会话有没有**正在跑的子任务**。
 *
 * 为什么需要它：`decideWake` 只看 `agent.status`，而 `dsh-agent-loop` 的 status
 * 只反映它自己的 phase（`phase.kind === 'idle' || 'maintenance' ? 'idle' : 'running'`，
 * 见 `@deepseek-ai/dsh-agent-loop/lib/index.js:555`）。子任务在跑时主 agent 仍是
 * `idle` —— 于是「主任务在等子任务」这种正忙的状态被判成空闲，唤醒消息直接插进
 * 正在进行的多子任务工作流里（2026-11-15 用户实测：主任务没在对话、两个子任务在跑，
 * 通知照发）。
 *
 * 判定源与 `dsh-subagent` 的 `listDescendants` 一致（其 `lib/index.js:2380-2435`）：
 * `sessionQuery.observeSession(id)` 的 `projections.values.subagentCatalog`，
 * 再对每个 child 用 `sessions.get(childId) !== undefined` 判活跃。
 * 拿不到服务时返回 `{ known: false }` —— 调用方按旧行为继续，不能因为查不了就永远不叫醒。
 */
/**
 * 给宿主调用套一个时间上限。
 *
 * 为什么需要：`observeSession` 是**宿主提供的异步接口**，我们对它内部耗时没有任何保证。
 * 而它是在轮询主循环里 `await` 的 —— 一旦它不回来，**整条轮询链就停在那里**：
 * 所有守都不再检查、不再唤醒，而面板上看起来只是「最近没动静」。
 *
 * 这是取经 orca 的 Sentinel Watchdog 那一档（见 docs/kb/orca-waiting-on-you.md）：
 * 无人应答的调用不能无限阻塞会话与队列。
 *
 * 超时后**不猜结果**：返回超时标记，让调用方把这一轮**顺延**掉。
 * 顺延的代价只是「晚一轮」，而挂死是没有下一轮。
 */
const OBSERVE_BUDGET_MS = 5000
function withTimeout(promise, ms, tag) {
  return new Promise((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      resolve({ __timedOut: true, tag })
    }, ms)
    // 超时预算不是整体预算：正常返回时也要把定时器清掉，否则进程会多挂 5 秒
    //
    // **不要 unref**。第一版我在这里加了 `timer.unref()`，理由是「别拖住事件循环」——
    // 那是错的：unref 的定时器**不保活事件循环**，当宿主调用真的挂死时，
    // 事件循环里没有别的东西撑着，进程会直接退出，定时器永远不触发。
    // 看门狗定时器的职责正是「在最坏情况下把控制权拿回来」，它必须保活。
    // 上限只有 5 秒，代价有界；CI 的两条用例当场把这条打回来了。
    Promise.resolve(promise).then(
      (value) => { if (!done) { done = true; clearTimeout(timer); resolve({ value }) } },
      (error) => { if (!done) { done = true; clearTimeout(timer); resolve({ error }) } },
    )
  })
}

export async function runningSubagents(ctx, sessionId) {
  const query = ctx && typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
  const sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
  if (!query || typeof query.observeSession !== 'function') return { known: false, running: 0 }
  // 判定不了就是判定不了，**不能**返回 known:true / running:0 —— 那等于把所有
  // 并发子任务当成不存在，唤醒会直接落进它们中间。
  if (!sessions || typeof sessions.get !== 'function') return { known: false, running: 0 }

  // 与宿主 `listDescendants` 同一语义（dsh-subagent/lib/index.js:2380-2445）：
  // **递归**走每一层 catalog。只 observeSession(root) 只能看到直接 child，
  // running 的 grandchild 会漏 —— 主任务照样被打扰（2026-11-14T18:31:37Z review 实证 1）。
  // 用显式栈而不是递归调用，避免深层子代理把调用栈打穿；visited 防环。
  let timedOut = false
  const visited = new Set([String(sessionId)])
  let frontier = [String(sessionId)]
  const running = []
  let depth = 0
  const MAX_DEPTH = 16
  while (frontier.length > 0 && depth < MAX_DEPTH) {
    const next = []
    for (const parentId of frontier) {
      let handle
      try {
        // 超时就把这一轮顺延掉，绝不无限等（见上面 withTimeout 的说明）
        const probed = await withTimeout(query.observeSession(parentId), OBSERVE_BUDGET_MS, 'observeSession')
        if (probed && probed.__timedOut) { timedOut = true; break }
        if (probed && probed.error) throw probed.error
        handle = probed.value
        const catalog = handle && handle.projections && handle.projections.values
          ? handle.projections.values.subagentCatalog
          : undefined
        if (!Array.isArray(catalog)) continue
        for (const entry of catalog) {
          if (!entry || !entry.id) continue
          const id = String(entry.id)
          if (visited.has(id)) continue
          visited.add(id)
          // `unknown` 行是宿主自己标了「模式不明」的诊断行，不当 child 计数；
          // 但它的子树仍要展开（宿主也是这么走的）。
          if (entry.mode !== 'unknown') {
            let live = false
            try { live = sessions.get(id) !== undefined } catch { live = false }
            if (live) running.push(id)
          }
          // `external` 的子树不展开（宿主 listDescendants 同样 `children = []`）。
          if (entry.mode === 'external') continue
          next.push(id)
        }
      } catch {
        // 单个 catalog 读失败：跳过这一支（宿主记 diagnostic），不要因此误判「没有子任务」。
        // 但也不能return known:false —— 其它分支还能证明有工作在跑。
      } finally {
        try {
          if (handle && typeof handle[Symbol.dispose] === 'function') handle[Symbol.dispose]()
        } catch { /* 释放失败不影响本轮判定 */ }
      }
    }
    frontier = next
    depth += 1
  }
  // 超时必须**如实上报**，不能当成「没有子任务」——
  // 那等于把所有并发子任务当成不存在，唤醒会直接落进它们中间。
  if (timedOut) return { known: false, running: 0, timedOut: true }
  return { known: true, running: running.length, ids: running }
}

/** gh CLI 可用性探针：5 分钟缓存，别让面板每 5 秒都 spawn 一次 gh。 */
const ghHealthCache = { at: 0, value: null }
// 只在失败路径上调用：确认凭证到底还有没有效（真机上令牌失效时 gh 输出为空）
let authStatusCache = { at: 0, text: '' }
async function ghAuthStatusText() {
  if (Date.now() - authStatusCache.at < 60000 && authStatusCache.text) return authStatusCache.text
  const res = await run('gh', ['auth', 'status'], { timeoutMs: 8000 })
  const text = [res.stdout, res.stderr].filter(Boolean).join(String.fromCharCode(10))
  authStatusCache = { at: Date.now(), text }
  return text
}

async function ghHealth() {
  if (Date.now() - ghHealthCache.at < 5 * 60 * 1000 && ghHealthCache.value) return ghHealthCache.value
  let value
  try {
    const res = await run('gh', ['--version'], { timeoutMs: 10000 })
    value = res.code === 0
      ? { ok: true, version: String(res.stdout || '').trim().split(String.fromCharCode(10))[0].slice(0, 80) }
      : { ok: false, error: redact([res.stderr, res.stdout].join(' ')).slice(0, 160) }
  } catch (error) {
    value = { ok: false, error: String((error && error.message) || error).slice(0, 160) }
  }
  ghHealthCache.at = Date.now()
  ghHealthCache.value = value
  return value
}

function persistEntry(entry) {
  try {
    const state = readState()
    state.watchers = state.watchers || {}
    const stored = state.watchers[entry.id]
    // Deleted between the tick start and its write-back: never resurrect it.
    if (!stored) return
    state.watchers[entry.id] = mergePollResult(stored, entry)
    writeState(state)
  } catch {}
}

/**
 * 失败退避：连续失败就把下一次允许轮询的时间往后推（30s → 60 → 120 … 上限 30min）。
 * 竞品的教训很直白 —— 401 的时候还按 30 秒撞墙，只会把配额和日志一起打光。
 */
/**
 * 记一条时间线事件（有界、只存在状态里）。
 * 目的：回答"为什么这一轮没叫醒我" —— 以前只有 lastDeferred 一句，看不出前后因果。
 */
function noteEvent(entry, kind, text) {
  try {
    entry.events = pushEvent(entry.events, { kind, text })
  } catch { /* 观测失败不能影响主流程 */ }
}


function bumpFailure(entry, baseMs) {
  entry.consecutiveFailures = (Number(entry.consecutiveFailures) || 0) + 1
  entry.nextAt = new Date(Date.now() + nextDelayMs(entry, effectiveIntervalMs(entry, baseMs || 60000))).toISOString()
}

/**
 * 回收过期的隔离区：每次唤醒都会开一个新 worktree，不回收就会一直涨。
 * 只删 .dsh-zhuli/ 下超过 keepDays 天没动过的目录，删不掉就留着（不阻断唤醒）。
 */
async function cleanupWorktrees(workdir, keepDays = 3, keepCount = 5, options = {}) {
  if (!workdir) return 0
  const BS = String.fromCharCode(92)
  const base = String(workdir).split(BS).join('/').replace(/\/+$/, '')
  const root = base + '/.dsh-zhuli'
  let names = []
  try { names = readdirSync(root) } catch { return 0 }

  // 节流：没有超额就不必每次都跑 git（remove / prune / branch -D 都是进程级开销）
  const decision = shouldRunCleanup({
    count: names.length,
    keepCount,
    lastRunAt: Number(options.lastRunAt) || 0,
    intervalMs: CLEANUP_INTERVAL_MS,
  })
  if (!decision.run) return 0
  if (typeof options.onRun === 'function') options.onRun(decision.reason)
  const entries = []
  for (const name of names) {
    try { entries.push({ name, mtimeMs: statSync(root + '/' + name).mtimeMs }) } catch {}
  }
  // 数量线：最近 N 个留着（默认 5），其余回收 —— 年龄线管不住"堆"
  const stale = staleWorktrees(entries, { keepMs: keepDays * 24 * 3600 * 1000, keepCount: Number(keepCount) || 5 })
  let removed = 0
  for (const item of stale) {
    const target = root + '/' + item.name
    const res = await run('git', ['-C', workdir, 'worktree', 'remove', '--force', target], { timeoutMs: 30000 })
    if (res.code !== 0) {
      // 已经不是工作树（孤儿目录）：直接删目录，别让它永远留着
      try { rmSync(target, { recursive: true, force: true }) } catch {}
      // 关键：目录删了，但 git 的 `worktrees/<id>/` 管理文件还在 —— 不 prune 的话
      // `git worktree list` 会一直显示一个已经不存在的目录。
      // 依据：git-worktree 文档里 `prune` 的职责正是「清掉那些目录已经不在了的管理记录」。
      await run('git', ['-C', workdir, 'worktree', 'prune'], { timeoutMs: 20000 })
    } else {
      removed += 1
    }
    // 无论 worktree 是否删成功，都试着删分支：每次唤醒一个新分支，不删会无限涨
    await run('git', ['-C', workdir, 'branch', '-D', 'zhuli/' + item.name], { timeoutMs: 30000 })
  }
  return removed
}

/**
 * 给一次唤醒准备隔离工作区：在目标仓库上开一个一次性 git worktree。
 * 失败不阻断唤醒 —— 退化成普通模式，并在消息里说明原因。
 */
/**
 * 让隔离区不污染客户的 `git status`。
 *
 * 隔离区开在仓库内的 .dsh-zhuli/ 下，默认是**未跟踪目录** ——
 * 客户一切 git status 就会看到它，甚至可能顺手 git add 进去。
 * 写到 `.git/info/exclude`（本地、不提交、不修改客户的 .gitignore）最合适。
 */
async function ensureIsolationExcluded(workdir) {
  try {
    const res = await run('git', ['-C', workdir, 'rev-parse', '--git-path', 'info/exclude'], { timeoutMs: 15000 })
    if (res.code !== 0) return false
    const file = String(res.stdout || '').trim()
    if (!file) return false
    let current = ''
    try { current = readFileSync(file, 'utf8') } catch { current = '' }
    if (current.split(/\r?\n/).includes('.dsh-zhuli/')) return true
    const next = current + (current.endsWith('\n') || current === '' ? '' : '\n') + '.dsh-zhuli/' + '\n'
    writeFileSync(file, next)
    return true
  } catch {
    return false
  }
}

async function prepareIsolation(entry) {
  if (!entry || !entry.isolated || !entry.workdir) return null
  const plan = worktreePlan({ workdir: entry.workdir, repo: entry.repo, sessionTag: entry.sessionId })
  try {
    // 先回收过期隔离区，再开新的
    await cleanupWorktrees(entry.workdir, Number(entry.isolateKeepDays) || 3, Number(entry.maxIsolated) || 5, {
      lastRunAt: Number(entry.lastCleanupAt) || 0,
      onRun: () => { entry.lastCleanupAt = Date.now() },
    })
    await ensureIsolationExcluded(entry.workdir)
    const res = await run('git', ['-C', entry.workdir, 'worktree', 'add', plan.dir, '-b', plan.branch], { timeoutMs: 45000 })
    if (res.code !== 0) {
      return { error: redact([res.stderr, res.stdout].filter(Boolean).join(' ')).slice(0, 200) }
    }
    return plan
  } catch (error) {
    return { error: String((error && error.message) || error).slice(0, 200) }
  }
}

/** Spawn a command, capture both streams, never echo the credential. */
/**
 * 离线模式（`DSH_SUPERAGENT_OFFLINE=1`）：所有 `gh` 调用返回固定内容，不碰网络。
 *
 * 为什么需要：单测/CI 里没有有效凭证时，每次 `gh api` 都要等到超时，
 * 一个测试文件能跑 100 秒（真机实测）；而它们的断言与网络无关。
 * 生产里不会设这个变量 —— 开启后结果都是假的，只适合测试。
 */
function offlineGhReply(args) {
  const joined = (args || []).join(' ')
  if (joined.includes('--version')) return 'gh version 2.0.0 (offline)'
  if (joined.includes('api -i user')) return 'HTTP/2.0 200 OK' + String.fromCharCode(13, 10) + String.fromCharCode(13, 10)
  if (joined.includes('api user')) return 'offline-user'
  if (joined.includes('/comments') && joined.includes('per_page=100')) return '[]'
  if (joined.includes('labels')) return '{}'
  const repoMatch = joined.match(new RegExp('repos/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)'))
  return JSON.stringify({ full_name: repoMatch ? repoMatch[1] : 'offline/repo', private: false, items: [], total_count: 0 })
}

function run(file, args, options = {}) {
  const { input, cwd, env, timeoutMs = 60000 } = options
  return new Promise((resolve) => {
    // 统一断路器：已知凭证失效时，除了`gh auth status`/`--version`，一律不发起调用。
    // 放在 run() 里而不是各个调用点：政策只该有一处（见 KB policy-numbers-have-one-home.md）。
    if (file === 'gh' && !(args || []).includes('--version') && !((args || [])[1] === 'auth')) {
      if (isAuthBroken(authStatusCache.text) && Date.now() - authStatusCache.at < 10 * 60 * 1000) {
        resolve({ code: 1, stdout: '', stderr: '凭证已失效，本次没有发起请求：跑 gh auth login 重新登录后再试' })
        return
      }
    }
    // 离线判定抽成纯函数（有单测），见 isOfflineMode。
    if (file === 'gh' && isOfflineMode()) {
      resolve({ code: 0, stdout: offlineGhReply(args), stderr: '' })
      return
    }
    const child = spawn(file, args, { cwd, env: env ?? process.env, windowsHide: true, shell: false })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch {}
      resolve({ code: 'timeout', stdout, stderr })
    }, timeoutMs)
    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.on('error', (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: 'spawn-error', stdout, stderr: String((e && e.message) || e) })
    })
    child.on('close', (c) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: c === null ? 0 : c, stdout, stderr })
    })
    if (input !== undefined) child.stdin.write(input)
    child.stdin.end()
  })
}

/**
 * 默认 ack 标签按 provider 走：Gitee 的标签名不允许半角冒号（真机实测拒建）。
 * `labels` 来自插件配置（见 resolveBrandConfig）；不传时保持 0.10.0 的默认。
 */
function defaultAckLabel(provider, labels) {
  return defaultAckLabelFor(provider, labels)
}

function defineTool(options) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(options.parameters)) {
    properties[key] = {}
    if (spec.type) properties[key].type = spec.type
    if (spec.description) properties[key].description = spec.description
    if (spec.required) required.push(key)
  }
  return {
    name: options.name,
    description: options.description,
    parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) {
      const record = args && typeof args === 'object' ? args : {}
      for (const key of required) {
        if (record[key] === undefined || record[key] === null || record[key] === '') {
          return `[error: missing required parameter "${key}"]`
        }
      }
      return options.execute(record)
    },
  }
}

/**
 * Wake one live session with a user message.
 *
 * `Agent.followup()` queues an ordinary turn AND wakes the driver; the durable
 * inbox alone only parks the message (the client shows it as a pending draft).
 */

/**
 * 同会话几秒内的多条唤醒合并成一条再注入。
 *
 * 实测：同会话 3 个守、间隔 60 秒时，首轮抖动只把相位拉开 ≤5 秒 —— 之后每一轮都一样，
 * 于是三次唤醒落在约 1 秒内，会话连着收到 3 条注入（5 个守就是 5 条）。
 * 不做硬间隔，是因为"先到的守永远赢"会把后面的饿死；**合并**既不丢也不饿死。
 */
// 合并窗口：生产 3 秒；测试里可用环境变量压到毫秒级，避免用例等 3 秒
const WAKE_WINDOW_MS = Number(process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS) || 3000
const wakeBuffers = new Map()

// 会话级 FIFO Outbox：忙时排队，空闲按顺序送。
// 只存内存；**未送达不推进水位**，所以宿主重启后下一轮会按原事件重建队列，不会丢。
const WAKE_QUEUE_RETRY_MS = Number(process.env.DSH_SUPERAGENT_WAKE_QUEUE_RETRY_MS) || 5000
const wakeQueues = new Map()
// `busy: true` 覆盖「主任务空闲但子任务在跑」这类拒绝：它不是投递失败，
// 应当排队重试而不是退避（2026-11-14T18:31:37Z review 实证 3）。
const isBusyWakeResult = (result) => Boolean(result && result.busy === true) || /agent busy|会话正忙/i.test(String(result && result.reason || ''))

function wakeQueueCount(sessionId, ctx) {
  const queue = wakeQueues.get(sessionId)
  if (ctx && queue && queue.ctx !== ctx) return 0
  return queue ? queue.items.length : 0
}

function scheduleWakeFlush(ctx, sessionId, delay = WAKE_QUEUE_RETRY_MS) {
  const queue = wakeQueues.get(sessionId)
  if (!queue || queue.timer || queue.items.length === 0) return
  queue.timer = setTimeout(() => {
    queue.timer = null
    // 子任务闸要 await 探针；这里不关心单次结果，失败由下一轮重试兜底。
    flushWakeQueue(ctx, sessionId)?.catch(() => {})
  }, delay)
  if (queue.timer && typeof queue.timer.unref === 'function') queue.timer.unref()
}

// 不用 async：async 会给每个调用套一层新 Promise，`p1 === p2` 永远不成立，
// 而单飞锁的语义正是「后来的调用拿到同一个 Promise」。
function watcherIdFromQueueKey(key) {
  // 队列 key 的两种形状：issue 守 `entry.id|2@t,3@t`、PR 守 `pr|entry.id|…`。
  // 老调用（测试里直接传 'k1'）没有 `|`，返回空串 = 不判归属，保持原行为。
  const parts = String(key || '').split('|')
  if (parts.length < 2) return ''
  return parts[0] === 'pr' ? parts[1] : parts[0]
}

function flushWakeQueue(ctx, sessionId) {
  const queue = wakeQueues.get(sessionId)
  if (!queue || queue.items.length === 0 || (queue.ctx && queue.ctx !== ctx)) return
  // 单飞：同一个队列同时只能有一次 flush 在跑。
  // 不加锁时，timer 触发的 flush 与 poll 触发的 flush 会同时挂在 `await runningSubagents()`
  // 上，两边都读到同一个 `queue.items[0]`，随后各自 wake / shift / 执行 settled ——
  // 一条消息发两遍、结算两遍（2026-11-14T19:08:48Z review 实证：sent=2、queued=0、
  // successfulSettlements=2，期望 1/0/1）。后来的调用直接复用前一个 Promise，
  // 等它结束后再按队列现状决定要不要继续。
  if (queue.flushing) return queue.flushing
  queue.flushing = (async () => {
    try {
      const item = queue.items[0]
      if (!item) return
      /**
       * 2026-12-08 真机：**把守暂停后，排队中的唤醒照样会被送达。**
       *
       * 现场（iJetLi/dsh-providers-hub 这条守）：14:25 因「会话正忙」入队，
       * 用户在 14:29 之前点了暂停（状态里 `enabled=false`），但队列在 14:29 仍 flush 出去，
       * history 记成 `ok:true`，而面板写着「已停用 —— 不轮询也不唤醒」。
       * 原因是暂停只停了定时器（`stopWatcher`），队列项不知道自己的来源守已经关了。
       *
       * 判据：队列项带得出来源守（key 形状见 `watcherIdFromQueueKey`）且该守已停用 ⇒ 丢弃，
       * 回调如实告诉调用方「没送到」（不推进水位，恢复后会重新判断）。
       */
      const ownerId = watcherIdFromQueueKey(item.key)
      if (ownerId) {
        const live = (readState().watchers || {})[ownerId]
        if (live && live.enabled === false) {
          queue.items.shift()
          for (const cb of item.settled) {
            try { cb({ ok: false, reason: '这条守已暂停：排队中的唤醒被丢弃（恢复后会重新判断）' }) } catch { /* 单个回调失败不堵队列 */ }
          }
          if (queue.items.length > 0) scheduleWakeFlush(ctx, sessionId, 0)
          else wakeQueues.delete(sessionId)
          return
        }
      }
      // 出队前重新探一次子任务：消息已经排在队列里，**不代表**现在可以插话 ——
      // 排队时主任务空闲，flush 时子任务可能已经起来了
      // （2026-11-14T18:31:37Z review 实证 2：已排队的 flush 绕过了子任务闸，
      //  队列清空 + 水位推进，那条评论就再也送不到了）。
      const subagents = await runningSubagents(ctx, sessionId)
      const result = wake(ctx, sessionId, item.text, subagents, item.channel, item.resolvedAgent)
      if (isBusyWakeResult(result)) {
        scheduleWakeFlush(ctx, sessionId)
        return
      }
      // 只有离开队首的这一条才结算：成功记已送达；非 busy 失败交给原有错误/重试逻辑。
      queue.items.shift()
      for (const cb of item.settled) {
        try { cb(result) } catch { /* 单个 watcher 的结算失败不能堵住后面的队列 */ }
      }
      if (queue.items.length > 0) scheduleWakeFlush(ctx, sessionId, 0)
      else wakeQueues.delete(sessionId)
    } finally {
      queue.flushing = null
    }
  })()
  return queue.flushing
}

function enqueueWake(ctx, sessionId, text, settled, key, channel = null, resolvedAgent = undefined) {
  let queue = wakeQueues.get(sessionId)
  // 热重载后的新实例不能接管旧实例的回调与上下文；未送达水位未推进，旧事件会由新轮询重建。
  if (queue && queue.ctx !== ctx) {
    if (queue.timer) clearTimeout(queue.timer)
    queue = null
  }
  queue = queue || { items: [], timer: null, ctx }
  queue.items.push({ text, settled, key, channel, resolvedAgent, queuedAt: new Date().toISOString() })
  wakeQueues.set(sessionId, queue)
  scheduleWakeFlush(ctx, sessionId)
  return { ok: false, queued: true, reason: '会话正忙（agent busy），已排队（第 ' + queue.items.length + ' 条）—— 空闲后按顺序送达' }
}

function hasQueuedWake(sessionId, key, ctx) {
  const queue = wakeQueues.get(sessionId)
  return Boolean(key && queue && (!ctx || queue.ctx === ctx) && queue.items.some((item) => item.key === key))
}

function clearWakeQueues(ctx) {
  for (const [sessionId, queue] of wakeQueues) {
    if (ctx && queue.ctx !== ctx) continue
    if (queue.timer) clearTimeout(queue.timer)
    wakeQueues.delete(sessionId)
  }
}

function wakeMerged(ctx, sessionId, text, onSettled, queueKey = '', brandName = DEFAULT_BRAND_NAME, channel = null, resolvedAgent = undefined) {
  // 同一事件已在队列里时不重复入队；先尝试 flush，空闲时会立即把旧队列送完。
  // 不 await：flush 要等子任务探针，而这里必须同步返回「是否已入队」——
  // `hasQueuedWake` 读的是同一份队列，fire-and-forget 不会改变判断结果。
  flushWakeQueue(ctx, sessionId)?.catch(() => {})
  if (hasQueuedWake(sessionId, queueKey, ctx)) {
    const result = { ok: false, queued: true, reason: '会话正忙（agent busy），该事件已在队列中，不重复入队' }
    if (onSettled) onSettled(result)
    return { ok: true, merged: false, queued: true }
  }
  const now = Date.now()
  const buf = wakeBuffers.get(sessionId) || { parts: [], timer: null, openedAt: now, settled: [], channel: null, resolvedAgent: undefined }
  // 同一批合并里只要有一个调用方带来了恢复过的 agent，就用它（见 wake() 的注释）。
  if (buf.resolvedAgent === undefined && resolvedAgent !== undefined) buf.resolvedAgent = resolvedAgent
  // 合并窗口内多条可能来自不同渠道；取第一条的渠道代表这一轮（多渠道路径后续再细分）。
  if (buf.channel == null && channel != null) buf.channel = channel
  buf.parts.push(text)
  if (onSettled) buf.settled.push(onSettled)
  if (buf.timer) return { ok: true, merged: true, pending: buf.parts.length }
  buf.timer = setTimeout(async () => {
    wakeBuffers.delete(sessionId)
    let result = { ok: false, reason: '合并后没有内容可发（这几条都已被处理过）—— 不用管，下一轮会重新判断' }
    try {
      const merged = mergeWakeTexts(buf.parts, { brandName })
      if (merged) {
        // 合并窗口（WAKE_WINDOW_MS）以内子任务可能已经起来了 —— 发出前再确认一次，
        // 别让「主任务空闲、子任务在跑」这种状态被判成可以插话。
        result = wake(ctx, sessionId, merged, await runningSubagents(ctx, sessionId), buf.channel, buf.resolvedAgent)
        if (isBusyWakeResult(result)) result = enqueueWake(ctx, sessionId, merged, buf.settled, queueKey, buf.channel, buf.resolvedAgent)
      }
    } catch (error) {
      result = { ok: false, reason: String((error && error.message) || error) }
    }
    // 关键：真正发送之后才回调 —— 记账（唤醒次数、水位、历史）不能提前
    for (const cb of buf.settled) {
      try { cb(result) } catch { /* 单个回调失败不影响其它 */ }
    }
  }, WAKE_WINDOW_MS)
  if (buf.timer && typeof buf.timer.unref === 'function') buf.timer.unref()
  wakeBuffers.set(sessionId, buf)
  return { ok: true, merged: true, pending: buf.parts.length }
}

function outboxMarker(id) {
  const safe = String(id || '').replace(/[^A-Za-z0-9:_.-]/g, '')
  if (!safe) throw new TypeError('outbox marker id is required')
  return `<!-- dsh-outbox:${safe} -->`
}

function withOutboxMarker(body, id) {
  return String(body || '') + '\n\n' + outboxMarker(id)
}

function hasOutboxMarker(body, id) {
  return String(body || '').includes(outboxMarker(id))
}

async function findOutboxComment(entry, number, kind, id, deps = {}) {
  if (isGitee(entry)) {
    const result = await fetchGiteeItemComments({
      repo: entry.repo, number, kind,
      token: String(readSecrets().giteeToken || ''), fetchImpl: deps.fetchImpl,
    })
    if (!result.ok) return { ok: false, error: String(result.error || result.status || 'comment readback failed') }
    if (result.truncated) return { ok: false, error: 'comment readback truncated; refusing to risk a duplicate outbox comment' }
    return { ok: true, found: (result.comments || []).some((comment) => hasOutboxMarker(comment.body, id)) }
  }
  if (isGitlab(entry)) {
    // 幂等键必须能读回来：读不到 / 被截断时宁可失败，也不冒「重复评论」的风险。
    const result = await fetchGitlabItemComments({
      host: gitlabHostOf(entry), project: entry.repo, number, kind,
      token: gitlabTokenFor(gitlabHostOf(entry)), fetchImpl: deps.fetchImpl,
    })
    if (!result.ok) return { ok: false, error: String(result.error || result.status || 'comment readback failed') }
    if (result.truncated) return { ok: false, error: 'comment readback truncated; refusing to risk a duplicate outbox comment' }
    return { ok: true, found: (result.comments || []).some((comment) => hasOutboxMarker(comment.body, id)) }
  }
  const runImpl = deps.run || run
  for (let page = 1; page <= 5; page += 1) {
    const result = await runImpl('gh', ['api', `repos/${entry.repo}/issues/${number}/comments?per_page=100&page=${page}&sort=created&direction=desc`], { timeoutMs: 20000, env: ghEnv() })
    if (result.code !== 0) return { ok: false, error: redact(result.stderr || result.stdout || 'comment readback failed').slice(0, 200) }
    let comments
    try { comments = JSON.parse(String(result.stdout || '[]')) } catch { return { ok: false, error: 'comment readback is not valid JSON' } }
    if (!Array.isArray(comments)) return { ok: false, error: 'comment readback is not an array' }
    if (comments.some((comment) => hasOutboxMarker(comment.body, id))) return { ok: true, found: true }
    if (comments.length < 100) return { ok: true, found: false }
  }
  return { ok: false, error: 'comment readback truncated; refusing to risk a duplicate outbox comment' }
}

/** 从唤醒文本推导给模型看的事实：repo 与 cause。文本由本插件自己拼，格式稳定。 */
function wakeSourceFacts(text, channel) {
  const body = String(text || '')
  // 两种首行都取：`【主理鱼】owner/name 有 N 条新动态` 与 `【PR 响应】owner/name#88 有 …`。
  const repo = (body.match(/】\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?=[\s#])/) || [])[1]
  // 2026-12-08 对抗审计：以前只认首行 `【PR 响应】`，于是「issue 守里监控到的 PR」
  // （首行仍是 `【主理鱼】`）被判成 `cause:'issue'`，Hub 按 `cause:issue` 规则把它
  // 路由到 issue 会话 —— 对方在 PR 里等回复，会话却在处理 issue。
  // 现在同时看条目行：整批都是 `PR #n` 才算 pr；混合批次保持 issue（不能把一批里
  // 夹着的 issue 丢进 PR 会话）。
  const itemLines = body.split('\n').filter((line) => /^(?:PR )?#\d+ \[/.test(line))
  const allItemsArePr = itemLines.length > 0 && itemLines.every((line) => /^PR #\d+/.test(line))
  const cause = /^【PR 响应】/m.test(body)
    ? 'pr'
    : allItemsArePr ? 'pr'
      : /条新动态/.test(body) ? 'issue' : 'repo'
  // 一个会话可能同时守多个仓库（同会话多守是合法配置），所以 repo 必须带 ——
  // 否则模型只知道「有动静」，不知道该去看哪个仓库。channel 之后加 qq/飞书等渠道。
  //
  // 标签（2026-12-03 补）：目标里的第二级叫「正则/**标签**」，在此之前标签其实走不通 ——
  // wake 正文里明明有 `标签: p1, bug` 这一行（watch.js 的 renderItem 加的），
  // 但 wakeSourceFacts 从没把它提取出来，subject 里只有 channel/repo/cause，
  // 于是「按标签路由」只能靠正则去猜 subject 里不存在的字。
  // 现在把标签放进 source 元数据（labels 字段）：Hub 预设读 source 拼 subject 时就能带上。
  // 注意**路由本身不读 source** —— subject 始终由调用方（预设）构造，这里只负责把事实交出去。
  const labelRe = new RegExp("标签:\\s*([^\\n]+?)(?:\\s+(?:指派|https?):|$)")
  const labelLine = (body.match(labelRe) || [])[1]
  const labels = labelLine
    ? labelLine.split(',').map((x) => x.trim()).filter(Boolean)
    : []
  return {
    ...(channel ? { channel: String(channel) } : null),
    ...(repo ? { repo } : null),
    cause,
    ...(labels.length > 0 ? { labels: labels.join(",") } : null),
  }
}

function wake(ctx, sessionId, text, subagents = null, channel = null, resolvedAgent = undefined) {
  // `resolvedAgent` 由调用方传入时直接用：那是 recoverOrDeferSession() **刚刚替我们把会话挂回来**的
  // 那个 agent（见 pollWithItems 的投递路径）。不传就自己查（队列 flush / 直接调用等路径）。
  //
  // 只查 `agents.get()` 是 2026-12-11 修好第一层之后暴露出来的**第三个判定点**：
  // 上面刚恢复成功、这里又用 `get()` 查一次 —— 宿主 store 里可能还没立刻可见
  // （或者恢复到的是同一个 id 但 store 用了别的 key 形状），于是 wake 仍然返回
  // 「这个会话已经不在宿主里了」，把刚救回来的会话又判死一次。
  // 真机复现：deferReason=busy + wake-failed，事件里能看到 session-recovered 后面紧跟 wake-failed。
  const agents = agentsService(ctx)
  const agent = resolvedAgent || findLiveAgent(agents, sessionId).agent
  if (!agent) return { ok: false, reason: '这个会话已经不在宿主里了 —— 宿主重启过，或这个会话被关掉了；面板里刷新一下，还在就重建这条主理鱼' }

  const allowed = decideWake(agent.status, subagents)
  if (!allowed.ok) return allowed

  // 审核 M1：这是**唯一必进模型上下文**的出口，以前一个字符都不脱敏 ——
  // 全仓 11 个 redact() 调用点全在错误分支上，方向正好反了。
  // issue 标题/评论是外部内容，里面可能带着 token；进了上下文就等于进了日志与训练数据。
  const safeText = redact(text)
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: safeText }],
    // 唤醒是机器注入，不是人说的话：kind 用语义名而不是 'user'，
    // 否则会话里会把它当成人提问（同一类问题见 dsh-gokifu-compact 的 injectionKind）。
    // 只带使用者需要知道的三件事：是注入、盯哪个仓库、什么事件。
    // 插件名/版本/主页属于开发者排障信息，放 watch_status / watch_doctor，不进模型上下文。
    source: { kind: 'superagent-wake', ...wakeSourceFacts(safeText, channel) },
  }
  try {
    if (typeof agent.followup === 'function') {
      agent.followup(message)
      return { ok: true, via: 'followup' }
    }
    if (typeof agent.steer === 'function') {
      agent.steer(message)
      return { ok: true, via: 'steer' }
    }
    const inbox = agent.inbox || (agent.session && agent.session.inbox)
    if (inbox && typeof inbox.append === 'function') {
      inbox.append('next-turn', message)
      return { ok: true, via: 'inbox.append' }
    }
    return { ok: false, reason: '宿主没给这个会话提供投递入口（followup / steer / inbox 都没有）—— 换个宿主版本，或直接在会话里 @ 它' }
  } catch (error) {
    return { ok: false, reason: `throw: ${String((error && error.message) || error)}` }
  }
}



/**
 * 收紧凭证文件权限。
 *
 * Node 文档明确：**on Windows only the write permission can be changed, and the distinction
 * among the permissions of group, owner, or others is not implemented** —— 也就是说
 * 光靠 `mode: 0o600` 在 Windows 上约等于没有保护，同机其他账户仍可能读到 token。
 * 所以在 Windows 上补一条 icacls：断开继承，只给当前用户完全控制。
 * 出处：https://nodejs.org/api/fs.html（fs.chmod 的 Caveats）
 */
let secretsHardened = 'unknown'
// KB: windows-secrets-perms.md —— Windows 上 chmod 0600 保护不了 token，要补 ACL
function hardenSecretsFile(file) {
  if (process.platform !== 'win32') {
    try {
      chmodSync(file, 0o600)
      secretsHardened = 'posix-0600'
    } catch { secretsHardened = 'failed' }
    return secretsHardened
  }
  try {
    const systemRoot = process.env.SystemRoot || process.env.windir
    if (!systemRoot) throw new Error('SystemRoot 未设置')
    // Git Bash 的 /usr/bin/whoami 不支持 /user；明确调用 Windows 版本并只解析 ASCII SID。
    const whoami = join(systemRoot, 'System32', 'whoami.exe')
    const identity = execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'buffer', timeout: 15000 }).toString('latin1')
    const userSid = identity.match(/\bS-\d+(?:-\d+)+\b/i)?.[0]
    if (!userSid) throw new Error('无法读取当前用户 SID')
    // /grant:r 只替换指定主体的 ACE，不会清掉其他显式 ACE。普通组用固定 SID，
    // 同时删除 grant 与 deny，避免本地化名称和预置 deny 让 token 继续暴露或本人也读不到。
    const ordinaryGroups = ['*S-1-5-11', '*S-1-5-32-545', '*S-1-1-0']
    execFileSync('icacls', [
      file, '/inheritance:r', '/grant:r', `*${userSid}:F`,
      '/remove:g', ...ordinaryGroups, '/remove:d', ...ordinaryGroups,
    ], { stdio: 'ignore', timeout: 15000 })
    secretsHardened = 'win32-acl'
  } catch {
    secretsHardened = 'failed'
  }
  return secretsHardened
}


/**
 * token 的权限范围（scopes）。
 *
 * 为什么值得看：GitHub 明确建议「最小权限」——细粒度 token 按端点授予，
 * 而经典 PAT 的 `repo` 一把就是全仓库读写。我们的实现只需要
 * 「读 issue/PR + 写评论和标签」，用 `delete:packages`、`admin:repo_hook` 这类 scope 纯属多余暴露。
 * 出处：https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
 *
 * 探测成本约 0.5 秒（起一个 gh 进程），所以缓存 5 分钟，别在每次 /state 里都跑。
 */
let scopesCache = { at: 0, value: null }
const BROAD_SCOPES = ['delete:packages', 'admin:repo_hook', 'admin:org', 'workflow', 'write:packages', 'admin:public_key']

// KB: token-scopes.md —— token 权限要看得见、也要够窄
async function tokenScopes() {
  if (scopesCache.value && Date.now() - scopesCache.at < 5 * 60 * 1000) return scopesCache.value
  const res = await run('gh', ['api', '-i', 'user'], { timeoutMs: 20000, env: ghEnv() })
  let value = { ok: false, scopes: [], broad: [], error: null, checkedAt: new Date().toISOString() }
  if (res.code !== 0) {
    value.error = redact(res.stderr).slice(0, 160)
  } else {
    const text = String(res.stdout || '')
    const line = text.split(String.fromCharCode(10)).find((l) => l.toLowerCase().startsWith('x-oauth-scopes:'))
    const raw = line ? line.slice('x-oauth-scopes:'.length).trim() : ''
    const scopes = raw ? raw.split(',').map((v) => v.trim()).filter(Boolean) : []
    value = {
      ok: true,
      scopes,
      broad: scopes.filter((scope) => BROAD_SCOPES.includes(scope)),
      error: null,
      checkedAt: new Date().toISOString(),
    }
  }
  scopesCache = { at: Date.now(), value }
  return value
}


/**
 * 新增守之前的即时体检：仓库在不在、能不能写、有没有 issue。
 *
 * 为什么放在这里：`probeAccess` 是后台跑的，客户要等到下一次 /state 才看到提示；
 * 而"填错仓库名"是最常见的输入错误，应该在点「添加」那一刻就说。
 *
 * 依据：`GET /repos/{owner}/{repo}` 对不存在的仓库（或无权访问的私有仓库）返回 404 ——
 * 官方文档把这两种情况归为同一个响应，所以文案要一起说「不存在或没有权限」。
 * 出处：https://docs.github.com/en/rest/repos/repos#get-a-repository
 *
 * 注意：**只产出警告，不阻止创建** —— 网络抖动不该让客户没法添加；
 * 测试环境（DSH_SUPERAGENT_NO_POLL=1）直接跳过，避免单测依赖网络。
 */
async function precheckRepo(repo, provider = 'github', host = '') {
  const warnings = []
  if (process.env.DSH_SUPERAGENT_NO_POLL === '1') return { warnings, skipped: true }
  // HikLink 不是仓库：既不能走 `gh api repos/...`（chatNo 会被拼成仓库路径），
  // 也没有 404 可解释。这里只确认「取票能用 + 会话看得见」，顺手把 maxId 带回去当基线。
  if (provider === 'hiklink') {
    try {
      const minted = await hiklinkTokenSource().getToken()
      if (!minted || minted.ok !== true) {
        warnings.push('HikLink 取票失败（' + String((minted && minted.code) || 'unknown') + '）：先在 HiWork 里登录保存口令，或设置 HIKLINK_TOKEN')
        return { warnings }
      }
      const detail = await getChatDetail(minted.token, repo)
      if (detail.ok) {
        const onlyMe = detail.chat.type === 'FILE_HELPER'
        if (onlyMe) warnings.push('这是文件传输助手（只有你自己发的消息）：按「给自己发消息」处理，照常叫醒')
        return {
          warnings,
          access: 'HikLink 会话「' + detail.chat.name + '」（' + detail.chat.type + '），当前最大序号 ' + (detail.chat.maxId ?? '?'),
          hiklinkMaxId: detail.chat.maxId ?? null,
          hiklinkChatName: detail.chat.name,
        }
      }
      warnings.push(detail.code === 'hiklink_upstream_rejected' || detail.code === 'hiklink_auth_required'
        ? 'HikLink 不让看这个会话（编号 ' + repo + ' 写错，或这个账号不在会话里）'
        : '添加前没能确认 HikLink 会话（' + String(detail.error || detail.code).slice(0, 80) + '），稍后会在面板里再次探测。')
      return { warnings }
    } catch {
      return { warnings }
    }
  }
  // GitLab 项目不能走 `gh api repos/...`（必然 404，还会把「不存在」写进警告）
  if (provider === 'gitlab') {
    try {
      const gitlabHost = String(host || GITLAB_DEFAULT_HOST)
      const res = await gitlabProject({ host: gitlabHost, project: repo, token: gitlabTokenFor(gitlabHost) })
      if (res.ok) {
        const access = mapGitlabRepoAccess(repo, res.data || {})
        const note = repoStructureNote({
          repo,
          hasIssues: access.hasIssues,
          archived: access.archived,
          disabled: access.disabled,
          fork: access.fork,
          parent: access.parent,
          push: access.push,
          private: access.private,
        })
        if (note) warnings.push(note)
        return { warnings, access }
      }
      const status = Number(res.status) || 0
      if (status === 401 || status === 403) warnings.push('GitLab token 无效或没权限（设置 → 凭证里重新填一次这台实例的令牌）')
      else if (status === 404) warnings.push('GitLab 项目 ' + repo + ' 不存在，或 token 看不到这个私有项目（自建实例还要确认 host 写对了）')
      else warnings.push('添加前没能确认这个 GitLab 项目（' + String(res.error || status).slice(0, 80) + '），稍后会在面板里再次探测。')
      return { warnings }
    } catch {
      return { warnings }
    }
  }
  // Gitee 仓库不能走 `gh api repos/...`（必然 404，还会把「不存在」写进警告）
  if (provider === 'gitee') {
    try {
      const res = await giteeRepo({ repo, token: String(readSecrets().giteeToken || '') })
      if (res.ok) {
        const access = mapGiteeRepoAccess(repo, res.data || {})
        const note = repoStructureNote({
          repo,
          hasIssues: access.hasIssues,
          archived: access.archived,
          disabled: access.disabled,
          fork: access.fork,
          parent: access.parent,
          push: access.push,
          private: access.private,
        })
        if (note) warnings.push(note)
        return { warnings, access }
      }
      const status = Number(res.status) || 0
      if (status === 401 || status === 403) warnings.push('Gitee token 无效或没权限（设置 → 凭证里重新填一次）')
      else if (status === 404) warnings.push('Gitee 仓库 ' + repo + ' 不存在，或 token 看不到这个私有仓库')
      else warnings.push('添加前没能确认这个 Gitee 仓库（' + String(res.error || status).slice(0, 80) + '），稍后会在面板里再次探测。')
      return { warnings }
    } catch {
      return { warnings }
    }
  }
  const res = await run('gh', ['api', 'repos/' + repo, '--jq',
    '{push: .permissions.push, hasIssues: .has_issues, archived: .archived, disabled: .disabled, private: .private, fork: .fork, parent: (.parent.full_name // null)}',
  ], { timeoutMs: 10000, env: ghEnv() })
  if (res.code !== 0) {
    const detail = redact(res.stderr)
    if (detail.includes('404')) {
      let hint = ''
      // 只在 404 之后才搜一次：search 池是 30 次/分钟（core 是 5000），不能滥用
      const name = repo.split('/')[1] || repo
      if (name.length >= 5) {
        const search = await run('gh', ['api', 'search/repositories?q=' + encodeURIComponent(name + ' in:name') + '&per_page=5', '--jq', '.items[].full_name'],
          { timeoutMs: 10000, env: ghEnv() })
        if (search.code === 0) {
          const picked = pickSuggestion(repo, String(search.stdout || '').split(String.fromCharCode(10)).map((v) => v.trim()).filter(Boolean))
          if (picked) hint = ' 是不是想填 ' + picked + '？'
        }
      }
      warnings.push('仓库 ' + repo + ' 不存在，或当前 token 没有访问权限 —— 先确认名字（owner/name）与权限。' + hint)
      return { warnings, notFound: true }
    }
    warnings.push('添加前没能确认这个仓库（' + detail.slice(0, 100) + '），稍后会在面板里再次探测。')
    return { warnings }
  }
  let info = {}
  try { info = JSON.parse(res.stdout) } catch { return { warnings } }
  const note = repoStructureNote({
    repo,
    hasIssues: info.hasIssues !== false,
    archived: info.archived === true,
    disabled: info.disabled === true,
    fork: info.fork === true,
    parent: info.parent || null,
    push: info.push === true,
    private: info.private === true,
  })
  if (note) warnings.push(note)
  return { warnings, access: { repo, push: info.push === true, private: info.private === true, fork: info.fork === true, hasIssues: info.hasIssues !== false, archived: info.archived === true, disabled: info.disabled === true, parent: info.parent || null, checkedAt: new Date().toISOString() } }
}

/** 隔离区占用：客户长期运行会攒下一堆一次性 worktree，面板上得看得见。 */
function isolationReport(entries) {
  const roots = new Map()
  for (const entry of entries) {
    if (!entry || entry.isolated !== true || !entry.workdir) continue
    roots.set(entry.workdir, true)
  }
  let totalBytes = 0
  const list = []
  for (const workdir of roots.keys()) {
    const base = String(workdir).replace(/[\/]+$/, '') + '/.dsh-zhuli'
    let count = 0
    let bytes = 0
    try {
      for (const name of readdirSync(base)) {
        const full = base + '/' + name
        count += 1
        bytes += dirSize(full, 2)
      }
    } catch { /* 目录还没有就是 0 */ }
    totalBytes += bytes
    list.push({ workdir, count, bytes })
  }
  return { roots: list, totalBytes }
}

/** 递归算目录大小（深度有上限，够用来判断"是不是涨到几百 MB 了"）。 */
function dirSize(path, depth) {
  if (depth <= 0) return 0
  let total = 0
  let items = []
  try { items = readdirSync(path, { withFileTypes: true }) } catch { return 0 }
  for (const item of items) {
    const full = path + '/' + item.name
    if (item.isDirectory()) total += dirSize(full, depth - 1)
    else {
      try { total += statSync(full).size } catch {}
    }
  }
  return total
}


/**
 * 取一批 issue 的「最后评论」。并发跑、短超时、最多 3 条、失败静默 ——
 * 多出来的 API 调用只在这几种条件下发生，别让它变成常态开销。
 */


/**
 * 已安装版本 vs 已加载版本。
 *
 * `SERVER_VERSION` 是**当前进程里加载的代码**的版本；磁盘上 package.json 的 version 是
 * **装好的**版本。两者不同 = 「文件换了，但宿主还在跑老模块」—— 这正是本机反复出现的情况
 * （client 热重载会生效，服务端不会，界面上看不出来）。
 */
function installedVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : null
  } catch { return null }
}

/** 当前 token 对应的账号（判断"最后一条评论是不是我们自己发的"）。缓存 10 分钟。 */
// 两家各自的登录名要分开缓存：Gitee 守拿 GitHub 的 login 去比，自回声判定永远不成立。
let viewerCache = { github: { at: 0, login: null }, gitee: { at: 0, login: null } }
/**
 * 当前凭证对应的账号（判断「最后一条评论是不是我们自己发的」）。
 *
 * 缓存键必须**按 host 分开**：自建 GitLab 与 gitlab.com 是两个账号体系，
 * 拿一台的 username 去比另一台的评论，自回声判定会永远不成立（每轮叫醒自己）。
 */
async function viewerLogin(provider = 'github', host = '') {
  const kind = providerKind(provider)
  const key = kind === PROVIDERS.GITLAB
    ? 'gitlab:' + String(host || GITLAB_DEFAULT_HOST).trim().toLowerCase().replace(/\/+$/, '')
    : kind
  const cached = viewerCache[key] || { at: 0, login: null }
  if (cached.login && Date.now() - cached.at < 10 * 60 * 1000) return cached.login
  let login = ''
  try {
    if (kind === PROVIDERS.GITEE) {
      const res = await giteeWhoami({ token: String(readSecrets().giteeToken || '') })
      if (res.ok && res.data && res.data.login) login = String(res.data.login)
    } else if (kind === PROVIDERS.GITLAB) {
      // GitLab 的 /user 用 `username`（不是 login）；issue 条目里归一后也是这个值。
      const res = await gitlabWhoami({ host: key.slice('gitlab:'.length), token: gitlabTokenFor(key.slice('gitlab:'.length)) })
      if (res.ok && res.data && res.data.username) login = String(res.data.username)
    } else {
      const res = await run('gh', ['api', 'user', '--jq', '.login'], { timeoutMs: 12000, env: ghEnv() })
      if (res.code === 0) login = String(res.stdout || '').trim()
    }
  } catch { /* 拿不到就退回上一次的缓存 */ }
  if (login) viewerCache[key] = { at: Date.now(), login }
  return login || cached.login
}

/**
 * 取单个 PR 的最新评论 id：`watch_pr_ack` 不传 commentId 时，用它把水位推到「最新」。
 *
 * ⚠️ 2026-12-02 真机：GitHub 分支原来写的是
 * `...?per_page=1&sort=created&direction=desc` 再取 `comments[0]`，注释还写着
 * 「按创建时间倒序 → [0] 就是最新」。**这是错的** —— `GET /repos/{o}/{r}/issues/{n}/comments`
 * **不支持** `sort` / `direction`（参数被静默忽略，永远按 created **升序**返回），
 * 所以 `per_page=1` 拿到的是**最早**一条评论。
 * 后果：`watch_pr_ack` 不传 commentId 时把评论水位推到最旧 → 下一轮把整个 PR 的评论重报一遍。
 * 实证（2026-12-02，`iJetLi/dsh-providers-hub#191`）：
 *   `comments?per_page=100` 的最后一条是 `Endericedragon 2026-12-02T08:45:15Z`，
 *   而 `comments?per_page=1&sort=created&direction=desc` 的第 1 条是 `iJetLi 2026-11-28T13:54:47Z`。
 * 正确做法与 `lastCommentArgs` 一致：拉全部页，取**最后一行**（`--paginate` 会对每页各输出一次）。
 */
async function fetchLatestPrCommentId(repo, number, provider, token = '') {
  if (provider === 'gitee') {
    // Gitee 同样按 created 升序返回；id 单调递增，取最大值才是「最新」。
    const res = await fetchGiteePrComments({ repo, token, number })
    if (!res.ok) return { ok: false, error: res.error || ('status ' + res.status) }
    let max = 0
    for (const comment of res.comments || []) {
      const id = Number(comment && comment.id)
      if (Number.isFinite(id) && id > max) max = id
    }
    return { ok: true, id: max > 0 ? max : null }
  }
  const res = await run('gh', [
    'api', `repos/${repo}/issues/${number}/comments?per_page=100`,
    '--paginate', '--jq', '.[-1].id',
  ], { timeoutMs: 45000, env: ghEnv() })
  if (res.code !== 0) {
    const msg = String(res.stderr || res.stdout || '').trim().slice(0, 200)
    return { ok: false, error: msg || ('gh exit ' + res.code) }
  }
  // 区分「确实没有评论」与「拿不到」：
  // - jq 对空数组输出一个字面量 `null` → 真的没有评论（id=null，调用方按「没什么可 ack」处理）；
  // - 输出为空 / 全是空白 → 这条请求没拿到数据（离线、被代理吞、gh 异常）→ 必须报错，不能瞎推水位。
  const raw = String(res.stdout || '').trim()
  if (!raw) return { ok: false, error: '最新评论的返回为空' }
  const id = latestIdFromJqLines(raw)
  if (id === null && raw !== 'null') return { ok: false, error: '拿不到最新评论 id' }
  return { ok: true, id }
}

async function fetchLastComments(repo, items, maxItems = 3, options = {}) {
  // Gitee / GitLab：没有 GraphQL 批量，逐条 REST。条数本来就只取前 3 条，代价可接受。
  // 两家的条目不一定带 comments 计数，所以这里不按计数过滤，直接取前几条。
  if (options.provider === 'gitee' || options.provider === 'gitlab') {
    const kind = options.provider
    const host = String(options.host || GITLAB_DEFAULT_HOST)
    const selfLogin = await viewerLogin(kind, host)
    const picks = (items || []).slice(0, maxItems)
    await Promise.all(picks.map(async (item) => {
      try {
        const info = kind === 'gitlab'
          ? await fetchGitlabLastComment({ host, project: repo, token: String(options.token || ''), item, selfLogin })
          : await fetchGiteeLastComment({ repo, token: String(options.token || ''), item, selfLogin })
        if (info && info.login) item.lastComment = info
      } catch { /* 少一行信息，不阻断唤醒 */ }
    }))
    return
  }
  const targets = (items || []).filter((item) => Number(item.comments) > 0).slice(0, maxItems)
  if (targets.length === 0) return
  const me = await viewerLogin()
  const mark = (item, info) => {
    item.lastComment = {
      login: info.login,
      at: info.at,
      self: Boolean(me && String(info.login).toLowerCase() === me.toLowerCase()),
      // 评论里的图（GraphQL / REST 两条路径都提取）：唤醒文本只显示「最后评论: @x 时间」，
      // 图片必须靠这里带出来，否则正文纯文字、截图在评论里的 issue 永远读不到图。
      images: Array.isArray(info.images) ? info.images : [],
    }
  }
  // 首选：一次 GraphQL 批量（N 条评论 → 1 个请求）
  try {
    const [owner, name] = String(repo).split('/')
    const query = buildCommentBatchQuery(targets.length)
    const args = ['api', 'graphql', '-f', 'query=' + query, '-F', 'owner=' + owner, '-F', 'name=' + name]
    targets.forEach((item, i) => args.push('-F', 'n' + i + '=' + item.number))
    const res = await run('gh', args, { timeoutMs: 15000, env: ghEnv() })
    // 有 errors 但 data 有值时仍然可用（别的 issue 不存在不影响这一条）
    const payload = JSON.parse(String(res.stdout || '{}'))
    const parsed = parseCommentBatch(payload)
    let hit = 0
    for (const item of targets) {
      const info = parsed[String(item.number)]
      if (!info) continue
      if (info.login) mark(item, info)
      if (Array.isArray(info.linked) && info.linked.length > 0) item.linkedPr = info.linked
      hit += 1
    }
    if (hit > 0) return
  } catch { /* 落到 REST 兜底 */ }
  // 兜底：逐条 REST（GraphQL 不可用时仍要能工作）
  await Promise.all(targets.map(async (item) => {
    try {
      const res = await run('gh', lastCommentArgs(repo, item.number), { timeoutMs: 12000, env: ghEnv() })
      if (res.code !== 0) return
      const parsed = parseLastComment(res.stdout)
      if (parsed) mark(item, parsed)
    } catch { /* 少一行信息，不阻断唤醒 */ }
  }))
}

/**
 * onlyNewComments 的严格评论探针。
 *
 * 与 fetchLastComments 的展示用途不同：这里必须区分「确实没有评论」和「没查成功」。
 * 每个条目的结果是 { ok, at }；at 为 null 只表示两类目标接口都成功且都没有评论。
 */
function validCommentTime(value) {
  const text = String(value || '')
  return text && Number.isFinite(Date.parse(text)) ? text : null
}

function newestCommentTime(times) {
  const valid = times.map(validCommentTime).filter(Boolean)
  if (valid.length === 0) return null
  return valid.reduce((latest, at) => Date.parse(at) > Date.parse(latest) ? at : latest)
}

function combineCommentResults(...results) {
  if (results.some((result) => !result || result.ok !== true)) return { ok: false, at: null }
  const at = newestCommentTime(results.map((result) => result.at))
  const newest = results.filter((result) => result.at === at && result.id !== undefined && result.id !== null).at(-1)
  const counts = results.map((result) => Number(result.count)).filter((count) => Number.isFinite(count) && count >= 0)
  return {
    ok: true,
    at,
    ...(newest ? { id: newest.id } : {}),
    ...(counts.length > 0 ? { count: counts.reduce((sum, count) => sum + count, 0) } : {}),
    channels: results.map((result) => ({ at: result.at || null, count: result.count ?? null })),
  }
}

async function githubDiscussionRest(repo, item, ghRun) {
  try {
    const res = await ghRun('gh', lastCommentArgs(repo, item.number), { timeoutMs: 12000, env: ghEnv() })
    if (res.code !== 0) return { ok: false, at: null }
    const text = String(res.stdout || '')
    const parsed = parseLastComment(text)
    if (parsed) {
      const at = validCommentTime(parsed.at)
      return at ? { ok: true, at } : { ok: false, at: null }
    }
    // lastCommentArgs 的 --jq 对空页输出 null；只有这种输出才代表真的无评论。
    const lines = text.split(/\r\n|\n|\r/).map((line) => line.trim()).filter(Boolean)
    if (lines.length > 0 && lines.every((line) => line === 'null')) return { ok: true, at: null }
    // 删除账号的评论 login 可能为空，parseLastComment 为展示会省略；过滤仍可使用它的时间。
    const last = lines.at(-1)
    try {
      const raw = JSON.parse(last)
      const at = validCommentTime(raw && raw.at)
      return at ? { ok: true, at } : { ok: false, at: null }
    } catch {
      return { ok: false, at: null }
    }
  } catch {
    return { ok: false, at: null }
  }
}

async function githubDiscussionTimes(repo, items, ghRun) {
  const out = new Map()
  const [owner, name] = String(repo).split('/')
  for (let offset = 0; offset < items.length; offset += 10) {
    const targets = items.slice(offset, offset + 10)
    const fallback = new Set(targets)
    try {
      const query = buildCommentBatchQuery(targets.length)
      const args = ['api', 'graphql', '-f', 'query=' + query, '-F', 'owner=' + owner, '-F', 'name=' + name]
      targets.forEach((item, i) => args.push('-F', 'n' + i + '=' + item.number))
      const res = await ghRun('gh', args, { timeoutMs: 15000, env: ghEnv() })
      if (res.code !== 0) throw new Error('graphql failed')
      const payload = JSON.parse(String(res.stdout || '{}'))
      const repository = payload && payload.data && payload.data.repository
      if (!repository || typeof repository !== 'object') throw new Error('graphql repository missing')
      // 复用展示链的批量 parser；同时直接检查原始 alias，以区分空评论与缺失/失败 alias。
      const parsed = parseCommentBatch(payload)
      targets.forEach((item, i) => {
        const raw = repository['i' + i]
        const nodes = raw && raw.comments && raw.comments.nodes
        if (!raw || !Array.isArray(nodes)) return
        if (nodes.length === 0) {
          out.set(String(item.number), { ok: true, at: null, count: 0 })
          fallback.delete(item)
          return
        }
        const info = parsed[String(item.number)]
        const rawLast = nodes[nodes.length - 1]
        const at = validCommentTime(info && info.at ? info.at : rawLast && rawLast.createdAt)
        if (!at) return
        out.set(String(item.number), {
          ok: true,
          at,
          ...(rawLast && rawLast.databaseId ? { id: rawLast.databaseId } : {}),
          ...(Number.isFinite(Number(raw.comments && raw.comments.totalCount)) ? { count: Number(raw.comments.totalCount) } : {}),
        })
        fallback.delete(item)
      })
    } catch { /* 整批失败时下面逐条 REST 重试 */ }
    await Promise.all([...fallback].map(async (item) => {
      out.set(String(item.number), await githubDiscussionRest(repo, item, ghRun))
    }))
  }
  return out
}

async function githubReviewTime(repo, item, ghRun) {
  try {
    // PR 行内 review comments 不在 issue discussion GraphQL 里，必须另查 pulls 端点。
    // 与 issue comments 不同，这个端点支持 sort=created&direction=desc。
    const path = `repos/${repo}/pulls/${item.number}/comments?per_page=100&sort=created&direction=desc`
    const res = await ghRun('gh', ['api', path], { timeoutMs: 12000, env: ghEnv() })
    if (res.code !== 0) return { ok: false, at: null }
    const data = JSON.parse(String(res.stdout || ''))
    if (!Array.isArray(data)) return { ok: false, at: null }
    if (data.length === 0) return { ok: true, at: null, count: 0 }
    const times = data.map((comment) => comment && comment.created_at)
    if (times.some((at) => !validCommentTime(at))) return { ok: false, at: null }
    return { ok: true, at: newestCommentTime(times), count: data.length, id: data[0] && data[0].id }
  } catch {
    return { ok: false, at: null }
  }
}

async function restCommentTime(entry, item, fetchImpl) {
  try {
    const token = restTokenFor(entry)
    // GitLab 的讨论与评审评论（discussions）本轮不覆盖：issue / MR 的普通 notes 都走
    // 同一个端点，normalize 时已把 MR 标成 pull_request；MR 的代码行评论是另一套
    // discussions 接口，属 phase 2。
    const discussion = isGitlab(entry)
      ? await fetchGitlabLastComment({
        host: gitlabHostOf(entry), project: entry.repo, token, item, fetchImpl, withStatus: true,
      })
      : await fetchGiteeLastComment({
        repo: entry.repo, token, item, fetchImpl, withStatus: true,
      })
    if (!discussion.ok || discussion.truncated) return { ok: false, at: null }
    const discussionAt = discussion.comment ? validCommentTime(discussion.comment.at) : null
    if (discussion.comment && !discussionAt) return { ok: false, at: null }
    if (!item.pull_request || isGitlab(entry)) return {
      ok: true, at: discussionAt, count: Number(item.comments) || 0,
      channels: [{ at: discussionAt, count: Number(item.comments) || 0 }],
    }
    const review = await fetchGiteePrComments({
      repo: entry.repo, token, number: item.number, perPage: 100, fetchImpl,
    })
    if (!review.ok) return { ok: false, at: null }
    const reviewTimes = (review.comments || []).map((comment) => comment.createdAt)
    if (reviewTimes.some((at) => !validCommentTime(at))) return { ok: false, at: null }
    return {
      ok: true,
      at: newestCommentTime([discussionAt, ...reviewTimes]),
      count: (Number(item.comments) || 0) + (review.comments || []).length,
      id: (review.comments || []).reduce((max, comment) => Math.max(max, Number(comment.id) || 0), 0) || undefined,
      channels: [
        { at: discussionAt, count: Number(item.comments) || 0 },
        { at: newestCommentTime(reviewTimes), count: (review.comments || []).length },
      ],
    }
  } catch {
    return { ok: false, at: null }
  }
}

async function collectCommentTimes(entry, items, deps = {}) {
  const out = new Map()
  if (isRestProvider(entry)) {
    const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch
    await Promise.all(items.map(async (item) => {
      out.set(String(item.number), await restCommentTime(entry, item, fetchImpl))
    }))
    return out
  }
  const ghRun = typeof deps.ghRun === 'function' ? deps.ghRun : run
  const discussions = await githubDiscussionTimes(entry.repo, items, ghRun)
  await Promise.all(items.map(async (item) => {
    const rawDiscussion = discussions.get(String(item.number)) || { ok: false, at: null }
    const discussion = { ...rawDiscussion, count: rawDiscussion.count ?? (Number(item.comments) || 0) }
    const review = item.pull_request ? await githubReviewTime(entry.repo, item, ghRun) : { ok: true, at: null }
    out.set(String(item.number), combineCommentResults(discussion, review))
  }))
  return out
}

/** 一次最多读多少条：50 = 原生分页上限，也够覆盖 30 秒间隔里人类聊天的量。 */
const HIKLINK_WINDOW = 50
/** 限流退避文案只写一处：工具/面板/日志里说的必须是同一句话。 */
const HIKLINK_RATE_LIMIT_NOTE = '被 HikLink 限流，等 60 秒'
/** 窗口截断的说明也同理（同一批消息可能被叫醒文案和日志各引用一次）。 */
const hiklinkSkippedNote = (skipped) => '有 ' + skipped + ' 条更早的消息没逐条投递（窗口 ' + HIKLINK_WINDOW + ' 条）'

/**
 * HikLink 轮询：把「会话里的新消息」变成条目，再交给共用的判定/唤醒管线（pollWithItems）。
 *
 * 三个与仓库守不同的地方：
 *   1. **条目编号就是 seqId**（会话内单调），所以「新不新」不需要 ETag / since，
 *      读 [lastSeq+1, maxId] 这一段即可；去重仍然交给 `obs` 行（ack/投递都写在行上），
 *      这样忙、限流、失败重试都不会丢消息。
 *   2. **自己发的消息要滤掉**：ack 的回复会作为新消息回来，不过滤就会自己叫醒自己
 *      （GitHub 那边靠「最后一条评论是本人」的抑制逻辑，这里没有评论接口，只能按 uid 比）。
 *   3. **首次轮询只建基线**，不把历史消息全投一遍 —— 用户建守的意图是「从现在起看」。
 */
async function pollHiklinkOnce(ctx, entry, baseMs, brand = null, deps = {}) {
  const chatNo = String(entry.repo || '')
  const minted = await hiklinkTokenSource().getToken()
  if (!minted || minted.ok !== true) {
    const code = String((minted && minted.code) || 'hiklink_unavailable')
    entry.lastPoll = new Date().toISOString()
    if (code === 'hiklink_rate_limited') {
      entry.nextAt = new Date(Date.now() + 60 * 1000).toISOString()
      entry.lastDeferred = HIKLINK_RATE_LIMIT_NOTE
      entry.deferReason = 'ratelimit'
      entry.lastError = null
      noteEvent(entry, 'ratelimit', entry.lastDeferred)
      return
    }
    setEntryError(entry, 'HikLink 取票失败（' + (minted && minted.error || code) + '）')
    if (code !== 'hiklink_unavailable') entry.needsReauth = true
    bumpFailure(entry, baseMs)
    return
  }
  const detail = await getChatDetail(minted.token, chatNo)
  entry.lastPoll = new Date().toISOString()
  if (!detail.ok) {
    if (detail.code === 'hiklink_rate_limited') {
      entry.nextAt = new Date(Date.now() + 60 * 1000).toISOString()
      entry.lastDeferred = HIKLINK_RATE_LIMIT_NOTE
      entry.deferReason = 'ratelimit'
      noteEvent(entry, 'ratelimit', entry.lastDeferred)
      return
    }
    setEntryError(entry, ('HikLink 读会话失败：' + String(detail.error || detail.code)).slice(0, 300))
    if (detail.code === 'hiklink_auth_required' || detail.code === 'hiklink_token_expired') entry.needsReauth = true
    bumpFailure(entry, baseMs)
    return
  }
  entry.chatName = detail.chat.name
  const maxId = Number(detail.chat.maxId) || 0
  // 首次：只记基线。没有这一步，建守那一刻会把会话里几十条历史全投给会话。
  if (!Number.isFinite(Number(entry.hiklinkLastSeq))) {
    entry.hiklinkLastSeq = maxId
    entry.lastError = null
    entry.needsReauth = false
    entry.consecutiveFailures = 0
    entry.nextAt = null
    entry.lastDeferred = '已建立基线（序号 ' + maxId + '）：只投递之后的新消息'
    entry.deferReason = 'baseline'
    noteEvent(entry, 'baseline', entry.lastDeferred)
    persistEntry(entry)
    return
  }
  const last = Number(entry.hiklinkLastSeq) || 0
  if (maxId <= last) {
    entry.lastError = null
    entry.needsReauth = false
    entry.consecutiveFailures = 0
    entry.nextAt = null
    entry.lastDeferred = '没有新消息'
    entry.deferReason = 'unchanged'
    noteEvent(entry, 'unchanged', entry.lastDeferred)
    return
  }
  // 停机/限流期间可能攒了很多：只读最近一窗（50 条），更早的计数说清楚，别静默丢。
  const begin = Math.max(last + 1, maxId - HIKLINK_WINDOW + 1)
  const skipped = begin > last + 1 ? begin - last - 1 : 0
  const range = await readMessageRange(minted.token, chatNo, begin, maxId)
  if (!range.ok) {
    if (range.code === 'hiklink_rate_limited') {
      entry.nextAt = new Date(Date.now() + 60 * 1000).toISOString()
      entry.lastDeferred = HIKLINK_RATE_LIMIT_NOTE
      entry.deferReason = 'ratelimit'
      noteEvent(entry, 'ratelimit', entry.lastDeferred)
      return
    }
    setEntryError(entry, ('HikLink 读消息失败：' + String(range.error || range.code)).slice(0, 300))
    bumpFailure(entry, baseMs)
    return
  }
  const self = String(tokenUsername(minted.token) || '').toLowerCase()
  // 自己发的消息默认不算「有人找我」：ack 的回复会作为新消息回来，不过滤就会自己叫醒自己。
  // 但**文件传输助手**这类会话天生只有自己 —— 一律过滤等于建完永不叫醒，
  // 所以那里默认放开；想在任何会话里都放开就 includeSelf:true。
  const skipSelf = entry.includeSelf !== true && detail.chat.type !== 'FILE_HELPER'
  const items = range.items
    .filter((message) => message.removed !== true)
    .filter((message) => !skipSelf || !self || String(message.senderUsername || '').toLowerCase() !== self)
    .map(mapMessageToItem)
    .filter((item) => Number(item.number) > last)
  entry.hiklinkPendingMax = maxId
  if (items.length === 0) {
    entry.hiklinkLastSeq = maxId
    entry.lastError = null
    entry.needsReauth = false
    entry.consecutiveFailures = 0
    entry.nextAt = null
    entry.lastDeferred = skipped > 0 ? hiklinkSkippedNote(skipped) : '只有自己发的/已撤回的消息，不用处理'
    entry.deferReason = 'unchanged'
    noteEvent(entry, 'unchanged', entry.lastDeferred)
    return
  }
  if (skipped > 0) noteEvent(entry, 'partial', hiklinkSkippedNote(skipped))
  // 交给共用管线：判定、上限、会话存活、投递、水位都走同一份实现，HikLink 只是换了「怎么取条目」。
  return pollWithItems(ctx, entry, baseMs, { status: 200, etag: null, body: JSON.stringify(items) }, brand, deps)
}

async function pollOnce(ctx, entry, baseMs, brand = null) {
  // 活跃时段要**在拉 API 之前**判断：以前放在后面，夜里照样每 N 秒打一次 GitHub，纯浪费。
  // 不在时段内就把下一次轮询安排到"开门那一刻"，攒着的条目不会多等一个周期。
  if (entry.activeHours && !inActiveHours(entry.activeHours)) {
    const wait = msUntilActiveWindow(entry.activeHours)
    // 时段外不轮询：顺手清掉旧错误（否则面板会一直显示一条永不消停的「异常」）
    enterActiveHoursDefer(entry, wait, entry.activeHours)
    noteEvent(entry, 'defer', entry.lastDeferred)
    return
  }
  if (isHiklink(entry)) return pollHiklinkOnce(ctx, entry, baseMs, brand)
  // 条件请求：带上上次的 ETag，没变化时 GitHub 回 304，且**不计入**速率限制
  // ── Gitee / GitLab 分支 ───────────────────────────────────────────────────
  // 两家都没有 gh CLI、没有 GraphQL、没有 ETag 条件请求；用各自的 REST 拉一页，
  // 在 lib/gitee.js / lib/gitlab.js 里归一成和 GitHub 一样的条目形状，
  // 下面所有筛选/唤醒逻辑共用（差异只剩平台名与「未变化」措辞）。
  if (isRestProvider(entry)) {
    const platform = restPlatformName(entry)
    // 没有 ETag，就用 `since` 只取「上次水位之后更新过」的条目 —— 省的是每轮的解析与带宽。
    // 安全边际 30 分钟：宁可多读一轮，也不能因为时钟偏差漏掉一条。首次轮询没有水位，仍然全量。
    const sinceIso = (() => {
      // onlyNewComments 首次/失败重试不能拿 lastPoll 当水位：评论探针失败时 lastPoll 仍会前进，
      // 但那条旧 updated_at 的条目下一轮仍必须回到候选集。普通模式保持原 since 语义。
      const base = (entry.filters && entry.filters.onlyNewComments ? null : entry.lastPoll)
      if (!base) return ''
      const t = Date.parse(base)
      if (!Number.isFinite(t)) return ''
      return new Date(Math.max(0, t - 30 * 60 * 1000)).toISOString()
    })()
    const listed = isGitlab(entry)
      ? await listGitlabItems({ host: gitlabHostOf(entry), project: entry.repo, token: restTokenFor(entry), perPage: 20, since: sinceIso })
      : await listGiteeItems({ repo: entry.repo, token: restTokenFor(entry), perPage: 20, since: sinceIso })
    entry.lastPoll = new Date().toISOString()
    if (!listed.ok) {
      const status = Number(listed.status) || 0
      // 401 = token 问题（不会自己好）；**403 要先看正文**：Gitee 的限流回的就是 403
      // `403 Forbidden (Rate Limit Exceeded)`，判成 auth 会让客户去重生成 token，实际只要等（审核 G1）。
      const rateLimited = status === 403 && /rate limit|too many/i.test(String(listed.error || ''))
      const kind = status === 401 || (status === 403 && !rateLimited) ? 'auth'
        : rateLimited || status === 429 ? 'ratelimit'
          : status === 404 ? 'notfound' : 'network'
      const tokenHint = isGitlab(entry) ? '在设置里填这台 GitLab 的访问令牌' : '在设置里填 Gitee 私人令牌'
      const hint = kind === 'auth' ? '（' + platform + ' token 无效或没权限：' + tokenHint + '）'
        : kind === 'ratelimit' ? '（被 ' + platform + ' 限流：下一轮再试）'
          : kind === 'notfound' ? '（' + platform + (isGitlab(entry)
            ? ' 项目不存在，或 token 看不到这个私有项目（自建实例还要确认 host 写对了）'
            : ' 仓库不存在，或 token 看不到这个私有仓库') + '）'
            : '（连不上 ' + platform + '：' + String(listed.error || '').slice(0, 80) + '）'
      if (kind === 'ratelimit') {
        entry.nextAt = new Date(Date.now() + 60 * 1000).toISOString()
        entry.lastDeferred = '被 ' + platform + ' 限流，等 60 秒'
        entry.deferReason = 'ratelimit'
        entry.lastError = null
        noteEvent(entry, 'ratelimit', entry.lastDeferred)
        return
      }
      setEntryError(entry, (platform + ' ' + (status || '请求失败') + hint).slice(0, 300))
      if (kind === 'auth') entry.needsReauth = true
      bumpFailure(entry, baseMs)
      return
    }
    // 一半成功（issue 拿到、PR 没拿到）要说出来，否则客户以为 PR 一条都没有
    if (listed.partial) noteEvent(entry, 'partial', platform + ' ' + (listed.partial === 'pulls' ? 'MR/PR' : 'issue') + ' 列表这一轮没拿到')
    // 审核 G3：一页满了 = 可能被截断。这一轮**不推进水位**，否则被截掉的那些永远不再出现
    // （停机恢复/首次轮询时最危险：攒了 30 条只看到 20 条，另外 10 条静默丢掉）。
    if (listed.truncated) {
      noteEvent(entry, 'partial', platform + ' 列表满了一页（可能被截断）：这一轮不推进水位，下一轮接着读')
      entry.lastDeferred = platform + ' 列表可能被截断，水位先不动'
      entry.deferReason = 'truncated'
      return
    }
    const items = listed.items || []
    if (items.length === 0) {
      entry.lastError = null
      entry.needsReauth = false
      entry.consecutiveFailures = 0
      entry.nextAt = null
      entry.lastDeferred = restUnchangedText(entry)
      entry.deferReason = 'unchanged'
      noteEvent(entry, 'unchanged', entry.lastDeferred)
      return
    }
    // 归一后的条目直接交给共用判定：形状已和 GitHub 一致，后面不该再分两家
    return pollWithItems(ctx, entry, baseMs, { status: 200, etag: null, body: JSON.stringify(items) }, brand)
  }

  const args = ['api', '--include', `repos/${entry.repo}/issues?state=all&sort=updated&direction=desc&per_page=20`]
  if (entry.etag) args.push('-H', 'If-None-Match: ' + entry.etag)
  const res = await run('gh', args, { timeoutMs: 45000, env: ghEnv() })
  entry.lastPoll = new Date().toISOString()
  if (res.code !== 0) {
    // gh 超时（网络/代理卡住）：不算「仓库有问题」，也不该退避到 30 分钟。
    if (absorbGhTimeout(entry, res)) return
    // gh 把 304 当失败（非 2xx 就 exit 1）：这不是错误，是「条件请求命中」
    if (/HTTP 304|304 Not Modified|not modified/i.test(String(res.stderr || '') + String(res.stdout || ''))) {
      settleNotModified(entry)
      return
    }
    // 先分类，再决定等多久 —— 顺序反了会引用到未定义的变量（本轮自己踩过）
    const detail = redact(res.stderr).slice(0, 240)
    const classified = classifyGhError(detail)
    const failure = parseGhInclude(res.stdout)
    // secondary/abuse 限流：文档要求至少等一分钟；服务端给了 Retry-After 就按它等
    const wait = retryAfterMs(failure.retryAfter) || (classified.kind === 'ratelimit' ? 60 * 1000 : 0)
    if (wait > 0) {
      entry.nextAt = new Date(Date.now() + wait).toISOString()
      entry.lastDeferred = '被 GitHub 限流，按 Retry-After 等 ' + Math.round(wait / 1000) + ' 秒'
      entry.deferReason = 'ratelimit'
      noteEvent(entry, 'ratelimit', entry.lastDeferred)
      entry.lastError = null
      entry.needsReauth = false
      return
    }
    setEntryError(entry, (classified.short + classified.hint).slice(0, 300))
    bumpFailure(entry, baseMs)
    // 凭证问题要显式标出来：它不会自己恢复，客户必须去 gh auth login
    if (classified.kind === 'auth') entry.needsReauth = true
    // 没见过的措辞：留样本，下一轮才好补分类规则
    if (classified.kind === 'other') recordOtherError(entry, detail)
    const permanent = permanentBackoffMs(classified.kind, baseMs)
    if (permanent > 0) {
      entry.nextAt = new Date(Date.now() + permanent).toISOString()
      entry.deferReason = classified.kind
    }
    return
  }
  const parsed = parseGhInclude(res.stdout)
  // GitHub 的 x-poll-interval 是硬下限：比我们的间隔大就照它等，别硬撞
  if (parsed.pollInterval && parsed.pollInterval * 1000 > baseMs) {
    entry.minIntervalSec = parsed.pollInterval
  } else if (entry.minIntervalSec && (!parsed.pollInterval || parsed.pollInterval * 1000 <= baseMs)) {
    entry.minIntervalSec = null
  }
  // 额度自适应：剩余低于 500 时不再按固定间隔撞墙，直接把下一轮推到额度重置（最多 1 小时）
  const throttle = throttleDelayMs({ remaining: parsed.remaining, resetAt: parsed.resetAt })
  if (throttle > 0) {
    entry.nextAt = new Date(Date.now() + throttle).toISOString()
    // 审核 T20：以前 deferReason 被拼成 'quota09:30Z' —— 面板按 reason 筛选永远空。
    // 文案抽成纯函数（quotaDeferText）并有单测钉住：reason 只有稳定原因，时间只在人读的那句里。
    const quotaText = quotaDeferText(parsed.remaining, throttle)
    entry.lastDeferred = quotaText.text
    entry.deferReason = quotaText.reason
    entry.lastError = null
    entry.needsReauth = false
    return
  }
  // 204 No Content 也是「没有新东西」：DELETE/空列表都会这样，别当 JSON 解析失败
  if (parsed.status === 204) {
    entry.lastError = null
    entry.needsReauth = false
    entry.consecutiveFailures = 0
    entry.nextAt = null
    entry.lastDeferred = '没有内容（204）'
    entry.deferReason = 'unchanged'
    noteEvent(entry, 'unchanged', entry.lastDeferred)
    return
  }
  if (parsed.status === 304) {
    settleNotModified(entry)
    return
  }
  // 记下「最后一次真正拿到 200 正文」的时刻：304 超过 10 分钟就不再信任 ETag。
  entry.lastFreshAt = new Date().toISOString()
  // ETag 先存到 pending，确认这一轮真的被消费（或被正当记账）后才前移。
  // 原因：下面有多个提前 return 的分支（会话正忙 / 会话上限 / 每小时上限 / 本轮被暂停 / 会话已不在）。
  // 它们刻意不动 seen/cursor（注释也写了「否则攒着等于丢掉」），但 ETag 若已前移，
  // 下一轮条件请求就会拿到 304 并在上面直接 return，fresh 永远不再重算 —— 效果同样是「攒着＝丢掉」。
  return pollWithItems(ctx, entry, baseMs, parsed, brand)
}

/**
 * 拿到一页条目之后的所有事：解析 / 过滤 / 推迟 / 唤醒 / 记账。
 *
 * 抽出来是为了让 GitHub 与 Gitee 共用同一套判定 —— 两家只有「怎么拿数据」不同，
 * 「要不要叫醒、叫醒说什么、水位怎么走」必须完全一致，否则同一条 bug 要修两遍。
 */
function applyV2(entry, next) {
  return Object.assign(entry, next)
}

/**
 * 一行 obs 当前生效的 cursor：处置优先于交付。两者都没有时退回行自己的 cursor。
 *
 * 为什么三处都要看：`deliver` 写 delivered、`handle` 写 handled，行的 `cursor` 字段只是
 * 最近一次事件的镜像；只读 `row.cursor` 会在「已交付但还没处置」时把水位读早了。
 */
function prRowCursor(row) {
  if (!row || typeof row !== 'object') return undefined
  return (row.handled && row.handled.cursor) ?? (row.delivered && row.delivered.cursor) ?? row.cursor
}

/**
 * 这条 PR 现在的水位（三条通道）。
 *
 * legacy 行（v1 迁移产物）里 cursor 是 `v1:<时间>`，评论 id 只在 `seenComments[pr]` 投影里，
 * review / commit 通道按 0 / 空处理 —— 迁移当轮只建立基线，不重报历史。
 */
function prSeenState(entry, row, number) {
  const projected = entry.seenComments && typeof entry.seenComments === 'object'
    ? entry.seenComments[number]
    : undefined
  if (row && row.legacy) {
    return { commentId: Number(projected) || 0, reviewId: 0, headOid: '' }
  }
  const raw = row ? prRowCursor(row) : projected
  const parsed = parsePrCursor(raw)
  // 读不出评论 id 的老格式（`v1:…`、或将来别的前缀）：退回投影，别让水位归零。
  // 归零的后果是「这个 PR 的全部历史评论重报一遍」，比多留一条水位糟得多。
  if (parsed.commentId === 0 && raw !== undefined && raw !== null
    && !String(raw).startsWith(PR_CURSOR_PREFIX)) {
    return { ...parsed, commentId: Number(projected) || 0 }
  }
  return parsed
}

/**
 * 老 v2 水位只存评论 id（数字）。升级到三通道 cursor 时必须**先对齐再判定**，
 * 否则每个已订阅的 PR 都会因为「数字 ≠ p1:…」被判成 fresh，把历史评论重报一遍。
 */
function needsPrCursorMigration(row) {
  if (!row || row.legacy) return false
  const raw = prRowCursor(row)
  if (typeof raw === 'number') return true
  return typeof raw === 'string' && raw.length > 0 && !raw.startsWith(PR_CURSOR_PREFIX)
}

function latestReviewId(reviews) {
  let max = 0
  for (const review of Array.isArray(reviews) ? reviews : []) {
    const id = Number(review && review.id)
    if (Number.isFinite(id) && id > max) max = id
  }
  return max
}

function syncPrCommentsProjection(entry, openNumbers = null) {
  const allowed = openNumbers ? new Set(openNumbers.map(String)) : null
  const previous = entry.seenComments && typeof entry.seenComments === 'object' ? entry.seenComments : {}
  const out = {}
  for (const [key, row] of Object.entries(entry.obs || {})) {
    if (!key.startsWith('pr:')) continue
    const number = key.slice(3).split('/')[0]
    if (allowed && !allowed.has(number)) continue
    // seenComments 是**评论水位**的对外投影（面板 / watch_pr_status / 老状态都读它），
    // 三通道 cursor 里只摘评论 id：把它写成 'p1:…' 会让所有 `Number()` 读法变成 NaN。
    const cursor = parsePrCursor(prRowCursor(row)).commentId
    if (Number.isFinite(cursor) && cursor > 0) out[number] = Math.max(Number(out[number]) || 0, cursor)
  }
  for (const [number, value] of Object.entries(previous)) {
    if (allowed && !allowed.has(number)) continue
    if (out[number] === undefined) out[number] = Number(value) || 0
  }
  entry.seenComments = out
}

/**
 * 自我回显守卫：ack 之后**我们自己**又发了评论时，不要把自己叫醒。
 *
 * ## 现场（2026-12-01 用户报：我们还是会被自己的评论唤醒）
 *
 * 处理完一个 issue 的典型动作是「回评 + 打标签」。`watch_ack` 的 `note` 会发评论，
 * 但很多会话是**先** `watch_ack` 打标签、**后**用 `github` 工具把结论回写到 issue
 * （或者反过来，再顺手补一句说明）。只要评论数变了，
 * `issueCursor()` 里的 `comments` 计数就变了 ⇒ 指纹变 ⇒ `handled.cursor ≠ 当前 cursor`
 * ⇒ 决策房判 fresh ⇒ **立刻叫醒自己**。醒来之后再评论一次，计数又 +1 ⇒ 无限循环。
 *
 * #85 修的只是「同一 cursor 反复唤醒」，挡不住这种情况（cursor 确实不同）。
 *
 * ## 判据
 *
 * 「最后一条评论的作者是本人」⇒ 这个话题最后发言的是我们，当前版本就是我们处理完的版本，
 * 判 handled、不唤醒。
 *
 * 为什么这个判据够用：
 * - 对方**再**评论 ⇒ 最后一条变成对方 ⇒ 不命中，正常唤醒（不漏消息）；
 * - 我们**没有**再评论 ⇒ cursor 与 handled 相同，本来就走 handled，压根不进这里；
 * - 查不到最后评论（权限/网络/N > 0 但读失败）⇒ **不改**，宁可多叫一次，不静默。
 *
 * 实现上只覆盖**本轮内存里的 cursor**（不写状态）：这样每轮最多一次批量查询，
 * 且不改变任何持久水位，出问题时不会有「状态被改坏」的次生故障。
 */
async function suppressSelfEchoCursors(entry, items, ackLabel, deps = {}) {
  if (!Array.isArray(items) || items.length === 0) return
  const pending = []
  for (const item of items) {
    const key = issueKey(item)
    const row = entry.obs && entry.obs[key]
    if (!row || row.legacy) continue
    /**
     * ⚠ **`undelivered` 一律不碰**（不变式 I4）。
     *
     * 那是 v1 迁移留下的「必唤醒」标记：这条从来没告诉过会话，跟「我们有没有再写东西」
     * 无关。2026-12-06 真机有这类行（`delivered` 存在 + `undelivered: true`），
     * 若在这里按自评静默，用户会**永久**收不到这条（决策房虽把 undelivered 排在最前，
     * 但口径应当只有一处：守卫压根不该给这种行打标记）。
     */
    if (row.undelivered) continue
    const handled = row.handled
    const delivered = row.delivered
    const handledCursor = handled && typeof handled.cursor === 'string' && handled.cursor ? handled.cursor : null
    const deliveredCursor = delivered && typeof delivered.cursor === 'string' && delivered.cursor ? delivered.cursor : null
    /**
     * 判据要一个「已知位置」当参照：优先 `handled`（处置位置），否则 `delivered`（交付位置）。
     * 两者都没有 = 本机从没告诉过会话（首次同步）⇒ 交给决策房判 fresh，守卫不插嘴。
     */
    const anchor = handledCursor || deliveredCursor
    if (!anchor) continue
    const cursor = item.__v2Cursor || issueCursor(item, { ackLabel })
    // 与已知位置相同的行没有变化，交给决策房（handled / retry / unchanged 各有其义）。
    if (cursor === anchor) continue
    pending.push({ item, handledCursor })
  }
  if (pending.length === 0) return
  const fetchLast = typeof deps.fetchLastComments === 'function' ? deps.fetchLastComments : fetchLastComments
  /**
   * 每 10 条一组：`buildCommentBatchQuery` 的别名上限就是 10，超了会「声明 10 个变量、
   * 却传进 N 个参数」⇒ GraphQL 直接报错并退化成**逐条 REST**（N 次请求）。
   * 2026-12-06 之前 pending 只含已 ack 的行，很少超过 10；这次作用域扩到「已投递未 ack」后
   * 一个真机守的 obs 行（实测 14 行）就可能全进来，所以按 10 分组，保证请求数是 ceil(N/10)
   * 而不是 N。任何一组失败都只跳过那一组（分级 fail-open：宁可多叫一次，不静默）。
   */
  const CHUNK = 10
  for (let offset = 0; offset < pending.length; offset += CHUNK) {
    const chunk = pending.slice(offset, offset + CHUNK)
    try {
      await fetchLast(entry.repo, chunk.map((one) => one.item), chunk.length, {
        provider: providerKind(entry.provider),
        host: gitlabHostOf(entry),
        token: isGithub(entry) ? '' : restTokenFor(entry),
      })
    } catch { /* 这一组查不到就保持原判 */ }
  }
  for (const one of pending) {
    const info = one.item.lastComment
    if (!info || info.self !== true) continue
    /**
     * 判据只有一条：**这一版的内容变化是我们自己写的** ⇒ 不是「新动态」。
     *
     * 2.0.8 只覆盖了「已 ack」的行（把 cursor 回拨到 handled 位置），
     * 而真机上最常见的顺序是**先回评、后 ack**（或者干脆没 ack）：那些行 `handled` 为 null，
     * 于是整个守卫被 `continue` 掉 ⇒ comments 计数一变又判 fresh ⇒
     * 「我留言 → 唤醒 → 我又留言 → 再唤醒」的循环（2026-12-06 用户现场）。
     *
     * 现在分两档（`handled` 只影响面板口径，不再决定「该不该叫醒」）：
     * - 有 ack：沿用原行为，把本轮 cursor 回拨到 handled 位置 ⇒ 决策房判 `handled`；
     * - 只有 delivered：打 `__v2SelfEcho` 标记 ⇒ 决策房判 `unchanged`（不唤醒）。
     * 两者都**只改本轮内存**，不写任何持久水位。
     */
    if (one.handledCursor) {
      one.item.__v2Cursor = one.handledCursor
      continue
    }
    one.item.__v2SelfEcho = true
    entry.filterCounts = countReasons(entry.filterCounts, '自评')
    entry.filteredLog = pushFiltered(entry.filteredLog, {
      at: entry.lastPoll, number: one.item.number, title: String(one.item.title || '').slice(0, 80), reason: '自评',
    })
  }
}

function prepareV2Poll(entry, items, ackLabel, { allowRetry = true } = {}) {
  for (const item of items) {
    const key = issueKey(item)
    const row = entry.obs && entry.obs[key]
    const cursor = item.__v2Cursor || issueCursor(item, { ackLabel })
    if (row && row.legacy) {
      const seenAt = Date.parse(String(entry.seen && entry.seen[item.number] || ''))
      const itemAt = Date.parse(String(item.updated_at || ''))
      const changedAfterSeen = Number.isFinite(seenAt) && Number.isFinite(itemAt) && itemAt > seenAt
      applyV2(entry, observeV2(entry, key, cursor, { round: entry.round + 1 }))
      if (changedAfterSeen) {
        entry.obs = { ...entry.obs, [key]: { ...entry.obs[key], undelivered: true } }
      }
    } else if (!row && entry.v1Migrated && entry.cursor) {
      const floor = Date.parse(String(entry.cursor))
      const itemAt = Date.parse(String(item.updated_at || ''))
      if (Number.isFinite(floor) && Number.isFinite(itemAt) && itemAt <= floor) {
        applyV2(entry, observeV2(entry, key, cursor, { round: entry.round + 1 }))
      }
    }
  }
  entry.v1Migrated = false
  const records = items.map((item) => ({
    key: issueKey(item),
    cursor: item.__v2Cursor || issueCursor(item, { ackLabel }),
    // 自我回显：这一版的内容变化是我们自己写的（见 suppressSelfEchoCursors）。
    selfEcho: item.__v2SelfEcho === true,
    item,
  }))
  const decision = decideWatermark({
    items: records,
    obs: entry.obs,
    now: Date.now(),
    cooldownMs: Number(entry.cooldownMs) || DEFAULT_COOLDOWN_MS,
    batchLimit: Math.max(1, Number(entry.batchLimit) || 5),
    wakeTimes: entry.wakeTimes,
    maxWakesPerHour: entry.maxWakesPerHour,
  })
  const candidates = allowRetry ? decision.candidates : decision.fresh
  return { records, decision, fresh: candidates.map((record) => record.item) }
}

function commitV2Listed(entry, prepared, listed) {
  if (!prepared) return
  const selected = new Set(listed)
  const records = prepared.records.filter((record) => selected.has(record.item))
  const settled = commitDeliveryReceipt({
    state: entry,
    listed: records,
    receipt: { ok: true, deliveredKeys: records.map((record) => record.key) },
  })
  applyV2(entry, settled.state)
}

/**
 * 一条守的目标会话不见了，该建议用户做什么。
 *
 * 抽成函数而不是在两处各写一遍：同一句文案在两条路径上漂移是迟早的事，
 * 而「整句重复」会被文档门禁直接拦下（实测踩过）。
 */
function sessionGoneHint(goneMin, autoStopped) {
  // 文案必须说**已经发生的事实**，不能说「应该发生的事」。
  //
  // 2026-12-05 真机实测：以前这里无条件写「已自动停用（enabled=false）」，
  // 而 enabled 当时根本没被写回盘（不在 mergePollResult 的白名单里）——
  // 12 条守连续报了 60+ 分钟，实际一条都没停、还在空转。
  // 面板说「已停用」，用户就不会去管；而它其实还在花配额。
  if (goneMin >= 60) {
    return autoStopped
      ? '会话已归档或删除，这条盯守已自动停用 —— 会话恢复后点「恢复」即可继续'
      : '会话已归档或删除（自动停用尚未写入，可能还在空转）—— 直接 watch_stop 掉更稳'
  }
  return '宿主刚重启的话等一会儿会自动恢复；确实删了就 watch_stop 停掉'
}

/**
 * 会话在磁盘上还在、但不在宿主内存里时这句说明。
 *
 * 2026-12-09 事故的直接产物：旧代码把这种情况也判成 session-missing 并写
 * 「会话已归档或删除」—— 那是**错误的事实陈述**，用户会以为会话被删了
 * （实际用户当时就在那个会话里跑），十有八九会去重建会话，丢掉全部上下文。
 *
 * 语义要点，三个都不能少：
 *   1. 会话数据**还在**（磁盘证据）；
 *   2. 只是**当前没挂进宿主**（宿主重启 / 那个窗口没打开）；
 *   3. **不会停用**（守一直在，会话重新挂上就自动恢复），所以不能用 `watch_stop` 这种动作词。
 */
const SESSION_ON_DISK_DEFER = '会话数据还在磁盘上，但当前没挂进宿主（宿主重启过，或那个会话窗口没打开）'
  + ' —— 这条守会一直留着、不停用，会话重新打开就自动恢复'

/**
 * #80：按磁盘证据放行目标会话时给用户看的那句话。
 *
 * 两个 start 工具（watch_start / watch_pr_start）共用同一份 —— 文案门禁会拦
 * 「同一句出现两次」，而更重要的是：这条说明将来要改时只改一处。
 */
const REVIVED_SESSION_NOTE = '目标会话当前没挂在宿主里（磁盘数据完好），已按磁盘证据放行；第一次唤醒时会自动把它挂回来'

/**
 * 「拿不到 agents 服务」时的说明 —— 与上面那句**必须分开**。
 *
 * 2026-12-11 事故：6 条守全部 `enabled=true / err=无 / 在实时轮询`，却一条动态都送不出来，
 * 面板上写的是「会话数据还在磁盘上，但当前没挂进宿主 —— 打开会话就恢复」。
 * 用户照着这句话去开窗口，开了也没用 —— 因为真实原因根本不是「窗口没开」，
 * 而是插件这一侧的上下文取不到服务。**含糊的推断句把一个插件故障讲成了用户操作问题**，
 * 这是这轮排查被带偏一整轮的直接原因。
 *
 * 判据：「谁该为此动手」。拿不到服务 = 插件/宿主侧（重载宿主）；会话没打开 = 用户侧（开窗口）。
 * 两种动作完全不同，就不许共用一句话。
 */
const AGENTS_SERVICE_UNAVAILABLE_DEFER = '插件当前读不到宿主的会话服务（ctx.get("agents") 返回空）'
  + ' —— 这是插件侧的上下文问题，不是守坏了、也不是仓库没动静；'
  + '请在设置里重载 DSH，重载后这条守会自动恢复轮询与唤醒'

/** 仅供测试：替换「把持久化会话恢复成 agent」的实现（注入验证用）。传 null 还原。 */
let sessionResumerOverride = null

/**
 * 把「磁盘上还在、但没挂进宿主」的会话**主动恢复**成可投递的 agent。
 *
 * ## 为什么必须有这一步（2026-12-11 事故的根因）
 *
 * 修好之前，`session-on-disk` 是**终态**：只要 `agents.get()` 拿不到 agent，就写一句
 * 「打开会话就自动恢复」然后 return —— 而 return 之前**从不尝试恢复**。
 * 「打开会话就恢复」的前提是**用户会去打开那个会话**；可一条主理鱼守的目标会话，
 * 正是那个「用户已经在里面干活」的会话。它一旦因为宿主重启没被重新挂上，
 * 就再也不会自己挂回来：定时器不会去开窗口，用户也不会为了一条不响的守专门去开窗口。
 * 于是 defer 变成永久静默，而**面板上一切正常**（enabled=true / err=无 / 在轮询）。
 *
 * 宿主自己就有这个能力，官方 `dsh-schedule` 的定时唤醒用的正是它
 * （`dsh-schedule/lib/index.js:1576`：`await this.ctx.sessionController.resolveAgent(task.sessionId)`）。
 * `resolveAgent` 的语义在 `dsh-api-session-controller/lib/types/agent.js:210-227`：
 * 内存里有就直接返回；内存里没有就 `sessions.get` + `agents.resume` 把**持久化会话重新挂上**。
 * 也就是说：定时器完全可以把会话挂回来，不需要用户动手。
 *
 * ## 三条安全边界
 *
 * 1. **只在磁盘证据存在时才 resume**（由调用方保证）：磁盘上没有的会话不浪费一次 IO。
 * 2. **单次调用必须有时间上限**：resume 要读持久化、走宿主序列，宿主挂死时不能把整条轮询链
 *    拖住（与 `runningSubagents` 用 `withTimeout` 是同一个理由）。
 * 3. **失败不抛、只如实记录**：resume 失败（会话被归档 / 另一个写入者持有 / 宿主不支持）
 *    必须原样降级成 defer 并把真实原因写进文案，**不许**因为恢复失败就判死或自动停用。
 *
 * @returns {{ agent: object|undefined, via: string|null, error?: string }}
 *   `via` 为 `'sessionController'` 表示是这一步救回来的。
 */
async function resumePersistedAgent(ctx, sessionId) {
  if (!ctx || !sessionId) return { agent: undefined, via: null, error: 'no ctx/sessionId' }
  if (typeof sessionResumerOverride === 'function') {
    try {
      const agent = await sessionResumerOverride(sessionId)
      return agent ? { agent, via: 'sessionController' } : { agent: undefined, via: null, error: 'stub returned nothing' }
    } catch (error) {
      return { agent: undefined, via: null, error: String((error && error.message) || error) }
    }
  }
  // 服务名与取法跟 agentsService() 同一套：先 ctx.get（不抛），再退属性访问。
  const controller = (() => {
    try { if (typeof ctx.get === 'function') { const viaGet = ctx.get('sessionController'); if (viaGet) return viaGet } } catch {}
    try { return ctx.sessionController } catch { return undefined }
  })()
  if (!controller || typeof controller.resolveAgent !== 'function') {
    return { agent: undefined, via: null, error: '宿主没有提供 sessionController.resolveAgent' }
  }
  const probed = await withTimeout(
    Promise.resolve().then(() => controller.resolveAgent(sessionId)),
    OBSERVE_BUDGET_MS,
    'resolveAgent',
  )
  if (probed && probed.__timedOut) return { agent: undefined, via: null, error: '恢复会话超时（宿主没在预算内回应）' }
  if (probed && probed.error) return { agent: undefined, via: null, error: String((probed.error && probed.error.message) || probed.error) }
  const resolved = probed && probed.value
  // 宿主的 resolveAgent 有两种返回形状：`{ agent }` / `{ error }`（见 types/agent.js:226-246）。
  if (resolved && resolved.agent) return { agent: resolved.agent, via: 'sessionController' }
  if (resolved && resolved.error) {
    const reason = resolved.error.message || resolved.error.code || String(resolved.error)
    return { agent: undefined, via: null, error: reason }
  }
  return { agent: undefined, via: null, error: '宿主返回了空结果' }
}

/**
 * 一条守**目标会话拿不到 agent 时**的统一处置（「没内容要投递」与「有内容要投递」两条路径共用）。
 *
 * 收口成一处的理由与 `reportSessionMissing` 相同：同一种故障在两条路径上各写一套文案，
 * 迟早漂移成两种说法（这次事故就是被漂移过的文案骗的）。
 *
 * 顺序是**先试恢复、再谈 defer**：
 *   1. 内存/`list()` 都没有，但磁盘在 ⇒ 调 `sessionController.resolveAgent` 把它挂回来；
 *   2. 恢复成功 ⇒ 记一条事件（用户能看见「我替你把会话挂回来了」），返回 agent 让调用方继续投递；
 *   3. 恢复失败 / 宿主不支持 ⇒ 才 defer，且**文案必须带上真实原因**与「该怎么动手」。
 *
 * @returns {{ agent: object|undefined, recovered: boolean, deferred: string|null }}
 *   `deferred` 非 null 表示调用方应当把这句话写进 `lastDeferred` 并结束这一轮。
 */
async function recoverOrDeferSession(ctx, entry, presence) {
  // 拿不到服务：这是插件侧的上下文问题，与「会话没打开」是两件完全不同的事，不能混讲。
  // 不在这种情况下试 resume —— 服务都取不到，resolveAgent 更取不到，白跑一次还可能抛。
  if (presence.serviceUnavailable) {
    entry.deferReason = 'agents-unavailable'
    return { agent: undefined, recovered: false, deferred: AGENTS_SERVICE_UNAVAILABLE_DEFER }
  }
  // 磁盘上也没有：真的没了，交给原有判据（宽限期 / 报错 / 自动停用），不在这里造会话。
  if (!presence.onDisk) return { agent: undefined, recovered: false, deferred: null }

  const resumed = await resumePersistedAgent(ctx, entry.sessionId)
  if (resumed.agent) {
    entry.sessionMissingSince = null
    entry.deferReason = null
    entry.sessionRecoveredAt = new Date().toISOString()
    noteEvent(entry, 'session-recovered', '会话没挂在宿主里，已自动把它重新挂上（' + String(resumed.via || 'sessionController') + '）')
    return { agent: resumed.agent, recovered: true, deferred: null }
  }
  // 恢复失败：如实写原因，但**仍然不是终态** —— 下一轮还会再试。
  entry.deferReason = 'session-on-disk'
  const reason = resumed.error ? '（自动恢复失败：' + resumed.error + '）' : ''
  return { agent: undefined, recovered: false, deferred: SESSION_ON_DISK_DEFER + reason }
}

/**
 * 「目标会话真的没了」的统一处置（三条路径共用，防止文案与停用条件再次漂移）。
 *
 * 只在**内存没有 且 磁盘也没有**时调用 —— 见 sessionPresence()：
 * 磁盘还在的情况绝不该走到这里，那会把活会话讲成已删除并自动停用（2026-12-09 事故）。
 *
 * 自动停用的门槛仍是 60 分钟：刚丢可能只是宿主重启，那时停了反而要用户手动恢复；
 * 丢够久（且磁盘证据也没了）才基本可以断定是废守。
 */
function reportSessionMissing(entry, baseMs) {
  const verdict = sessionMissingVerdict({ missingSince: entry.sessionMissingSince })
  if (verdict.justNow) entry.sessionMissingSince = verdict.startedAt
  if (verdict.grace) {
    entry.lastDeferred = '会话尚未就绪（宿主可能刚启动）：约 ' + verdict.waitMin + ' 分钟后仍找不到才报错'
    return { deferred: true }
  }
  const goneMin = verdict.waitedMin
  // 会话归档 = 用户主动操作，守没有继续存在的意义 —— 自动停，不推给人手动停。
  const stopped = goneMin >= 60 ? autoStopMissingSession(entry, goneMin) : { changed: false }
  setEntryError(entry, '会话已不在（连续 ' + goneMin + ' 分钟找不到）：' + sessionGoneHint(goneMin, stopped.changed), 'session-missing')
  bumpFailure(entry, baseMs)
  return { deferred: false, goneMin, stopped: stopped.changed }
}

async function pollWithItems(ctx, entry, baseMs, parsed, brand = null, deps = {}) {
  Object.assign(entry, migrateV1Watermark(entry))
  /**
   * ⚠⚠ **判定之前先把盘上的 `obs` / `round` 同步进来**（2026-12-06 水位核心修复）。
   *
   * ## 现场
   *
   * Hub 连续三轮叫醒同一批条目，而它们的 `acked` 里早有处理标记、`obs` 里也有 `handled`：
   *
   * ```
   * magpie-croli       acked 3,4,5,6,7,13   obs issue:13 retries=2 handled.round=7 delivered.round=19
   * magpie-monkeycode  acked 11,13
   * ```
   *
   * 真机 `history` 复现出的时序：
   *
   * ```
   * 01:07:07  唤醒 #11              → tick 内存 obs: delivered={cursor:C, round:8}
   * 01:08:31  会话 watch_ack #11    → 只写盘：handled={cursor:C, round:8}
   * 01:26:48  冷却(180s)后的下一轮  → tick 的 entry.obs 仍是那份内存快照：handled=null、
   *                                   cursor 没变 ⇒ 决策房判 retry ⇒ **再叫醒一次**
   * 01:27:16  第二次唤醒            → 同一 cursor 被重复投递，retries 1→2、delivered.round 顶高
   * 之后      retries 打满 maxRetries ⇒ exhausted ⇒ **这一条从此永久静默**
   * ```
   *
   * 所以「ack 了还被反复叫醒」不是判据错，是**判定读的是一份过期快照**：
   * `watch_ack` 走 `readState()` → 改盘 → `writeState()`，拿的是盘上那份条目，
   * 从来不碰定时器闭包里那个 `entry` 对象；而 issue 轮询路径（这里）只在
   * **唤醒成功之后**写盘、**从不回读**。PR 轮询路径（`pollPrOnce`）早就有这一步
   * （`afterFlush` 回读 `obs`/`round`），issue 路径漏了 —— 同一份状态在两条路径上
   * 有两种新鲜度，「ack 立刻生效」只在 PR 守上成立。
   *
   * ## 为什么不是「推进全局 cursor」（Lead 报的 `cursor: null` 不是缺陷）
   *
   * `docs/设计-水位v2与房间划分.md` 公理 1：新鲜度**只由该条自己的 cursor 与
   * 交付/处置记录决定**，全局水位只用于首次同步。所以 `entry.cursor` 恒为 `null`
   * 是 v2 的正常形态；「防自己叫醒自己」由 `commitV2Listed()` —— 唤醒**真的送达之后**
   * 把 delivered 逐条写进**该条自己的行** —— 实现，v2 里已不存在任何「推整页水位」的动作
   * （`lib/index.js` 那段 `watch_ack` 注释原先写「整批都列出去 / 没有积压时推进」，
   * 描述的是随 v2 删除的 v1 整页推水算法，代码里从来没有；2026-12-06 已改正）。
   * 这里补的是同一套设计的**读**那一半。
   *
   * ## 为什么用 `mergeWatermarkStates` 而不是直接赋值
   *
   * 直接 `entry.obs = diskNow.obs` 会把**本轮内存里刚写、还没落盘**的行丢掉
   * （决策房判定期间不会写盘）。合并按行 `round` 做 LWW、只前进不后退，
   * 与 `persistEntry` → `mergePollResult` 用的是同一个函数，两边口径一致。
   *
   * ## 读不到就保持原样
   *
   * 盘上没这条（首次轮询、刚删除、状态文件不可读）时不得阻断这一轮 ——
   * 结论与原来完全一致，只是少了「看得见别人刚写的 ack」这一点。
   */
  const diskNow = (() => {
    try { return (readState().watchers || {})[entry.id] || null } catch { return null }
  })()
  if (diskNow) {
    const synced = mergeWatermarkStates(migrateV1Watermark(entry), migrateV1Watermark(diskNow))
    /**
     * ⚠ **`undelivered` 是「必唤醒」标记，不许被这次合并清掉**（不变式 I4）。
     *
     * `mergeRow()` 只要看到 `delivered` 就会 `delete row.undelivered` —— 那是给
     * `deliver()` 的正常写入路径准备的（真的投递过 ⇒ 不必再唤醒）。但这里的合并不是投递：
     * 盘上那份的快照可能只是**上一次 tick 写的 delivered**，而内存里这条行**本轮还没交付**
     * （`undelivered` 由 `prepareV2Poll` 的 legacy 分支刚刚置上）。
     * 不显式保回来，它就会被悄悄吞掉：
     *
     * ```
     * v1 迁移遗留行 undelivered=true → 本轮合并 → undelivered 消失
     * ⇒ decideWatermark 判 unchanged（不再是「必唤醒」）⇒ 这条永远没被告诉过会话
     * ```
     *
     * 命中面是「legacy 行 + 本轮刚被标 undelivered」，正是 I4 要守的那一类。
     */
    for (const [key, row] of Object.entries(entry.obs || {})) {
      if (row && row.undelivered && synced.obs[key] && !synced.obs[key].undelivered) {
        synced.obs[key] = { ...synced.obs[key], undelivered: true }
      }
    }
    entry.obs = synced.obs
    entry.round = Math.max(Number(entry.round) || 0, Number(synced.round) || 0)
  }
  const wakeFn = typeof deps.wake === 'function' ? deps.wake : wakeMerged
  const pendingEtag = parsed.etag
  let commentProbeFailed = false
  const commitEtag = () => { if (pendingEtag) entry.etag = pendingEtag }
  let items
  try {
    items = JSON.parse(parsed.body)
  } catch {
    const authText = await ghAuthStatusText()
    const diag = diagnoseBadBody({ bodyText: parsed.body, authStatusText: authText })
    if (diag && diag.kind === 'auth') entry.needsReauth = true
    setEntryError(entry, (diag ? diag.hint : '（返回内容不是合法 JSON：先跑 watch_doctor；确认不是凭证问题就带上这段提 issue）') + ' —— 已按退避自动重试')
    bumpFailure(entry, baseMs)
    if (diag && diag.kind === 'auth') {
      const wait = permanentBackoffMs('auth', baseMs)
      if (wait > 0) entry.nextAt = new Date(Date.now() + wait).toISOString()
    }
    return
  }
  if (!Array.isArray(items)) { setEntryError(entry, '返回的数据结构不对（预期是数组）—— 已按退避自动重试；持续出现请跑 watch_doctor'); bumpFailure(entry, baseMs); return }

  entry.lastError = null
  entry.needsReauth = false
  entry.consecutiveFailures = 0
  entry.nextAt = null
  const ackLabel = entry.ackLabel || defaultAckLabel(entry.provider, brand && brand.defaultAckLabels)
  let considered = []
  entry.filterCounts = {}
  for (const item of items) {
    if (hasAckLabel(item, ackLabel)) {
      entry.filteredLog = pushFiltered(entry.filteredLog, { at: entry.lastPoll, number: item.number, title: String(item.title || '').slice(0, 80), reason: '已 ack' })
      entry.filterCounts = countReasons(entry.filterCounts, '已 ack')
      // 标签只说「结算到了哪个版本」，不等于「这个话题终结」。分两种情况：
      //
      // 1) 本机从来没有这个条目的水位（换机器、新守、刚重建）→ 只建立基线。
      //    这就是原来那条 `continue` 想保住的东西：幂等痕迹在 GitHub 上，
      //    换台机器不该把历史上已处理的条目全部重报一遍（docs/规则对照表 #14）。
      // 2) 本机已有水位 → 继续往下走，让水位房判。ack 时写进 handled 的 cursor 是
      //    「处置当时的指纹」；之后对方**又评论了 / 重开了 / 推了新 commit**，
      //    指纹就不同了，仍要唤醒（docs/设计-水位v2 公理 1、不变式 I4）。
      //    2026-12-01 用户报的「打了标签之后新留言再也不触发」修的就是这一条。
      const ackKey = issueKey(item)
      if (!entry.obs || !entry.obs[ackKey]) {
        applyV2(entry, observeV2(entry, ackKey, item.__v2Cursor || issueCursor(item, { ackLabel }), {
          round: entry.round + 1,
        }))
        continue
      }
    }
    const reason = filterReason(item, entry.filters)
    if (reason) {
      entry.filterCounts = countReasons(entry.filterCounts, reason)
      entry.filteredLog = pushFiltered(entry.filteredLog, { at: entry.lastPoll, number: item.number, title: String(item.title || '').slice(0, 80), reason })
      continue
    }
    considered.push(item)
  }
  if (!isHiklink(entry) && entry.filters && entry.filters.onlyNewComments === true && considered.length > 0) {
    const commentTimes = await collectCommentTimes(entry, considered, deps)
    const withNewComments = []
    for (const item of considered) {
      const key = String(item.number)
      const result = commentTimes.get(key) || { ok: false, at: null }
      if (!result.ok) {
        commentProbeFailed = true
        entry.filterCounts = countReasons(entry.filterCounts, '评论获取失败')
        entry.filteredLog = pushFiltered(entry.filteredLog, { at: entry.lastPoll, number: item.number, title: String(item.title || '').slice(0, 80), reason: '评论获取失败' })
        continue
      }
      if (!result.at) {
        entry.filterCounts = countReasons(entry.filterCounts, '无新评论')
        entry.filteredLog = pushFiltered(entry.filteredLog, { at: entry.lastPoll, number: item.number, title: String(item.title || '').slice(0, 80), reason: '无新评论' })
        continue
      }
      withNewComments.push({
        ...item,
        updated_at: result.at,
        __v2Cursor: 'c:' + createHash('sha256').update(JSON.stringify(result.channels || [{ at: result.at, count: result.count ?? item.comments ?? null }])).digest('hex').slice(0, 20),
      })
    }
    considered = withNewComments
  }
  if (isRestProvider(entry)) {
    // 两家的列表响应都没有 GitHub 那种 state_reason；靠上一轮的 state 对比补出 reopened。
    entry.lastStates = markGiteeReopened(items, entry.lastStates || {})
  }
  const reopened = items.find((item) => (item.state_reason || '') === 'reopened')
  if (reopened) entry.lastReopened = reopened.number
  else if (entry.lastReopened && !items.some((item) => String(item.number) === String(entry.lastReopened))) {
    entry.lastReopened = null
  }
  // ack 之后我们自己又回评会让 comments 计数变化 ⇒ 指纹变 ⇒ 叫醒自己。
  // 这里先把「最后一条评论是本人」的条目拉回 handled cursor，再交给决策房。
  // HikLink 没有评论接口；自己发的消息在 pollHiklinkOnce 里按 uid 滤掉了。
  if (!isHiklink(entry)) await suppressSelfEchoCursors(entry, considered, ackLabel, deps)
  const v2Prepared = prepareV2Poll(entry, considered, ackLabel, {
    allowRetry: !(entry.filters && entry.filters.onlyNewComments),
  })
  const fresh = v2Prepared.fresh
  if (fresh.length === 0) {
    entry.lastDeferred = null
    entry.deferReason = null
    // 没有新条目时也要看一眼「目标会话还在不在」。
    //
    // 为什么（2026-12-03 实测）：下面 3070 行的会话存活检查在「有内容要投递」的路径上，
    // 而这里提前 return 了 —— 于是**一条已失效的守，只要这轮没新内容，就会把
    // session-missing 抹成 null**，面板上看起来是健康的，实际目标会话早没了。
    // 实测现象：同一个目标会话挂着两条守，一条报「会话已不在」，另一条什么都不报。
    // 代价只有一次内存里的 agents.get()（不发网络请求），所以直接做。
    //
    // 2026-12-09 修正：判据从「只看内存」升级成「内存 **或** 磁盘」。宿主重启后旧会话
    // 不在内存里而盘上数据完好，那不是「已删除」—— 详见 sessionPresence() 的注释。
    if (entry.executionMode !== 'worker') {
      const presence = sessionPresence(ctx, entry.sessionId)
      if (presence.inMemory) {
        entry.sessionMissingSince = null
      } else {
        // 内存里没有（或服务都取不到）：**先试恢复，再谈 defer** —— 见 recoverOrDeferSession()。
        // 这一条路径以前直接写「磁盘上还在 ⇒ 只 defer」，于是 defer 成了终态：
        // 会话不会自己挂回来，守就永远投不出去（2026-12-11 事故）。
        // 即使这一轮没有内容要投递，恢复会话也是有意义的：下一轮有新动态时就能立刻送出。
        const recovered = await recoverOrDeferSession(ctx, entry, presence)
        if (recovered.deferred) {
          entry.sessionMissingSince = null
          entry.lastDeferred = recovered.deferred
        } else if (!recovered.recovered) {
          // 内存没有 + 磁盘也没有 = 真的没了，走原有的宽限期 / 报错 / 自动停用。
          reportSessionMissing(entry, baseMs)
        }
      }
    }
    commitEtag()
    if (commentProbeFailed) delete entry.etag
    return
  }

  if (entry.observe === true) {
    entry.lastDeferred = '仅观察：本轮本会唤醒 ' + fresh.length + ' 条（' + fresh.slice(0, 5).map((i) => '#' + i.number).join(' ') + '）'
    entry.deferReason = 'observe'
    noteEvent(entry, 'observe', entry.lastDeferred)
    entry.history = pushHistory(entry.history, {
      at: new Date().toISOString(),
      numbers: fresh.slice(0, 5).map((i) => i.number),
      ok: false,
      reason: 'observe',
    })
    const selected = new Set(fresh)
    for (const record of v2Prepared.records.filter((item) => selected.has(item.item))) {
      applyV2(entry, observeV2(entry, record.key, record.cursor, { round: entry.round + 1, force: true }))
    }
    commitEtag()
    if (commentProbeFailed) delete entry.etag
    return
  }

  const sessionCap = Math.max(1, Number(entry.sessionMaxWakes) || DEFAULT_SESSION_WAKES)
  const sessionUsed = sessionWakesLastHour(Object.values(readState().watchers || {}), entry.sessionId)
  if (sessionUsed >= sessionCap) {
    entry.lastDeferred = '这条会话一小时内已被唤醒 ' + sessionUsed + ' 次（上限 ' + sessionCap + '），已攒 ' + fresh.length + ' 条待处理'
    entry.deferReason = 'cap-session'
    noteEvent(entry, 'cap-session', entry.lastDeferred)
    return
  }

  const cap = Math.max(1, Number(entry.maxWakesPerHour) || 6)
  entry.wakeTimes = pruneWakeTimes(entry.wakeTimes)
  if (entry.wakeTimes.length >= cap) {
    const freeAt = nextWaketimeAt(entry.wakeTimes, cap)
    const waitMin = Math.max(1, Math.round((freeAt - Date.now()) / 60000))
    entry.lastDeferred = `每小时最多唤醒 ${cap} 次，已攒 ${fresh.length} 条待处理（约 ${waitMin} 分钟后可再唤醒）`
    entry.deferReason = 'cap-watcher'
    noteEvent(entry, 'cap-watcher', entry.lastDeferred)
    return
  }

  const batchLimit = Math.max(1, Number(entry.batchLimit) || 5)
  let { listed, rest } = splitBatch(fresh, batchLimit, entry.priorityOrder || entry.priority)
  listed = await filterAdmissionBatch(ctx, listed, deps)
  if (listed.length === 0) {
    entry.lastDeferred = '两层准入评估未放行，本轮不唤醒'
    entry.deferReason = 'admission'
    noteEvent(entry, 'admission', entry.lastDeferred)
    return
  }
  const liveEntry = (readState().watchers || {})[entry.id]
  if (!liveEntry || !isEnabled(liveEntry)) {
    entry.lastDeferred = '本轮期间被暂停或删除，跳过唤醒'
    return
  }
  // 目标会话的 agent：正常来自内存；宿主重启后由 recoverOrDeferSession() 挂回来。
  // 声明在块外，是因为**投递点（下面 wakeFn 那一行）在块外**，且它必须用同一个 agent ——
  // 让 wake() 再自己 get() 一次正是 2026-12-11 真机复现的第二层失效点。
  let liveAgent
  if (entry.executionMode !== 'worker') {
    const presence = sessionPresence(ctx, entry.sessionId)
    liveAgent = presence.inMemory
    if (!liveAgent) {
      // 内存里没有：**先试恢复，再谈 defer**（2026-12-11 事故）。
      //
      // 修好之前这里是「磁盘还有 ⇒ 写一句『打开会话就恢复』然后 return」。
      // 那句话假设用户会去打开那个会话 —— 而一条主理鱼守盯的正是用户本来就在用的会话，
      // 宿主重启后它不会被重新挂上，也不会有人为了一条不响的守专门去开窗口。
      // 于是 defer 成了终态：面板上 enabled=true / err=无 / 在轮询，实际永远投不出去。
      //
      // 现在改成：磁盘证据在 ⇒ 用宿主自己的 sessionController.resolveAgent() 把会话挂回来
      // （官方 dsh-schedule 的定时唤醒走的就是这条路）。恢复成功就照常往下投递，
      // 这一轮就能把动态送达，不必等下一轮、更不必等用户动手。
      const recovered = await recoverOrDeferSession(ctx, entry, presence)
      if (recovered.deferred) {
        entry.sessionMissingSince = null
        entry.lastDeferred = recovered.deferred
        return
      }
      if (!recovered.recovered) {
        // 宽限期 / 报错 / 自动停用三种结局都在 reportSessionMissing 里，
        // 与「没有新条目」那条路径共用同一份判据与文案（否则两边迟早漂移）。
        reportSessionMissing(entry, baseMs)
        return
      }
      liveAgent = recovered.agent
    }
    entry.sessionMissingSince = null
    const gate = decideWake(liveAgent && liveAgent.status, await runningSubagents(ctx, entry.sessionId))
    if (!gate.ok) {
      // 保留真实原因（子任务在跑 / agent 忙 / 其它），别再统一压成「会话正忙」——
      // 同一句话盖住三种情况，客户没法判断该等、该去停子任务，还是这是别的问题。
      entry.deferReason = gate.busy ? 'busy' : (entry.deferReason || null)
      entry.lastDeferred = (gate.reason || '会话正忙') + ' —— 下一轮重试'
      return
    }

    // 复审用 `liveAgent`（它可能正是 recoverOrDeferSession 刚挂回来的那个），
    // 别再自己 get() 一次 —— 那是 2026-12-11 真机暴露的第二个判定点：
    // 刚恢复成功、这里查不到，于是把「会话已不在」写进 lastDeferred，白丢一轮。
    const agent = liveAgent || findLiveAgent(agentsService(ctx), entry.sessionId).agent
    const pre = decideWake(agent && agent.status, await runningSubagents(ctx, entry.sessionId))
    if (!pre.ok) {
      entry.lastDeferred = '会话正忙（' + String(pre.reason || '') + '），这一轮不准备隔离区，下一轮再试'
      return
    }
  }
  const isolation = await prepareIsolation(entry)
  if (isolation && isolation.dir) entry.lastWorktree = isolation.dir
  if (!isHiklink(entry)) {
    await fetchLastComments(entry.repo, listed, 3, {
      provider: providerKind(entry.provider),
      host: gitlabHostOf(entry),
      token: isGithub(entry) ? '' : restTokenFor(entry),
    })
  }
  const firstSync = !entry.lastWake
  const wakeOptions = {
    brandName: brand ? brand.brandName : undefined,
    // 唤醒抬头的「下一步」文案按 provider 说（GitLab 的界面叫 Merge Request）；
    // 不传时保持旧行为（一律说 GitHub），所以 GitHub 守的文本一个字节都没变。
    provider: providerKind(entry.provider),
    host: gitlabHostOf(entry),
    more: rest.length,
    firstSync,
    // 溢出项也要带「这是不是 PR」：watch.js 的 restNumbers 两种形状都吃，
    // 但**生产必须传新形状**，否则那条 `PR #n` 分支又是死代码（本 PR 刚修过同一个毛病：
    // gitee 分支因为生产没传 provider 而长期失效）。
    restNumbers: rest.map((item) => ({ number: item.number, isPr: Boolean(item.pull_request) })),
    isolation,
    goal: entry.goal || '',
    identityBound: Boolean(readSecrets().ghConfigDir),
    access: accessNote(entry.repoAccess),
    criteria: wakeCriteria({ isolation }),
    changedTotal: fresh.length,
    batchLimit: listed.length,
    skippedReasons: entry.filterCounts || {},
    seenBefore: (() => {
      const map = {}
      for (const event of (Array.isArray(entry.history) ? entry.history : [])) {
        for (const n of event.numbers || []) map[String(n)] = map[String(n)] || event.at
      }
      return map
    })(),
    acked: entry.acked && typeof entry.acked === 'object' ? entry.acked : null,
    // 唤醒正文结尾那句「写回 GitHub / 写回 Gitee」靠它区分（lib/watch.js 的 provider 分支）。
    // 2026-12-08 对抗审计：这里以前**没传**，于是 Gitee 守的唤醒也写着「写回 GitHub」——
    // 用户在 Gitee 仓库上看到「写回 GitHub」，正是同一类「分不清平台」的困惑。
    provider: entry.provider === 'gitee' ? 'gitee' : 'github',
  }
  // 图片（v1）：只给**这次真的要唤醒的** listed 条目下载。放在所有 gate 之后 ——
  // 会话正忙 / 被限流的那一轮不该为图片白走一趟网络，失败也只降级不阻断。
  const imageLinesByNumber = isHiklink(entry) ? new Map() : await collectIssueImageLines(entry, listed, deps)
  const imageLines = listed.flatMap((item) => imageLinesByNumber.get(String(item.number)) || [])
  const wakeText = isHiklink(entry)
    ? formatHiklinkText(entry, listed, {
      brandName: wakeOptions.brandName,
      chatName: entry.chatName,
      more: rest.length,
      firstSync,
      restNumbers: wakeOptions.restNumbers,
      goal: entry.goal || '',
      criteria: wakeOptions.criteria,
    })
    : appendImageLines(formatWatchText(entry.repo, listed, wakeOptions), imageLines)
  entry.lastBatch = listed.map((item) => item.number)
  const settleWakeResult = async (result, committedListed = listed) => {
    const settled = planWakeSettlement(entry, {
      ok: result.ok,
      reason: result.reason,
      busy: result.busy === true,
      fresh,
      listed,
      firstSync,
      baseMs,
    })
    entry.lastWake = settled.lastWake
    entry.lastWakeCount = settled.lastWakeCount
    entry.lastBatch = settled.lastBatch
    entry.history = settled.history
    if (settled.error) setEntryError(entry, settled.error)
    if (settled.advanceWatermark) {
      if (entry.executionMode !== 'worker') {
        for (const item of committedListed) {
          try { await recordRuntimeDelivery(entry, item, ctx) } catch (error) {
            setEntryError(entry, 'Ticket 登记失败（唤醒已送达）：' + String(error && error.message || error))
          }
        }
      }
      const head = committedListed[0] || listed[0]
      entry.lastWakeItem = head
        ? {
            number: String(head.number ?? ''),
            title: Array.from(String(head.title || '').replace(/\s+/g, ' ')).slice(0, 60).join(''),
            kind: head.pull_request ? 'pr' : 'issue',
          }
        : null
      entry.silentWakes = settled.silentWakes
      if (settled.ackedRecovered && entry.prevWakeAt) noteEvent(entry, 'acked', '上一次唤醒有回音（ack 出现过了）')
      entry.prevWakeAt = settled.prevWakeAt
      entry.wakeTimes = settled.wakeTimes
      entry.dailyWakes = settled.dailyWakes
      entry.lastDeferred = settled.lastDeferred
      entry.deferReason = settled.deferReason
      noteEvent(entry, settled.eventKind, settled.eventText)
      commitV2Listed(entry, v2Prepared, committedListed)
      // HikLink 的「已提交到哪个序号」只在**真的送达之后**推进：忙、限流、失败一律不动，
      // 下一轮会重新读到同一段（去重仍然靠 obs 行，这个数只是读窗口的锚）。
      if (isHiklink(entry)) {
        const pending = Number(entry.hiklinkPendingMax)
        if (Number.isFinite(pending)) {
          entry.hiklinkLastSeq = Math.max(Number(entry.hiklinkLastSeq) || 0, pending)
        }
      }
      commitEtag()
      if (commentProbeFailed) delete entry.etag
    } else {
      noteEvent(entry, 'wake-failed', entry.lastError)
      entry.deferReason = settled.deferReason
      if (settled.lastDeferred) entry.lastDeferred = settled.lastDeferred
      if (settled.bumpBackoff) bumpFailure(entry, baseMs)
    }
    persistEntry(entry)
  }
  if (entry.executionMode === 'worker') {
    const outcome = await deliverWorkerBatch(ctx, entry, listed, (item) => appendImageLines(
      formatWatchText(entry.repo, [item], {
        ...wakeOptions, more: 0, restNumbers: [], changedTotal: 1, batchLimit: 1,
      }),
      imageLinesByNumber.get(String(item.number)) || [],
    ))
    await settleWakeResult({ ok: outcome.ok, reason: outcome.reason, busy: false }, outcome.deliveredItems)
    return
  }
  // 2026-12-08 真机：暂停可能发生在这一轮**在途**期间（gh 调用要几秒到几十秒），
  // 那种情况下面板已经写「已停用 · 不轮询也不唤醒」，这一轮却仍会投递。
  // 投递前再确认一次；停用就丢弃本轮，不推进水位（恢复后会重新判断）。
  if (entry.enabled === false) {
    entry.lastDeferred = '已暂停：本轮在途结果丢弃'
    commitEtag()
    if (commentProbeFailed) delete entry.etag
    return
  }
  const wakeQueueKey = entry.id + '|' + fresh.map((item) => String(item.number) + '@' + String(item.updated_at || '')).join(',')
  const wakeChannel = wakeChannelOf(entry)
  // 把恢复得到的 agent 一并交给投递层：`wake()` 内部还会核对一次 agent，
  // 让它用**这个**而不是重新 get()（见 wake() 里那段注释）。
  wakeFn(ctx, entry.sessionId, wakeText, (result) => {
    settleWakeResult(result, listed).catch((error) => {
      setEntryError(entry, '唤醒结算失败：' + String(error && error.message || error))
      persistEntry(entry)
    })
  }, wakeQueueKey, brand ? brand.brandName : undefined, wakeChannel, liveAgent)
}

/** 一条唤醒消息里最多铺开几条 PR 评论（Gitee 的 per_page 是 100，停机恢复时会一次拿到很多）。 */
const MAX_PR_COMMENTS_PER_WAKE = 10

/**
 * PR 响应轮询（PR 版；issue 版是 pollOnce/pollWithItems，两者刻意分开）。
 *
 * 三条不能破的规矩：
 * 1. **只读**：只拉「我开的、还开着的 PR」和它们的评论，绝不写评论/标签/状态。
 *    回评由会话看过唤醒消息之后自己做 —— 这是设计约束，不是图省事。
 * 2. **水位只在真正消费之后前移**：碰见 observe、无新评论、退避、唤醒失败一律不动
 *    `seenComments`；否则会话忙的那一轮评论就永久丢了（AGENTS 坑表第 2 条的同类问题）。
 * 3. `seenComments` 是人手也会改的状态字段，可能被改成 null / 数组 / 字符串：
 *    读的时候一律兜底，写之前先归一成对象。
 *
 * `deps` 只为测试注入（生产不传）：{ ghRun, fetchImpl, wake, selfLogin }。
 */
/**
 * 一批新评论里最新的 id。
 *
 * **不能取末条。** Gitee 的评论接口带 `direction=desc`（最新在首条），GitHub 的
 * `comments(last:10)` 是升序（最新在末条）—— 两种顺序都被真实接口用过。取末条在
 * Gitee 上会退到最旧那一条：`advanceSeen` 是「只许前进」，没前进就等于这一批
 * 评论每条都要重报一轮，12 条评论叫醒 12 次、对方看到 12 条重复回评。
 * 取 max 才与设计文档「seenComments[pr] = 最新评论 id」的语义一致。
 */
function latestCommentId(list) {
  let max = 0
  for (const comment of Array.isArray(list) ? list : []) {
    const id = Number(comment && comment.id)
    if (Number.isFinite(id) && id > max) max = id
  }
  return max
}

/**
 * 首次同步时把一个 PR 的讨论评论**全部**拉下来（REST 分页）。
 *
 * 为什么不用 GraphQL 里那份：`comments(last:100)` 单页上限就是 100，超过就看不到
 * 更早的 —— 而首次同步（seenId=0）恰恰需要最旧那条，否则水位一推，更早的评论
 * 永久低于水位、再也不会被报（2026-11-13 外部 review 的第 3 点：已有 id 1..14、
 * 服务端只回 5..14，首轮 seen=14 后 1..4 永远不再唤醒）。REST 支持 `page` 翻页。
 *
 * 只在首次同步走这里；之后的增量用 GraphQL 随列表带回来的那 100 条就够（每轮新评论
 * 通常只有几条）。翻页 10 页（1000 条）封顶，病态 PR 不能把一轮轮询拖成分钟级。
 */
async function fetchAllIssueComments(ghRun, repo, number) {
  const all = []
  const maxPages = 10
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await ghRun('gh', ['api', `repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`], {
      timeoutMs: 45_000,
      env: ghEnv(),
    })
    if (!res || res.code !== 0) {
      return { ok: false, error: redact(String((res && res.stderr) || '拉取 PR 评论失败').trim()) }
    }
    let data = null
    try {
      data = JSON.parse(String((res && res.stdout) || ''))
    } catch {
      return { ok: false, error: '评论返回不是合法 JSON' }
    }
    if (!Array.isArray(data)) return { ok: false, error: '评论列表不是数组' }
    if (data.length === 0) break
    for (const item of data) {
      const cid = Number(item && item.id)
      if (!Number.isFinite(cid)) continue
      all.push({
        id: cid,
        author: item.user && item.user.login ? String(item.user.login) : '',
        body: String(item.body || ''),
        createdAt: item.created_at ? String(item.created_at) : '',
      })
    }
    if (data.length < 100) break
  }
  return { ok: true, comments: all }
}

async function pollPrOnce(ctx, entry, baseMs, brand = null, deps = {}) {
  Object.assign(entry, migrateV1Watermark(entry))
  const ghRun = typeof deps.ghRun === 'function' ? deps.ghRun : run
  const wakeFn = typeof deps.wake === 'function' ? deps.wake : wakeMerged
  const provider = providerKind(entry.provider)
  // 手改状态文件可能造出 provider=gitlab 的 PR 守（工具入口已经拒了）。
  // 不显式拦住的话它会被当成 GitHub 去跑 gh —— 每轮一次 404，面板却显示「守着」。
  if (provider === PROVIDERS.GITLAB) {
    setEntryError(entry, 'GitLab 的 MR 评审监控尚未支持（本轮只有 issue 守）：先 watch_stop 停掉这条 PR 守')
    entry.deferReason = 'unsupported'
    // 也要退避：否则这条死守会按原间隔一直空转，面板上每几秒就多一条同样的错误。
    bumpFailure(entry, baseMs)
    noteEvent(entry, 'defer', entry.lastError)
    return
  }
  const now = () => new Date().toISOString()

  if (entry.activeHours) {
    if (!inActiveHours(entry.activeHours)) {
      enterActiveHoursDefer(entry, msUntilActiveWindow(entry.activeHours), entry.activeHours)
      noteEvent(entry, 'defer', entry.lastDeferred)
      return
    }
  }
  if (entry.nextAt && Date.now() < Date.parse(entry.nextAt)) return

  await flushWakeQueue(ctx, entry.sessionId)
  const afterFlush = readState().watchers[entry.id]
  if (afterFlush && afterFlush.seenComments && typeof afterFlush.seenComments === 'object') {
    entry.seenComments = afterFlush.seenComments
  }
  if (afterFlush && afterFlush.obs) {
    entry.obs = afterFlush.obs
    entry.round = afterFlush.round
    syncPrCommentsProjection(entry)
  }

  const token = provider === 'gitee' ? (readSecrets().giteeToken || '') : ''
  const self = deps.selfLogin !== undefined ? String(deps.selfLogin || '') : ((await viewerLogin(provider)) || '')
  if (!normalizeSelf(self)) {
    setEntryError(entry, '取不到当前账号（' + (provider === PROVIDERS.GITEE ? 'Gitee 令牌' : 'gh 登录') + '未配置或失效），本轮跳过：判断不了哪些评论不是自己发的')
    bumpFailure(entry, baseMs)
    noteEvent(entry, 'error', entry.lastError)
    return
  }

  let prs = null
  let failure = null
  let ghRes = null
  let listComplete = true
  if (provider === 'gitee') {
    const res = await listGiteePrs({ repo: entry.repo, token, author: self, fetchImpl: deps.fetchImpl })
    if (res && res.ok) {
      prs = res.prs
      listComplete = !res.truncated
    } else failure = (res && res.error) || '拉取 PR 列表失败'
  } else {
    const res = await ghRun('gh', ['api', 'graphql', '-f', 'query=' + buildPrSearchQuery({ base: entry.repo, first: 100 })], { timeoutMs: 45_000, env: ghEnv() })
    ghRes = res
    const parsed = parsePrSearch(String((res && res.stdout) || ''))
    if (parsed.ok) {
      prs = parsed.prs
      listComplete = !parsed.hasNextPage
    } else {
      const stderr = redact(String((res && res.stderr) || '').trim())
      failure = stderr && res && res.code !== 0 ? stderr : parsed.error
    }
  }

  if (failure) {
    if (absorbGhTimeout(entry, ghRes)) return
    setEntryError(entry, 'pr poll: ' + redact(String(failure)).slice(0, 300))
    bumpFailure(entry, baseMs)
    noteEvent(entry, 'error', entry.lastError)
    return
  }
  if (!Array.isArray(prs)) prs = []

  entry.lastPoll = now()
  entry.lastError = null
  entry.needsReauth = false
  entry.consecutiveFailures = 0
  entry.nextAt = null

  const followed = prs.filter((pr) => isForkPr(pr))

  const seenObject = entry.seenComments && typeof entry.seenComments === 'object' && !Array.isArray(entry.seenComments) ? entry.seenComments : {}
  if (listComplete) {
    const open = followed.map((pr) => pr.number)
    const allowed = new Set(open.map(String))
    for (const key of Object.keys(entry.obs || {})) {
      if (key.startsWith('pr:') && !allowed.has(key.slice(3).split('/')[0])) delete entry.obs[key]
    }
    syncPrCommentsProjection(entry, open)
  } else {
    entry.seenComments = seenObject
    syncPrCommentsProjection(entry)
    noteEvent(entry, 'defer', 'PR 列表可能被截断（' + prs.length + ' 条），本轮不剪水位')
  }

  const batches = []
  const me = normalizeSelf(self)
  for (const pr of followed) {
    const key = `pr:${pr.number}/comment`
    const row = entry.obs && entry.obs[key]
    const seen = prSeenState(entry, row, pr.number)
    const headOid = String(pr.headOid || '')
    let comments = null
    if (provider === 'gitee') {
      const res = await fetchGiteePrComments({ repo: entry.repo, token, number: pr.number, fetchImpl: deps.fetchImpl })
      if (!res || !res.ok) {
        setEntryError(entry, 'pr comments #' + pr.number + ': ' + redact(String((res && res.error) || '拉取 PR 评论失败')).slice(0, 300))
        noteEvent(entry, 'error', entry.lastError)
        continue
      }
      comments = res.comments
    } else if (seen.commentId === 0 && (!row || row.legacy)) {
      // 只有「首次同步」（或 v1 迁移当轮）才走 REST 全量翻页：评论水位 0 且本机没有水位。
      // 不能只判 `seen.commentId === 0` —— 一条**真没有评论**的 PR 水位会一直是 0，
      // 那样每轮都要翻 10 页 REST（红队审计 2026-12-01 的配额噪音）。有 obs 行之后
      // 新评论会随列表自带的窗口回来，够用。
      const all = await fetchAllIssueComments(ghRun, entry.repo, pr.number)
      if (!all.ok) {
        setEntryError(entry, 'pr comments #' + pr.number + ': ' + redact(String(all.error || '拉取 PR 评论失败')).slice(0, 300))
        noteEvent(entry, 'error', entry.lastError)
        continue
      }
      comments = all.comments
    } else {
      comments = Array.isArray(pr.comments) ? pr.comments : []
    }
    const reviews = Array.isArray(pr.reviews) ? pr.reviews : []
    // 三通道一次算清。cursor 取「水位与该通道当前最大值」，两个通道各自只前进不后退；
    // head sha 没有大小关系，只能整值替换，但空串（上游没给）时保留旧值，别把基线清掉。
    const cursor = prCursor({
      commentId: Math.max(seen.commentId, latestCommentId(comments)),
      reviewId: Math.max(seen.reviewId, latestReviewId(reviews)),
      headOid: headOid || seen.headOid,
    })
    if (row && (row.legacy || needsPrCursorMigration(row))) {
      // v1 legacy 行与「老数字水位」走**同一条**：评论基线必须是**旧水位**，不能用在途最新值。
      // `observe()` 对这两类行会把 cursor / delivered.cursor / handled.cursor 一起改写成
      // 传入的位置；传「最新」等于把升级当轮刚到的评论写进 handled，`decideWatermark`
      // 直接判 handled，评论永久丢失（正确性审计 2026-12-01 M1 —— 这正是我第一版引入的回退，
      // 主分支原来的 `legacyCursor: seenId` 就是对的）。
      // review 通道保留旧值（空）：宁可重报一次窗口内已有 review，也不吞当轮刚到的那条。
      // head sha 用当前值：留空会让 `commitChanged('', sha)` 恒 false，通道永久失效。
      const baseline = prCursor({
        commentId: seen.commentId,
        reviewId: seen.reviewId,
        headOid: headOid || seen.headOid,
      })
      applyV2(entry, observeV2(entry, key, baseline, { force: true, round: entry.round + 1 }))
    }
    const freshComments = pickNewComments(comments, seen.commentId).filter((comment) => {
      const author = normalizeSelf(comment && comment.author)
      return author !== '' && author !== me
    })
    // review 与评论是两套 id 空间，必须用各自的水位；拿评论 id 去比 review id 会要么
    // 永远不触发，要么每轮重复触发。
    const freshReviews = pickNewReviews(reviews, seen.reviewId).filter((review) => {
      const author = normalizeSelf(review && review.author)
      return author !== '' && author !== me
    })
    // 对方推了新 commit 时上游**不会**产生新评论：这是唯一能发现「改完代码没留言」的信号。
    // 必须带上作者判定 —— head 分支在我们自己的 fork 上，我们自己 push 也会改 sha，
    // 只看 sha 就会「自己推一版、下一轮叫醒自己」。
    const oidChanged = foreignCommit(seen.headOid, headOid, pr.headAuthor, me)
    const changes = freshComments.length + freshReviews.length + (oidChanged ? 1 : 0)
    if (changes === 0) {
      // 两种「没有起点」都要补，否则 commit 通道永远没有基线：
      // 1) 首次订阅（!row）—— 这条 PR 既没有评论也没有 review 时，下面所有分支都不会写 obs 行，
      //    `seen.headOid` 永远是空串、`commitChanged('', sha)` 恒 false（红队审计 P0）；
      // 2) 本机有行但基线里没有 sha —— 升级后**先** watch_pr_ack（它只写 `p1:<评论>:<review>:-`）、
      //    然后才轮到第一次轮询（正确性审计 m1）。每 PR 只补一次。
      if (!row || (!seen.headOid && Boolean(headOid))) {
        applyV2(entry, observeV2(entry, key, cursor, { force: true, round: entry.round + 1 }))
      }
      continue
    }
    const decision = decideWatermark({
      items: [{ key, cursor, item: pr }], obs: entry.obs, now: Date.now(),
      cooldownMs: 0, batchLimit: entry.batchLimit, wakeTimes: entry.wakeTimes,
      maxWakesPerHour: entry.maxWakesPerHour,
    })
    if (decision.candidates.length > 0) {
      batches.push({
        number: pr.number,
        pr,
        v2Key: key,
        cursor,
        changes,
        fresh: freshComments,
        reviews: freshReviews,
        commit: oidChanged ? headOid : '',
        // 交付回执不能用 cursor：一条消息最多展开 10 条评论，cursor 是「当前全量最大值」，
        // 拿它结算会把没展开的评论一起标成已读（永久静默）。结算位置由 listed 决定，
        // 这里先记住「旧水位 + review/commit 的当前值」，回调里再和 listed 组合。
        seenCommentId: seen.commentId,
        reviewId: Math.max(seen.reviewId, latestReviewId(reviews)),
        headOid: headOid || seen.headOid,
      })
    }
  }

  if (batches.length === 0) {
    entry.deferReason = 'unchanged'
    entry.lastDeferred = null
    return
  }

  // 「攒了几条」按**通道变化数**算，不是只数评论：只有 commit 变化时评论数是 0，
  // 但会话确实被叫醒了一次，面板上的「已攒 N 条」不能显示成 0（那是自相矛盾的状态）。
  const total = batches.reduce((sum, batch) => sum + batch.changes, 0)

  if (entry.observe === true) {
    entry.deferReason = 'observe'
    entry.lastDeferred = '仅观察：本轮本会唤醒 ' + total + ' 条（' + batches.slice(0, 5).map((batch) => '#' + batch.number + '×' + batch.changes).join(' ') + '）'
    noteEvent(entry, 'observe', entry.lastDeferred)
    return
  }

  const sessionCap = Math.max(1, Number(entry.sessionMaxWakes) || DEFAULT_SESSION_WAKES)
  const sessionUsed = sessionWakesLastHour(Object.values(readState().watchers || {}), entry.sessionId)
  if (sessionUsed >= sessionCap) {
    entry.lastDeferred = '这条会话一小时内已被唤醒 ' + sessionUsed + ' 次（上限 ' + sessionCap + '），已攒 ' + total + ' 条待处理'
    entry.deferReason = 'cap-session'
    noteEvent(entry, 'cap-session', entry.lastDeferred)
    return
  }

  const cap = Math.max(1, Number(entry.maxWakesPerHour) || 6)
  entry.wakeTimes = pruneWakeTimes(entry.wakeTimes)
  if (entry.wakeTimes.length >= cap) {
    const freeAt = nextWaketimeAt(entry.wakeTimes, cap)
    const waitMin = Math.max(1, Math.round((freeAt - Date.now()) / 60000))
    entry.lastDeferred = `每小时最多唤醒 ${cap} 次，已攒 ${total} 条待处理（约 ${waitMin} 分钟后可再唤醒）`
    entry.deferReason = 'cap-watcher'
    noteEvent(entry, 'cap-watcher', entry.lastDeferred)
    return
  }

  const subGate = decideWake('idle', await runningSubagents(ctx, entry.sessionId))
  if (!subGate.ok) {
    entry.lastDeferred = String(subGate.reason || '子任务在跑') + '，已攒 ' + total + ' 条待处理'
    entry.deferReason = 'busy'
    noteEvent(entry, 'defer', entry.lastDeferred)
    return
  }

  const auditMode = entry.auditMode === 'inline' ? 'inline' : 'subagent'
  const auditLines = []
  if (entry.audit === true) auditLines.push('审计: 开启（' + auditMode + ' 模式）')
  if (entry.adversarialAudit === true) auditLines.push('对抗性审计: 开启（' + auditMode + ' 模式）')

  const listedByPr = new Map()
  // 图片（v1）：GraphQL 只带回了评论 body（PR 正文没有现成字段，v1 不覆盖正文图片 ——
  // 为此重写整条 GraphQL 查询不划算）。只取**这一批真的要展开的**评论里提到的图。
  const imageToken = provider === 'github' ? String(readSecrets().token || '') : ''
  const sections = []
  for (const batch of batches) {
    const ordered = [...batch.fresh].sort((a, b) => Number(a.id) - Number(b.id))
    const listed = ordered.slice(0, MAX_PR_COMMENTS_PER_WAKE)
    listedByPr.set(batch.number, listed)
    const rest = batch.fresh.length - listed.length
    let text = buildPrWakeText({
      base: entry.repo,
      number: batch.number,
      title: batch.pr.title,
      branch: batch.pr.headRef,
      comments: listed,
      // review 与 commit 也放进消息：对方只点 Request changes、或只推了 commit 时，
      // comments 是空的，缺了这两项消息就只剩一个空标题。
      reviews: batch.reviews,
      commit: batch.commit,
      goal: entry.goal,
      audit: entry.audit === true,
      adversarialAudit: entry.adversarialAudit === true,
      auditMode: entry.auditMode,
    })
    if (rest > 0) {
      // 标题重写要用「通道变化数」而不是评论数：这一批可能同时带 review / commit，
      // 只写评论数会让客户以为消息里还有没列出来的评论。
      text = text.replace(/^[^\n]*/, '【PR 响应】' + entry.repo + '#' + batch.number + ' 有 ' + batch.changes + ' 条新动态（评论只展开前 ' + listed.length + ' 条）')
      text += '\n还有 ' + rest + ' 条没展开（一条消息最多列 ' + MAX_PR_COMMENTS_PER_WAKE + ' 条），回评前在 PR 页看全量。'
    }
    const imageLines = await collectImageLines({
      repo: entry.repo,
      kind: 'pr',
      number: batch.number,
      texts: listed.map((comment) => comment && comment.body),
      provider,
      token: imageToken,
      fetchImpl: deps.fetchImpl,
      label: '#' + batch.number + ' 评论',
    })
    sections.push(appendImageLines(text, imageLines))
  }
  let wakeText = sections.join('\n\n')
  if (auditLines.length > 0) wakeText += '\n\n' + auditLines.join('\n')

  // 排队键用完整 cursor（含 review / commit）：只用评论 id 时，两个「评论没变、只有
  // commit 变了」的轮次会得到同一个键，排队合并会把后一轮吞掉。
  // 同 pollWithItems：暂停发生在在途期间时，这一轮不许再投递（面板已写「已停用」）。
  if (entry.enabled === false) {
    entry.lastDeferred = '已暂停：本轮在途结果丢弃'
    return
  }
  const wakeQueueKey = 'pr|' + entry.id + '|' + batches.map((batch) => batch.number + '@' + batch.cursor).join(',')
  const wakeChannel = wakeChannelOf(entry)
  // PR 守与 issue 守同样不能把「会话不在内存」当成终态（2026-12-11）。
  // PR 路径原本连存活检查都没有，投递时 wake() 自己去 get() —— 宿主重启后同样会
  // 返回「这个会话已经不在宿主里了」。这里在投递前补一次恢复，与 issue 路径同一份判据。
  let prLiveAgent
  if (entry.executionMode !== 'worker') {
    const prPresence = sessionPresence(ctx, entry.sessionId)
    if (!prPresence.inMemory) {
      // **只在能确认「磁盘上还在」时才接管**。
      //
      // PR 路径原本完全没有存活检查，投递由 wake() 自己查；把它改成「查不到就拦」
      // 会带来一个真实风险：宿主替身 / 精简宿主没有 agents 服务，或状态目录里根本
      // 没有会话日志（测试、CI、纯 API 客户端），一律会被判成「会话没了」而停掉整条 PR 守。
      // 那不是本 bug 要修的行为。
      //
      // 所以这里只在**磁盘证据明确存在**时介入（那时旧行为一定是错的：会话在磁盘上、
      // 只是没挂进宿主）；其余情况保持 PR 路径的既有语义，交给 wake() 自己判断。
      if (prPresence.onDisk && !prPresence.serviceUnavailable) {
        const prRecovered = await recoverOrDeferSession(ctx, entry, prPresence)
        if (prRecovered.recovered) {
          prLiveAgent = prRecovered.agent
        } else if (prRecovered.deferred) {
          // 恢复失败：写清原因并顺延这一轮（水位不推进，恢复后仍会重报）。
          entry.lastDeferred = prRecovered.deferred
          persistEntry(entry)
          return
        }
      }
    }
  }
  wakeFn(ctx, entry.sessionId, wakeText, (result) => {
    if (result && result.ok) {
      const records = batches.map((batch) => {
        const listed = listedByPr.get(batch.number) || []
        return {
          key: batch.v2Key || `pr:${batch.number}/comment`,
          // 评论只推进到**真正展开的最后一条**（没展开的下轮继续报）；review 与 head sha
          // 已经整批写进消息，按当前值推进，否则下一轮会把同一个 review / commit 再报一次。
          cursor: prCursor({
            commentId: Math.max(batch.seenCommentId || 0, latestCommentId(listed)),
            reviewId: batch.reviewId || 0,
            headOid: batch.headOid || '',
          }),
          item: batch.pr,
        }
      })
      const settled = commitDeliveryReceipt({
        state: entry, listed: records,
        receipt: { ok: true, deliveredKeys: records.map((record) => record.key) },
      })
      applyV2(entry, settled.state)
      syncPrCommentsProjection(entry)
      entry.lastWake = now()
      entry.wakeTimes = pruneWakeTimes([...(Array.isArray(entry.wakeTimes) ? entry.wakeTimes : []), Date.now()])
      entry.lastWakeCount = total
      entry.lastBatch = batches.map((batch) => batch.number)
      entry.deferReason = null
      entry.lastDeferred = null
      entry.consecutiveFailures = 0
      entry.nextAt = null
      noteEvent(entry, 'wake', 'PR 唤醒：' + batches.map((batch) => '#' + batch.number + '×' + batch.changes).join(' '))
    } else {
      const reason = String((result && result.reason) || '')
      const busy = Boolean(result && result.queued) || /busy|running|idle|排队|队列|正忙/i.test(reason)
      if (busy) {
        entry.deferReason = 'busy'
        // 有 reason 就用 reason：`result.reason` 本来就说清了是排队、还是 agent busy。
        entry.lastDeferred = reason || '会话正忙，下一轮重试'
        noteEvent(entry, 'wake-deferred', entry.lastDeferred)
      } else {
        setEntryError(entry, 'wake: ' + (reason || '投递失败'))
        bumpFailure(entry, baseMs)
        noteEvent(entry, 'wake-failed', entry.lastError)
      }
    }
    persistEntry(entry)
  }, wakeQueueKey, brand ? brand.brandName : undefined, wakeChannel, prLiveAgent)
}

// @param {(sessionId: string) => string} [probeStatus] 可选：查目标会话当前状态。
//   拿不到就返回空字符串 —— receiptState 会退回 delivered-waiting，**不猜**。
function prStatusView(entries, sessionId = null, probeStatus = null) {

  // 同一会话可能有多条守，状态只查一次（探测是同步调用，重复查没意义）
  const statusCache = new Map()
  const statusOf = (sid) => {
    if (!probeStatus || !sid) return ''
    if (!statusCache.has(sid)) {
      let st = ''
      try { st = String(probeStatus(sid) || '') } catch { st = '' }
      statusCache.set(sid, st)
    }
    return statusCache.get(sid)
  }
  const all = (Array.isArray(entries) ? entries : Object.values(entries || {}))
    .filter((w) => w && (w.kind === 'pr' || String(w.id || '').startsWith('pr:')))
  // 只看本会话的守：会话之间本来是隔离的，不按 sessionId 过滤会把别的会话的
  // repo / goal / workdir 一起抖出来（2026-11-13 外部 review 的 B8）。
  // 分派建立的守例外：接收方与建守人都能看见（用 canManageWatcher，不是全放开）。
  const list = sessionId ? all.filter((w) => canManageWatcher(w, sessionId)) : all
  const id = sessionId || (list[0] && list[0].sessionId) || null
  const used = id ? sessionWakesLastHour(list, id) : 0
  const cap = Number((list[0] && list[0].sessionMaxWakes)) || DEFAULT_SESSION_WAKES
  return {
    // 消费方靠它判断字段语义有没有变；改字段时这个数一起加
    schemaVersion: 1,
    session: { id, used, cap, capped: countCapped(list) },
    watchers: list.map((w) => {
      const seen = w.seenComments && typeof w.seenComments === 'object' && !Array.isArray(w.seenComments) ? w.seenComments : {}
      return {
        // 等待回执（与 issue 守同一判据，两条路径不能各写一份）
        // 第三参是对目标会话的状态探测：能拿到「在跑」就报 delivered-working，
        // 说清「它在干活」而不是「它在等你」。
        receipt: receiptState(w, Date.now(), statusOf(w.sessionId)),
        id: w.id || null,
        repo: w.repo || null,
        provider: providerKind(w.provider),
        sessionId: w.sessionId || null,
        kind: 'pr',
        enabled: w.enabled !== false,
        // 兜底值必须和新建默认值一致（60），否则面板回显 300、一保存就把 60 写成 300
        // —— 2026-11-17 用户实测（三条守全变 300）的根因就在这里。
        intervalSec: Number(w.intervalSec) || 60,
        seenComments: { ...seen },
        tracked: Object.keys(seen).length,
        observe: w.observe === true,
        activeHours: w.activeHours || null,
        audit: w.audit === true,
        adversarialAudit: w.adversarialAudit === true,
        auditMode: w.auditMode === 'inline' ? 'inline' : 'subagent',
        goal: w.goal || null,
        deferReason: w.deferReason || null,
        lastDeferred: w.lastDeferred || null,
        lastPoll: w.lastPoll || null,
        lastWake: w.lastWake || null,
        lastWakeCount: Number(w.lastWakeCount) || 0,
        consecutiveFailures: Number(w.consecutiveFailures) || 0,
        nextAt: w.nextAt || null,
        lastError: w.lastError || null,
      }
    }),
  }
}

export function apply(ctx, options = {}) {
  // 品牌配置（issue #11）：options 是 cordis 按 Config 校验后的对象；
  // 直接调用（单测 / 老宿主）时由 resolveBrandConfig 兜住默认值。
  const brand = resolveBrandConfig(options)
  // 更新 runner 可注入：路由测试绝不发起真实安装；生产默认走 shell:false 的 CLI runner。
  const updateRunner = options.updateRunner || spawnPluginUpdate
  const updateTimeoutMs = options.updateTimeoutMs
  const readInstalledVersion = options.readInstalledVersion || installedVersion
  // 宿主升级（如 0.2.2-rc.1）时最可能变的不是我们的逻辑，而是服务名/形状。
  // 一条守挂了不该拖垮整个插件树：缺服务就只打一条日志，其余能力继续挂。
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    try { console.error('[session-superagent] 宿主没有提供 tools 服务：插件能力不可用，但不影响宿主') } catch {}
    return
  }
  const timers = sharedTimers
  // 一次性定时器（首轮错峰）：**每实例一份** —— teardown 只清自己的，不碰别人的（审核 W5）
  const bootTimers = new Map()
  // 排过的 boot tick 句柄另记一份**从不删**的账：`bootTimers` 在撤销时会被 delete，
  // 从它读不出「那个 timer 到底被 clearTimeout 了没有」（只删一半的变异照样是空 map）。
  // 只给 `__test.bootTimerPending` 读，生产代码不碰。
  const bootArmed = new Map()
  bootTimerProbe = (id) => {
    const handle = bootArmed.get(String(id))
    return Boolean(handle && handle._destroyed !== true)
  }


  // 并发闸的唯一事实源：tick 和 HTTP「立刻」拿到的是两个不同的 entry 对象，
  // 靠 entry.polling 标记永远对不上（审核专员 probe-c 实证：同一条被唤醒 3 次）。
  // 跨模块实例共享：旧实例还没跑完的那轮，新实例不能同时再跑一遍。
  const inFlight = sharedInFlight

  /** 后台查一次仓库权限：push=false 说明只能读，回写评论/标签都会 403。 */
  const probeAccess = async (entry) => {
    // Gitee / GitLab 走 REST：`gh api repos/...` 对它必然 404，硬探会把「只读」误报成常态
    if (isGitlab(entry)) {
      try {
        const res = await gitlabProject({ host: gitlabHostOf(entry), project: entry.repo, token: restTokenFor(entry) })
        if (!res.ok) return
        entry.repoAccess = mapGitlabRepoAccess(entry.repo, res.data || {})
        persistEntry(entry)
      } catch { /* 探测失败不影响主流程 */ }
      return
    }
    if (isGitee(entry)) {
      try {
        const res = await giteeRepo({ repo: entry.repo, token: String(readSecrets().giteeToken || '') })
        if (!res.ok) return
        entry.repoAccess = mapGiteeRepoAccess(entry.repo, res.data || {})
        persistEntry(entry)
      } catch { /* 探测失败不影响主流程 */ }
      return
    }
    try {
      const res = await run('gh', ['api', 'repos/' + entry.repo, '--jq',
        '{push: .permissions.push, private: .private, fork: .fork, hasIssues: .has_issues, archived: .archived, disabled: .disabled, parent: (.parent.full_name // null)}'],
      { timeoutMs: 20000, env: ghEnv() })
      if (res.code !== 0) return
      const info = JSON.parse(res.stdout)
      entry.repoAccess = {
        repo: entry.repo,
        push: info.push === true,
        private: info.private === true,
        fork: info.fork === true,
        hasIssues: info.hasIssues !== false,
        archived: info.archived === true,
        disabled: info.disabled === true,
        parent: info.parent || null,
        checkedAt: new Date().toISOString(),
      }
      persistEntry(entry)
    } catch { /* 探测失败不影响主流程 */ }
  }

/**
 * 人工触发的一轮轮询。三个入口共用：「立即」按钮、从暂停恢复、以及恢复后补跑。
 *
 * 三件事必须一起做，少一件就是用户报障那个「点了没反应」：
 *   1. **清退避**（`clearBackoff`）—— `pollPrOnce` 第 2 步就是退避早退，
 *      PR 守在退避期里点「立即」会 0 次 gh 调用却回 `202 {polling:true}`；
 *   2. **尊重 `DSH_SUPERAGENT_NO_POLL`** —— `startWatcher` 尊重它（只登记不轮询），
 *      路由单测正是靠它避免真请求；新加的立即轮询不能绕过去；
 *   3. **`inFlight` 去重** —— 定时器与人工请求撞一起会开两个隔离区。
 *
 * 返回 `true` 表示已经排上（调用方回 202），`false` 表示没跑（已有轮询 / 离线开关）。
 */
  const runManualPoll = (entry) => {
    if (!entry || inFlight.has(entry.id)) return false
    // 装了测试替身就说明这条用例明确要求「这一轮要发生」，不看离线开关
    // （否则路由单测永远观察不到轮询到底有没有跑）。
    if (!manualPollerOverride && process.env.DSH_SUPERAGENT_NO_POLL === '1') return false
    // 清退避放在「确定要跑」之后：这一轮都不跑的时候不该顺手改掉操作者的退避状态。
    clearBackoff(entry)
    const everyMs = Math.max(30, Number(entry.intervalSec) || 60) * 1000
    const poller = manualPollerOverride || (entry.kind === 'pr' ? pollPrOnce : pollOnce)
    inFlight.add(entry.id)
    poller(ctx, entry, everyMs, brand)
      .catch(() => {})
      .finally(() => { inFlight.delete(entry.id); persistEntry(entry) })
    return true
  }

  const startWatcher = (entry) => {
    if (timers.has(entry.id)) return
    const every = Math.max(30, Number(entry.intervalSec) || 60) * 1000
    // 首轮错峰：多条守同间隔时不要整点一起发车（之后按 every 稳定推进，不累积漂移）
    const firstDelay = jitterMs(entry.id, Math.min(5000, every * 0.1))

    const tick = async () => {
      // A pause (or delete) can land between two ticks; never poll a watcher
      // the operator has just switched off.
      if (!isEnabled(entry)) return
      // 连续失败后的退避窗口：到点之前一律不碰 API
      if (entry.nextAt && Date.now() < Date.parse(entry.nextAt)) return
      // 同一个 watcher 不允许两轮并跑（手动「立刻」+ 定时器撞一起会开两个隔离区）
      if (inFlight.has(entry.id)) return
      inFlight.add(entry.id)
      try {
        // PR 守走 PR 版轮询：issue 版的 seen/ack/过滤器语义与 PR 完全不同（水位是评论 id），
        // 混在一起只会互相踩。区别只在轮询入口，退避/持久化/暂停这些公共逻辑共用。
        if (entry.kind === 'pr') await pollPrOnce(ctx, entry, every, brand)
        else await pollOnce(ctx, entry, every, brand)
        // GitHub 要求的间隔比我们的长：把下一轮推到它之后（成功路径也生效）
        const floor = (Number(entry.minIntervalSec) || 0) * 1000
        if (floor > every) entry.nextAt = new Date(Date.now() + floor).toISOString()
      } catch (error) {
        // 未预期的异常（比如宿主上下文/服务不可用）也必须退避：
        // 之前只写 lastError，于是坏掉的 watcher 会按 intervalSec 无限重试（真机踩到过）。
        setEntryError(entry, String((error && error.message) || error))
        bumpFailure(entry, every)
      } finally {
        inFlight.delete(entry.id)
        persistEntry(entry)
      }
    }
    // unref：宿主本来不会退出，但测试进程不该被这个定时器吊住
    timers.set(entry.id, setInterval(tick, every).unref?.())

    // DSH_SUPERAGENT_NO_POLL=1 只登记不轮询（路由层单测用，避免真去请求 GitHub）
    if (process.env.DSH_SUPERAGENT_NO_POLL === '1') return
    // 首轮按确定性抖动错峰（0~5 秒），之后按 every 稳定推进
    if (firstDelay > 0) {
      // 这个一次性定时器**也要能取消**：以前只 unref 不登记，stop 之后它还会 fire 一次
      // （审核 W1）—— 删掉/暂停的守会「诈尸」轮询一轮。
      const boot = setTimeout(() => { bootTimers.delete(entry.id); bootArmed.delete(entry.id); tick() }, firstDelay)
      boot.unref?.()
      bootTimers.set(entry.id, boot)
      bootArmed.set(entry.id, boot)
    } else {
      tick()
    }
  }

  // Must run before the entry leaves the state file: a live tick would
  // otherwise `persistEntry` the just-deleted watcher straight back.
  const stopWatcher = (id) => {
    // 首轮的错峰定时器也要取消，否则删掉的守还会 tick 一次（W1）
    const pending = bootTimers.get(id)
    if (pending) { clearTimeout(pending); bootTimers.delete(id) }
    const timer = timers.get(id)
    if (timer === undefined) return false
    clearInterval(timer)
    timers.delete(id)
    return true
  }

  /**
   * 版本检查：问 npm registry 最新版是多少，和本实例版本比。
   * GET 只读；POST 仅在 guardWrite 通过后复用这里的 latest 并交给受控更新 runner。
   * 10 分钟内存缓存，避免面板每次刷新都打 registry。
   */
  // /state 的体积预算：每守最多 6 条事件、全局最多 240 条（约 100 KB 内）
const STATE_EVENTS_PER_WATCHER = 6
const STATE_EVENTS_BUDGET = 240

const UPDATE_CACHE_MS = 10 * 60 * 1000
  let updateCache = null
  let updateCacheGeneration = 0
  // 非零退出、spawn_error 与 timeout 同样可能已经部分改盘。包装 runner 的 Promise，
  // 只有它真正 settle 才失效缓存并递增 generation；外层 504 时若仍 pending，这里不会执行。
  // validate/profile 等尚未调用 runner 的失败自然也不会碰到这段清理。
  const runUpdateAndInvalidateCache = async (request) => {
    try {
      return await updateRunner(request)
    } finally {
      updateCacheGeneration += 1
      updateCache = null
    }
  }
  // 审核 T19：强制刷新（?refresh=1）没有任何节流 —— 任意网页可以反复触发它去打 npm registry。
  // 60 秒内最多真查一次；其余走缓存（面板上的「刷新」按钮不受影响，人点不了这么快）。
  let lastForcedUpdateAt = 0
  const UPDATE_FORCE_MIN_MS = 60 * 1000
  const checkUpdate = async (force) => {
    const mayForce = force && Date.now() - lastForcedUpdateAt >= UPDATE_FORCE_MIN_MS
    if (mayForce) lastForcedUpdateAt = Date.now()
    if (!mayForce && updateCache && Date.now() - updateCache.at < UPDATE_CACHE_MS) return updateCache.value
    const generation = updateCacheGeneration
    const current = SERVER_VERSION
    const installed = readInstalledVersion()
    // 磁盘是否可更新只看 installedVersion；running/current 仅在安装版本不可用时兜底。
    const baseline = isStrictSemver(installed) ? installed : current
    const value = {
      current,
      runningVersion: current,
      installedVersion: installed,
      latest: null,
      publishedAt: null,
      hasUpdate: false,
      command: '',
      error: null,
    }
    // 离线开关：单测不该依赖 npm registry（一次网络抖动就会让整条门禁变红）
    if (process.env.DSH_SUPERAGENT_UPDATE_OFFLINE === '1') {
      value.command = 'dsh plugin --profile <你的 profile> add dsh-session-superagent@latest'
      if (generation === updateCacheGeneration) updateCache = { at: Date.now(), value }
      return value
    }
    try {
      const res = await fetch('https://registry.npmjs.org/' + encodeURIComponent('dsh-session-superagent') + '/latest', {
        signal: AbortSignal.timeout(5000),
        headers: { accept: 'application/json' },
      })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const body = await res.json()
      value.latest = typeof body.version === 'string' ? body.version : ''
      if (!isStrictSemver(value.latest)) throw new Error('npm registry 返回的 latest 不是严格 semver')
      const published = typeof body.dist?.tarball === 'string' ? body.dist.tarball : ''
      if (published) value.publishedAt = published
      value.hasUpdate = compareSemver(value.latest, baseline) === 1
      value.command = 'dsh plugin --profile <你的 profile> add dsh-session-superagent@' + (value.latest || 'latest')
    } catch (error) {
      value.error = String((error && error.message) || error).slice(0, 160)
    }
    if (generation === updateCacheGeneration) updateCache = { at: Date.now(), value }
    return value
  }

  /**
   * 门禁 provider 解析（G2）：宿主/第三方插件注入的 `ctx.get('gate')` 优先，
   * 缺失时回退到 `@mycf711/dsh-gate` 的 `createGate()`。这样门禁实现可以整体替换，
   * 而四条 /gates 路由的响应形状不变。
   */
  const resolveGate = (options) => {
    const injected = typeof ctx.get === 'function' ? ctx.get('gate') : undefined
    return injected || createGate(options)
  }

  // Read-only status endpoints for the web panel. `httpServer` is looked up
  // through ctx.inject: the service may load after this plugin, and ctx.get()
  // does not wait for it.
  const registerRoutes = (httpServer) => {
    if (!httpServer || typeof httpServer.register !== 'function') return
    for (const dispose of activeRoutes) { try { dispose() } catch {} }
    activeRoutes.length = 0
    // W5（旧实例晚到 dispose 会掐死新实例）**暂缓**：改成「只清自己的」会让 routes 注册路径整片挂掉，
    // 风险/收益不划算。先按原样全清 —— 等能拆得更小时再做。
    for (const handle of timers.values()) { try { clearInterval(handle) } catch {} }
    timers.clear()
    for (const handle of bootTimers.values()) { try { clearTimeout(handle) } catch { /* 已停 */ } }
    bootTimers.clear()
    const routes = []
    // 宿主热重载时旧实例的路由可能还没 dispose；一条重复会让整个 try 崩掉，
    // 面板和所有接口一起 404（2026-11-02 真机踩到 webserver: duplicate exact route）。
    // 改成每条路由单独容错：重复的那条记下来，其余照常注册。
    const failedRoutes = []
    const attempted = []
    const addRoute = (options) => {
      attempted.push(options)
      try {
        const dispose = httpServer['register'](options)
        routes.push(dispose)
        activeRoutes.push(dispose)
      } catch (error) {
        failedRoutes.push(String((error && error.message) || error).slice(0, 120))
      }
    }
    const record = (kind, detail) => {
      const state = readState()
      state.client = state.client || {}
      state.client[kind] = { at: new Date().toISOString(), detail }
      writeState(state)
    }
    try {
      addRoute({
        kind: 'exact',
        path: '/session-superagent/state',
        handler: async (req, res) => {
          if (req.method !== 'GET') { res.statusCode = 405; res.end('method not allowed'); return }
          const scope = requestSessionScope(req)
          if (scope.error) return json(res, 400, { error: scope.error })
          const focusSession = scope.sessionId
          const state = readState()
          // 审核 T37 M1：状态文件里只要有一个 `null` 值（手改、旧版写坏、半截写入），
          // `/state` 就会在 `w.id` 上抛 —— **整个面板全灭**。`watch_status` 早就有 filter(Boolean)，
          // 这里漏了同一个过滤。
          const allWatchers = Object.values(state.watchers || {}).filter(Boolean)
          // sessionId 是服务端硬过滤，不只是前端隐藏；全局旧入口与 scope=global 才保留全量。
          // 可见性用 canManageWatcher 而不是 sessionId 相等：分派建立的守，接收方与建守人
          // 都要能看见（否则 Hub 在自己的面板上完全看不到它派出去的守）。
          // 「不把别的会话的 repo/goal 抖出来」这条依然成立：既非接收方也非建守人的守不可见。
          const visibleWatchers = focusSession
            ? allWatchers.filter((watcher) => canManageWatcher(watcher, focusSession))
            : allWatchers
          // 只有 GitHub 守才需要 `gh`：全 Gitee / 全 GitLab 的客户看到「gh 未登录」是纯噪音，
          // 而且那两条探测每次都要 spawn 一个进程（面板 5 秒一刷）。
          const needsGh = visibleWatchers.some((w) => w && isGithub(w))
          if (needsGh) tokenScopes().catch(() => {})
          const gh = needsGh ? await ghHealth() : { ok: null, skipped: '没有 GitHub 守' }
          // 全局预算：守越多，每守分到的事件条数越少（100 条守时每人 2 条，总量 ≤ 240）
          const perWatcherEvents = Math.max(1, Math.min(STATE_EVENTS_PER_WATCHER, Math.floor(STATE_EVENTS_BUDGET / Math.max(1, visibleWatchers.length))))
          const watchers = visibleWatchers.map((w) => ({
            id: w.id || (w.repo + '#' + w.sessionId),
            repo: w.repo,
            // 面板要能一眼分出 GitHub / Gitee / GitLab：否则行内只能靠 id 前缀猜
            provider: providerKind(w.provider),
            // host 只在 GitLab 条目上出现（自建实例）；面板靠它把 repo 拼回
            // `gitlab:host/group/proj` 再保存，否则编辑会变成「新建一条同名守」。
            ...(isGitlab(w) ? { host: gitlabHostOf(w) } : {}),
            executionMode: w.executionMode === 'worker' ? 'worker' : undefined,
            ackLabel: w.ackLabel || defaultAckLabel(w.provider, brand.defaultAckLabels),
            // 会话忙时真正排在 FIFO 里的条数；0 表示没有排队，不靠猜 lastDeferred。
            queuedWakes: wakeQueueCount(w.sessionId, ctx),
            sessionId: w.sessionId,
            // PR 响应监控（Task 6）：面板靠 kind 决定「审计 / 对抗性审计 / 执行方式」三项显不显示。
            // 老状态文件没有 kind 字段，用 id 前缀兜底 —— 与 migratePrWatchers / prStatusView 同一判法。
            kind: w.kind === 'pr' || String(w.id || (w.repo + '#' + w.sessionId)).startsWith('pr:') ? 'pr' : 'issue',
            intervalSec: w.intervalSec,
            enabled: isEnabled(w),
            cursor: w.cursor ?? null,
            lastPoll: w.lastPoll ?? null,
            ...(() => {
              const health = pollHealth(w, { bootAt: bootPollBootAt() })
              return STOPPED_STATES.has(health.state) ? { poll: health.state } : {}
            })(),
            lastWake: w.lastWake ?? null,
            lastWakeCount: w.lastWakeCount ?? 0,
            // 最近唤醒的那一条（编号 + 标题 + 类型）：弹层「正在处理哪一条」的唯一数据来源。
            // lastBatch 只有编号且客户端从不读；这里只回一条，条数看 lastWakeCount，
            // 否则 batchLimit 调大后 /state 会撞 50KB 门禁而弹层一行根本放不下。
            lastWakeItem: w.lastWakeItem && typeof w.lastWakeItem === 'object' ? w.lastWakeItem : null,
            lastAbsorbed: w.lastAbsorbed ?? 0,
            lastError: w.lastError ?? null,
            // 面板只读/写这组 filters；skipBots/skipDrafts/skipClosed 是轮询内部配置。
            // 显式投影既保留 onlyNewComments，也避免每个守重复回传客户端从不读的三个布尔。
            filters: w.filters && typeof w.filters === 'object' && !Array.isArray(w.filters) ? {
              labels: Array.isArray(w.filters.labels) ? w.filters.labels : [],
              ignoreLabels: Array.isArray(w.filters.ignoreLabels) ? w.filters.ignoreLabels : [],
              onlyAssigned: w.filters.onlyAssigned === true,
              // 默认 false 省略以守住 20 守 /state 体积；客户端与 normalizeFilters 缺省都按 false。
              ...(w.filters.onlyNewComments === true ? { onlyNewComments: true } : {}),
              assignee: w.filters.assignee || null,
              allowAuthors: Array.isArray(w.filters.allowAuthors) ? w.filters.allowAuthors : [],
              // 可信机器人：要投影出去，否则面板/状态里看不到它，用户以为没生效。
              trustedBots: Array.isArray(w.filters.trustedBots) ? w.filters.trustedBots : [],
            } : null,
            batchLimit: w.batchLimit ?? 5,
            maxWakesPerHour: w.maxWakesPerHour ?? DEFAULT_WAKES_PER_HOUR,
            sessionMaxWakes: w.sessionMaxWakes ?? 12,
            consecutiveFailures: w.consecutiveFailures ?? 0,
            nextAt: w.nextAt ?? null,
            lastDeferred: w.lastDeferred ?? null,
            observe: w.observe === true,
            // 审计三项：面板表单直接渲染它们，/state 少一个字段面板就安静地显示 undefined。
            audit: w.audit === true,
            adversarialAudit: w.adversarialAudit === true,
            auditMode: w.auditMode === 'inline' ? 'inline' : 'subagent',
            // 审核 T37 M2：`?? []` 只挡 null/undefined —— 字段是数字时 `.slice` 不是函数，`/state` 直接 500。
            filteredLog: (Array.isArray(w.filteredLog) ? w.filteredLog : []).slice(-5),
            filterCounts: w.filterCounts ?? {},
            repoAccess: w.repoAccess ?? null,
            lastReopened: w.lastReopened ?? null,
            priority: w.priority ?? null,
            // PR 守不做隔离执行：`prepareIsolation` 要在 `entry.workdir` 的本地仓库里建 worktree，
            // 而 PR 在别人的仓库里，建出来的树对修复毫无用处。对外不再返回这几个字段，
            // 面板据此也不渲染「隔离执行 / 隔离工作目录」（2026-11-13 review B7）。
            ...(w.kind === 'pr' ? {} : {
              isolated: w.isolated === true,
              workdir: w.workdir ?? null,
              lastWorktree: w.lastWorktree ?? null,
              isolateKeepDays: w.isolateKeepDays ?? DEFAULT_ISOLATE_KEEP_DAYS,
              maxIsolated: w.maxIsolated ?? 5,
            }),
            activeHours: w.activeHours ?? null,
            history: (Array.isArray(w.history) ? w.history : []).slice(-5),
            // 唤醒质量（《为什么做这个产品》的三个成功指标）：没有这三个数，「不打断」只是信念
            quality: wakeQuality(w),
            events: (Array.isArray(w.events) ? w.events : []).slice(-perWatcherEvents),
            // 同一个仓库被别的会话也守着：客户该知道「还有谁在看」
            otherSessions: focusSession ? [] : visibleWatchers.filter((peer) => peer && peer.repo === w.repo && peer.sessionId !== w.sessionId).map((peer) => peer.sessionId),
            // 分类放在服务端做一次：面板按 kind 给「下一步」按钮，不用自己解析中文
            lastErrorKind: w.lastError ? classifyGhError(String(w.lastError)).kind : null,
            lastErrorAt: w.lastErrorAt || null,
            needsReauth: w.needsReauth === true,
            deferReason: w.deferReason ?? null,
            daily: dailySummary(w.dailyWakes),
            busy: busierThanUsual(dailySummary(w.dailyWakes)),
            silentWakes: w.silentWakes ?? 0,
            note: focusSession || scope.explicitGlobal ? (w.goal ?? '') : '',
            title: sessionTitle(w.sessionId),
            // 分派后的归属：worker=false 表示「这是派给我（被唤醒方）的」，
            // owner=我 表示「这是我（建守方）派出去的」。两个都为 false 不该出现（可见性已过滤）。
            foreign: focusSession ? (w.sessionId !== focusSession) : false,
            ownerSessionId: w.ownerSessionId || null,
          }))
          const stateBody = {
            gh,
            // 未路由事件：让使用者看见「有动静但没分派出去」，而不是静默消失。
            // 只暴露计数与最近若干条，不把整份队列推给面板。
            unrouted: {
              count: readUnrouted().length,
              recent: readUnrouted().slice(-5),
            },
            routeBase: activeBase,
            serverVersion: SERVER_VERSION,
            updatedAt: new Date().toISOString(),
            credentials: secretsSummary(),
            sessionGoal: goalView(ctx, focusSession),
            stateSource,
            // 会话级用量：上限够不够，客户应该一眼看到（数据都在状态里，零新增请求）
            sessionUsage: (() => {
              const list = visibleWatchers
              const usage = list.length === 0 ? null : sessionWakesLastHour(list, focusSession)
              const cap = list.length === 0 ? null : (Number(list[0].sessionMaxWakes) || 12)
              const capped = countCapped(list)
              if (usage === null) return null
              const suggest = suggestSessionCap({ used: usage, cap, capped })
              return { used: usage, cap, capped, suggest }
            })(),
            // 版本漂移：文件换了但宿主还在跑老模块（客户端热重载会掩盖这件事）
            installedVersion: installedVersion(),
            runningVersion: SERVER_VERSION,
            triageSignals: TRIAGE_SIGNALS,
            tokenScopes: scopesCache.value || null,
            isolation: isolationReport(visibleWatchers),
            sessionTitle: sessionTitle(focusSession),
            retryPolicy: { budgetAttempts: RETRY_BUDGET_ATTEMPTS, slowCapMinutes: RETRY_SLOW_CAP_MINUTES },
            defaults: { sessionMaxWakes: DEFAULT_SESSION_WAKES, maxWakesPerHour: DEFAULT_WAKES_PER_HOUR, isolateKeepDays: DEFAULT_ISOLATE_KEEP_DAYS, batchLimit: DEFAULT_BATCH_LIMIT },
            // issue #11：品牌与两家默认 ack 标签由服务端下发 —— 客户端不再各自写死「主理鱼」。
            // 放在 stateBody 里就自动进了 ETag 的稳定字段：配置变了，下一次轮询一定不是 304。
            brandName: brand.brandName,
            defaultAckLabels: brand.defaultAckLabels,
            // GitLab 凭证按 host 存：面板要知道「哪些 host 配了令牌」才能显示已配置/未配置。
            // 只回 'configured'，绝不回显令牌（与 /credentials 的 summary 同源）。
            gitlabHosts: gitlabHostsSummary(readSecrets()),
            watchers: watchers.map((w) => ({
              // 等待回执：设计文档 3.3 分支结论（插件拿不到团队 API）走「已投递/等待中」展示，
              // 不依赖任何新接口 —— 判据全在 lastWake / lastAcked 两个已有字段上。
              receipt: receiptState(w),
              ...w,
              goal: focusSession || scope.explicitGlobal ? goalView(ctx, w.sessionId) : null,
            })),
          }
          stateBody.modular = buildModularProjection(
            focusSession ? scopeModularStateToSession(state, focusSession) : state,
            ctx,
          )
          if (scope.legacyGlobal) stateBody.modular = { ...stateBody.modular, draft: null }
          // ETag/304：面板每 5 秒拉一次 /state，没变化时没必要重传整份 JSON ——
          // 和我们自己对 GitHub 做的事一样，只是方向反过来（这次我们是服务端）。
          // 依据：RFC 9110 §15.4.5 规定 304 不带正文，客户端沿用本地缓存。
          const payload = JSON.stringify(stateBody)
          // 注意：updatedAt 每次都变，把它排除在指纹之外，否则 ETag 永远不命中
          const stable = JSON.stringify({ ...stateBody, updatedAt: undefined })
          const etag = '"' + createHash('sha1').update(stable).digest('hex').slice(0, 16) + '"'
          res.setHeader('etag', etag)
          // 测试里的假 req 可能没有 headers，别因此崩
          const inm = String((req.headers && req.headers['if-none-match']) || '')
          if (inm && inm.split(',').map((v) => v.trim()).includes(etag)) {
            res.statusCode = 304
            res.end()
            return
          }
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(payload)
        },
      })
      addRoute({
        kind: 'exact',
        path: '/session-superagent/client-note',
        handler: (req, res) => {
          const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
          const key = String(url.searchParams.get('key') || '')
          // 只接受已知探针键：否则任何网页用一个 <img> 就能往状态文件里塞任意键
          if (CLIENT_NOTE_KEYS.has(key)) {
            record('note:' + key, String(url.searchParams.get('value') || '').slice(0, 300))
          }
          res.statusCode = 204; res.end()
        },
      })
      addRoute({
        kind: 'exact',
        path: '/session-superagent/client-error',
        handler: (req, res) => { record('error', String(req.url).slice(0, 400)); res.statusCode = 204; res.end() },
      })
      // 审核 T19：64KB 以前只是「读完再截断」—— 48MB 的请求体会先把 RSS 从 105MB 顶到 333MB。
      // 现在边读边算，超了立刻 destroy 并返回 413。
      const MAX_BODY_BYTES = 64 * 1024
      const INVALID_JSON_BODY = Symbol('invalid-json-body')
      const INVALID_JSON_BODY_TEXT = '请求体必须是合法 JSON 对象'
      const readBody = (req, res, strict = false) => new Promise((resolve) => {
        const chunks = []
        let bytes = 0
        let aborted = false
        req.on('data', (chunk) => {
          if (aborted) return
          bytes += chunk.length
          if (bytes > MAX_BODY_BYTES) {
            aborted = true
            try { res.statusCode = 413; res.setHeader('content-type', 'application/json; charset=utf-8'); res.end(JSON.stringify({ error: 'request body too large' })) } catch { /* 尽力而为 */ }
            try { req.destroy() } catch { /* 尽力而为 */ }
            resolve(null)
            return
          }
          chunks.push(chunk)
        })
        req.on('end', () => {
          if (aborted) return
          try {
            // 按字符边界截断：直接 subarray 会切开汉字，剩下的半截被 decodeBody 当成 GBK 整段重解（T16）
            const raw = decodeBody(truncateUtf8(Buffer.concat(chunks), 64 * 1024))
            const parsed = JSON.parse(raw || '{}')
            if (strict && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
              resolve(INVALID_JSON_BODY)
              return
            }
            resolve(parsed)
          } catch { resolve(strict ? INVALID_JSON_BODY : {}) }
        })
        req.on('error', () => resolve(strict ? INVALID_JSON_BODY : {}))
      })
      const json = (res, code, body) => {
        res.statusCode = code
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(body))
      }

      // CORS 不拦简单请求的副作用（T19）。写请求只信宿主监听来源，不信转发头。
      const readRequestOrigin = (value, protocol, authorityOnly = false) => {
        if (typeof value !== 'string' || /[\s\\]/.test(value)) return null
        try {
          const url = new URL(protocol ? protocol + '//' + value : value)
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
          if (authorityOnly && !/^[a-z0-9.[\]:-]+$/i.test(value)) return null
          return url
        } catch {
          return null
        }
      }
      const allowedWriteOrigin = (headers) => {
        const { origin, referer, host, 'sec-fetch-site': site } = headers
        if (site === 'cross-site' || site === 'same-site') return false
        if (origin === undefined && referer === undefined) return site === undefined // curl 等 CLI
        try {
          // 请求到达时再取实际端口；注册路由时宿主可能尚未开始监听。
          const listener = readRequestOrigin(httpServer.getOrigin?.())
          if (!listener) return false
          const target = readRequestOrigin(headers[':authority'] ?? host, listener.protocol, true)
          if (!target) return false
          if (target.host !== listener.host) {
            // localhost 只作为回环监听的别名，不能跨端口或跨协议。
            if (target.hostname !== 'localhost' || target.port !== listener.port
              || !['127.0.0.1', '[::1]'].includes(listener.hostname)) return false
          }
          const source = readRequestOrigin(origin === undefined ? referer : origin)
          if (!source || source.origin !== target.origin) return false
          // Origin 只能是 scheme + authority；Referer 可带页面路径和查询参数。
          return origin === undefined || /^https?:\/\/[a-z0-9.[\]:-]+$/i.test(origin)
        } catch {
          return false
        }
      }
      const guardWrite = (req, res) => {
        if (!allowedWriteOrigin(req.headers)) {
          json(res, 403, { error: 'cross-origin request refused' })
          return false
        }
        return true
      }

      addRoute({
        kind: 'exact',
        path: '/session-superagent/tickets',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            const scope = requestSessionScope(req)
            if (scope.error) return json(res, 400, { error: scope.error })
            const state = readState()
            const view = buildModularProjection(scope.sessionId ? scopeModularStateToSession(state, scope.sessionId) : state, ctx)
            return json(res, 200, { records: view.records, execution: view.execution })
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!guardWrite(req, res)) return
          const body = await readBody(req, res)
          if (!body) return
          const scope = requestSessionScope(req, body)
          if (scope.error) return json(res, 400, { error: scope.error })
          const action = String(body.action || '')
          const ticketId = String(body.ticketId || '')
          if (!['resume', 'stop', 'pause-processing', 'resume-processing'].includes(action)) return json(res, 400, { error: 'action must be resume, stop, pause-processing or resume-processing' })
          const state = readState()
          if (action === 'pause-processing' || action === 'resume-processing') {
            // executorPaused 是全局开关；会话页不能用无归属 ID 的动作暂停其他会话。
            if (scope.sessionId) return json(res, 403, { error: 'processing pause requires global scope', code: 'global_scope_required' })
            const next = commitModularState(modularVersionOf(state), (disk) => ({ ...disk, executorPaused: action === 'pause-processing' }))
            return json(res, 200, { ok: true, paused: next.executorPaused === true })
          }
          const ticket = state.tickets && state.tickets[ticketId]
          if (!ticket) return json(res, 404, { error: 'ticket not found: ' + ticketId })
          if (scope.sessionId && !ticketBelongsToSession(state, ticket, scope.sessionId)) {
            return json(res, 403, { error: 'cross-session Ticket write refused', code: 'cross_session_write', ticketId })
          }
          const assignment = state.assignments && state.assignments[ticket.assignmentId]
          const mode = assignment && String(assignment.sessionId).startsWith('worker-') ? 'worker' : 'inline'
          if (action === 'resume' && mode === 'inline') {
            const agents = agentsService(ctx)
            const live = agents && typeof agents.get === 'function' ? agents.get(ticket.ownerSessionId) : null
            if (!live) return json(res, 409, { error: 'resume session is missing; Ticket remains ended', ticket })
            const gate = decideWake(live.status, await runningSubagents(ctx, ticket.ownerSessionId))
            if (!gate.ok) return json(res, 409, { error: 'resume session is busy; Ticket remains ended', ticket })
          }
          try {
            const result = await mutateRuntime(async (current) => {
              if (scope.sessionId && !ticketBelongsToSession(current, current.tickets && current.tickets[ticketId], scope.sessionId)) {
                const error = new Error('cross-session Ticket write refused')
                error.code = 'CROSS_SESSION_WRITE'
                throw error
              }
              if (action === 'stop') return completeRuntimeTicket(current, ticketId, {
                mode, executor: mode === 'worker' ? createDshExecutor(ctx) : undefined,
                reason: 'human-stop', eventId: String(body.eventId || `stop:${Date.now()}`),
              })
              return routeRuntimeEvent(current, {
                threadKey: ticket.threadKey,
                id: String(body.eventId || `resume:${Date.now()}`),
                type: 'resume', actor: 'human', body: String(body.body || 'manual resume'),
              }, {
                mode, sessionId: ticket.ownerSessionId, workdir: ticket.workdir || process.cwd(), deferExecution: true,
              })
            })
            if (action === 'resume' && mode === 'worker') {
              const id = 'resume:' + createHash('sha1').update(ticketId + ':' + Date.now()).digest('hex').slice(0, 24)
              const host = workerOutbox(ctx)
              await host.enqueue({
                id, ticketId, channel: { type: 'worker', repo: ticket.threadKey, number: ticket.threadKey },
                body: renderRuntimePrompt('resume', { ticketId, reason: String(body.body || 'manual resume') }, { locale: state.locale }),
              })
              const report = await host.flush({ ticketId, limit: 4 })
              if (report.sent < 1) return json(res, 409, { error: 'worker resume was not settled', report })
            } else if (action === 'resume') {
              const prompt = renderRuntimePrompt('resume', { ticketId, reason: String(body.body || 'manual resume') }, { locale: state.locale })
              wakeMerged(ctx, result.ticket.ownerSessionId, prompt, (delivery) => {
                if (delivery && (delivery.ok || delivery.queued === true)) return
                mutateRuntime((current) => {
                  const latest = current.tickets && current.tickets[ticketId]
                  if (!latest || latest.assignmentId !== result.assignment.id) return { state: current }
                  return completeRuntimeTicket(current, ticketId, {
                    mode: 'inline', reason: 'resume-delivery-failed', eventId: `resume-failed:${ticketId}:${Date.now()}`,
                    detail: String(delivery && delivery.reason || 'resume delivery failed'),
                  })
                }).catch(() => {})
              }, 'resume:' + ticketId, brand.brandName)
            }
            return json(res, action === 'resume' && mode === 'inline' ? 202 : 200, { ok: true, ticket: result.ticket, assignment: result.assignment, queued: action === 'resume' && mode === 'inline' })
          } catch (error) {
            return json(res, error && error.code === 'CROSS_SESSION_WRITE' ? 403 : 409, { error: String(error && error.message || error) })
          }
        },
      })
      addRoute({
        kind: 'exact',
        path: '/session-superagent/outbox',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            const scope = requestSessionScope(req)
            if (scope.error) return json(res, 400, { error: scope.error })
            const state = readState()
            const view = buildModularProjection(scope.sessionId ? scopeModularStateToSession(state, scope.sessionId) : state, ctx)
            return json(res, 200, { outbox: view.records.outbox })
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!guardWrite(req, res)) return
          const body = await readBody(req, res)
          if (!body) return
          const scope = requestSessionScope(req, body)
          if (scope.error) return json(res, 400, { error: scope.error })
          const ticketId = String(body.ticketId || '').trim()
          try {
            const host = runtimeOutbox(ctx, Array.isArray(options.providers) ? options.providers : [])
            if (!scope.sessionId) {
              const report = await host.flush({ limit: 100, ...(ticketId ? { ticketId } : {}) })
              return json(res, report.failed > 0 ? 409 : 200, report)
            }
            const state = readState()
            const scoped = scopeModularStateToSession(state, scope.sessionId)
            const ownedOutboxIds = new Set(modularOutboxRows(scoped).map((message) => message.ticketId).filter(Boolean))
            if (ticketId) {
              const ticket = state.tickets && state.tickets[ticketId]
              if (ticket && !ticketBelongsToSession(state, ticket, scope.sessionId)) {
                return json(res, 403, { error: 'cross-session Outbox flush refused', code: 'cross_session_write', ticketId })
              }
              if (!ticket && !ownedOutboxIds.has(ticketId)) return json(res, 404, { error: 'Outbox Ticket not found: ' + ticketId })
            }
            // 会话 flush 只逐 Ticket 处理自己的消息，并关闭全量 recover；否则会把其他会话
            // sending 的消息一起恢复/外发。全局旧入口仍走原来的整队列 flush。
            const ids = ticketId ? [ticketId] : [...ownedOutboxIds]
            const reports = []
            for (const id of ids) reports.push(await host.flush({ ticketId: id, limit: 100, recover: false }))
            const finalState = readState()
            const finalRows = modularOutboxRows(scopeModularStateToSession(finalState, scope.sessionId))
            const results = reports.flatMap((report) => report.results || [])
            const sent = results.filter((result) => result.status === 'sent').length
            const failed = results.filter((result) => result.status === 'failed').length
            const stale = results.filter((result) => result.status === 'stale').length
            const alreadySent = results.filter((result) => result.status === 'sent' && result.alreadySent).length
            const nextAt = reports.map((report) => report.nextAt).filter(Boolean).sort()[0] || null
            const report = {
              status: reports.length === 1 ? reports[0].status : failed ? 'failed' : sent ? 'sent' : 'empty',
              queueStatus: reports.length === 1 ? reports[0].queueStatus : (ids.length ? null : 'empty'),
              state: {
                outboxVersion: finalState.outbox && finalState.outbox.outboxVersion || 1,
                revision: modularVersionOf(finalState),
                outbox: finalRows,
              },
              recovery: null,
              recoveredIds: [],
              results,
              sent,
              failed,
              stale,
              alreadySent,
              nextAt,
            }
            return json(res, failed > 0 ? 409 : 200, report)
          } catch (error) {
            return json(res, 409, { error: String(error && error.message || error) })
          }
        },
      })
      addRoute({
        kind: 'exact',
        path: '/session-superagent/draft',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            const scope = requestSessionScope(req)
            if (scope.error) return json(res, 400, { error: scope.error })
            const state = readState()
            const draft = scope.sessionId
              ? scopeModularStateToSession(state, scope.sessionId).draft
              : scope.explicitGlobal ? state.draft : null
            return json(res, 200, { draft: draft || null })
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!guardWrite(req, res)) return
          const body = await readBody(req, res)
          if (!body) return
          const scope = requestSessionScope(req, body)
          if (scope.error) return json(res, 400, { error: scope.error })
          const ticketId = String(body.ticketId || '').trim()
          if (!ticketId) return json(res, 400, { error: 'ticketId is required' })
          const revision = body.revision === undefined ? 0 : Number(body.revision)
          if (!Number.isSafeInteger(revision) || revision < 0) return json(res, 400, { error: 'revision must be a non-negative integer' })
          const state = readState()
          if (scope.sessionId) {
            const ticket = state.tickets && state.tickets[ticketId]
            if (!ticket) return json(res, 404, { error: 'ticket not found: ' + ticketId })
            if (!ticketBelongsToSession(state, ticket, scope.sessionId)) {
              return json(res, 403, { error: 'cross-session draft write refused', code: 'cross_session_write', ticketId })
            }
            if (state.draft && !scopeModularStateToSession(state, scope.sessionId).draft) {
              return json(res, 403, { error: 'draft belongs to another session', code: 'cross_session_write', ticketId })
            }
          }
          try {
            const current = state.draft || createDraft({ ticketId, body: '' }, { revision: 0 })
            if (revision !== current.revision) {
              return json(res, 409, { error: 'draft revision conflict', currentRevision: current.revision, expectedRevision: revision })
            }
            const nextRevision = current.revision + 1
            const nextDraft = body.clear === true
              ? clearDraft(current, { saved: { ticketId, body: '' }, revision: nextRevision })
              : editDraft(current, { ticketId, body: String(body.body || '') }, { revision: nextRevision })
            const next = commitModularState(modularVersionOf(state), (disk) => {
              if ((disk.draft && disk.draft.revision || 0) !== current.revision) {
                const error = new Error('draft revision conflict')
                error.code = 'DRAFT_REVISION_CONFLICT'
                throw error
              }
              return { ...disk, draft: nextDraft }
            })
            if (next.writeError) return json(res, 409, { error: next.writeError.message })
            return json(res, 200, { draft: next.draft })
          } catch (error) {
            return json(res, 400, { error: String(error && error.message || error) })
          }
        },
      })

      // Create or update a watcher from the panel. The panel is session-scoped,
      // so it must send the session id it is bound to.
      addRoute({
        kind: 'exact',
        path: '/session-superagent/watch',
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!guardWrite(req, res)) return // 来源不对：已回 403
          const body = await readBody(req, res)
          if (!body) return // 已回 413
          const scope = requestSessionScope(req, body)
          if (scope.error) return json(res, 400, { error: scope.error })
          // pause / resume / delete target an existing watcher by id; the
          // create path below is the default when no action is supplied.
          if (body.action) {
            const action = String(body.action)
            const id = String(body.id || '')
            const state = readState()
            const target = state.watchers && state.watchers[id]
            // 与工具路径同口径：接收方或建守人都能管；第三者仍 403（不是"全放开"）。
            if (scope.sessionId && target && !canManageWatcher(target, scope.sessionId)) {
              return json(res, 403, { error: 'cross-session watcher write refused', code: 'cross_session_write', id })
            }
            // 立刻跑一次（对应 Claude Code Action 的 interactive 模式）：
            // 不等定时器，马上轮询一次；仍然受 filters / ack 标签约束。
            if (action === 'poll') {
              const entry = target
              if (!entry) return json(res, 404, { error: '没有这条主理鱼（' + id + '）—— 刷新面板看看它还在不在；可能是别的窗口刚删掉', code: 'unknown_watcher' })
              if (!isEnabled(entry)) return json(res, 409, { error: '这条主理鱼是暂停状态，先点「恢复」再试', code: 'paused' })
              if (inFlight.has(id)) return json(res, 409, { error: '上一轮轮询还没结束（网络慢或 GitHub 慢）—— 等十几秒再看', code: 'in_flight', id })
              // 人工点「立即」= 明确要求现在就跑：先清退避窗口，否则 PR 守在
              // `pollPrOnce` 第 2 步的 `nextAt` 早退里静默跳过 —— 路由照回 202、
              // 前端转完圈就停，用户看到「点了没反应」（2026-11-17 真机 + PR #65 review 实证：
              // nextAt 还剩 25 分钟时点「立即」，gh 调用 0 次）。
              runManualPoll(entry)
              return json(res, 202, { ok: true, action, id, polling: true })
            }
            const result = applyWatcherAction(state, { action, id })
            if (!result.ok) return json(res, 400, result)
            if (result.deleted) {
              // 立墓碑：否则一个持有旧快照的写入会把这条又"复活"
              state.deleted = { ...(state.deleted || {}), [id]: new Date().toISOString() }
            }
            if (result.deleted || !isEnabled(result)) stopWatcher(id)
            writeState(state)
            // 只有「显式启用」才重启轮询：result 可能是部分字段，缺 enabled 时不该把守拉起来
            if ((result.enabled === true || String(result.enabled) === 'true') && state.watchers[id]) {
              startWatcher(state.watchers[id])
              // 手工恢复 = 明确要求「现在就跑」。`startWatcher` 两条路都不会立刻轮询：
              // 定时器已在（`timers.has`）就直接 return；不在则排一个 0~5 秒的 boot tick。
              // 而「立即」按钮又被暂停态挡着 —— 用户恢复完看不到任何反应。
              // 2026-11-17 用户实测：「从暂停恢复运行后也不触发」。
              const revived = state.watchers[id]
              if (runManualPoll(revived)) {
                // 这一跑就是「首轮」，把 `startWatcher` 刚排的 boot tick 撤掉 ——
                // 否则 5 秒内会连跑两轮（多一次 API 调用，`onlyNewComments` 下更明显）。
                const boot = bootTimers.get(id)
                if (boot) { clearTimeout(boot); bootTimers.delete(id) }
              }
            }
            return json(res, 200, result)
          }
          // 认三种写法：`owner/name` / `gitee:owner/name` / `https://gitee.com/owner/name`，
          // 以及 GitLab 的 `gitlab:host/group/proj` 与粘贴的项目 URL。
          // 客户是从浏览器地址栏复制的，让他手动删前缀是没必要的摩擦。
          const spec = parseRepoSpecForUser(body.repo)
          if (!spec.ok) return json(res, 400, { error: spec.error })
          const repo = spec.repo
          const provider = spec.provider
          const specHost = provider === 'gitlab' ? String(spec.host || GITLAB_DEFAULT_HOST) : ''
          const sessionId = scope.sessionId
          // 审核 T19：sessionId 以前无上限、无字符集校验 —— 它会进 id、落进状态文件、拼进唤醒消息。
          if (sessionId.length > 200) return json(res, 400, { error: 'sessionId too long (max 200)' })
          if (!sessionId) return json(res, 400, { error: 'sessionId is required (open the panel in the session that should be woken)' })
          // 若这个实例的 ctx 已经 dispose（宿主重载后旧 handler 仍在服务请求），
          // 建出来的 watcher 一定跑不起来（定时器一 tick 就 inactive context）。
          // 与其静默造一条死守，不如直接拒绝并让用户重载宿主。
          const agentsHere = agentsService(ctx)
          const canReachSessions = agentsHere && typeof agentsHere.get === 'function'
          if (!canReachSessions) {
            json(res, 503, { ok: false, error: '插件实例已失效（当前 handler 跑在已释放的上下文里）：请重载 DSH 后再添加' })
            return
          }
          // 与 watch_start 同口径：先取整再夹取。否则面板存 30.7、工具存 31，同一设置两种结果。
          const intervalSec = Math.max(30, Math.min(3600, Math.round(Number(body.intervalSec) || 60)))
          const state = readState()
          state.watchers = state.watchers || {}
          // PR 响应监控：面板的「监控类型」分段控件决定 id 前缀。
          // 同一仓库的 issue 守和 PR 守必须并存（互不覆盖），所以 PR 守的 id 多一层 `pr:`。
          // 工具侧（watch_pr_start）用的是同一前缀，两条创建路径才能认到同一条守。
          const isPrWatch = String(body.watchKind || body.kind || '') === 'pr'
          // GitLab 的 MR 评审监控是 phase 2：面板若被旧脚本带上 watchKind=pr，
          // 必须明确拒绝 —— 建出来只会是一条每轮报错的死守。
          if (isPrWatch && provider === 'gitlab') {
            return json(res, 400, {
              error: 'GitLab 的 MR 评审监控暂未支持（本轮只有 issue 守）：把监控类型改成 issue，或先在 GitHub/Gitee 上建 PR 守',
              code: 'unsupported_provider',
            })
          }
          // HikLink 没有 PR：面板若带着 watchKind=pr 提交，必须当场拒绝（同 GitLab 的理由）。
          if (isPrWatch && provider === 'hiklink') {
            return json(res, 400, {
              error: 'HikLink 是会话消息源，没有 PR 可评审：把监控类型改成 issue（只看新消息）',
              code: 'unsupported_provider',
            })
          }
          // id 里带 provider：同一个 owner/name 在不同平台（甚至不同 GitLab 实例）都可能存在，
          // 混在一起会互相覆盖。GitHub / Gitee 的 id 形状保持不变（升级后已有守不能失联）。
          const id = watcherIdFor({ provider, host: specHost, repo, sessionId, kind: isPrWatch ? 'pr' : 'issue' })
          const existing = state.watchers && state.watchers[id]
          if (existing && existing.sessionId !== sessionId) {
            return json(res, 403, { error: 'watcher id ownership mismatch', code: 'cross_session_write', id })
          }
          const created = !existing
          // 审核 T19：新建没有任何上限 —— 100 次 POST 就是 100 条守（每条一个定时器）。
          // 工具路径早就有 MAX_WATCHERS_PER_SESSION，HTTP 路径漏了；这里再补一个全局上限。
          if (created) {
            // 审核 T40 M1：这里以前把**已暂停**的守也算进上限 —— 而工具侧只数在跑的。
            // 结果：20 条全停之后，面板回 429「最多挂 20 条」（且不给路），模型却能建。
            // 同一会话两个入口给出相反答案。0.9.233 在工具路径上修过同一个死结，这条路漏了。
            const mine = Object.values(state.watchers).filter((w) => w && w.sessionId === sessionId && w.enabled !== false)
            if (mine.length >= MAX_WATCHERS_PER_SESSION) {
              return json(res, 429, { error: '一条会话最多同时挂 ' + MAX_WATCHERS_PER_SESSION + ' 条在跑的守（现在 ' + mine.length + ' 条）—— 先暂停或删除不用的' })
            }
            if (Object.keys(state.watchers).length >= MAX_WATCHERS_TOTAL) {
              return json(res, 429, { error: '全局最多 ' + MAX_WATCHERS_TOTAL + ' 条守' })
            }
          }
          if (body.executionMode !== undefined && !['inline', 'worker'].includes(String(body.executionMode))) {
            return json(res, 400, { error: 'executionMode must be inline or worker' })
          }
          const entry = state.watchers[id] || {
            id, repo, provider, sessionId, cursor: null, seen: {}, lastReported: {},
            executionMode: 'inline',
            cooldownMs: 180000, createdAt: new Date().toISOString(),
            filters: normalizeFilters(), batchLimit: 5, maxWakesPerHour: 6,
            wakeTimes: [], consecutiveFailures: 0, ackLabel: defaultAckLabel(provider, brand.defaultAckLabels),
            isolated: false, workdir: null,
          }
          entry.provider = provider
          // host 是 GitLab 条目的一部分（自建实例）；切到别家时必须删掉，
          // 否则同一 id 改 provider 后还挂着一个无意义的 host。
          if (provider === 'gitlab') entry.host = specHost
          else delete entry.host
          if (body.executionMode !== undefined) entry.executionMode = String(body.executionMode)
          entry.intervalSec = intervalSec
          // PR 响应监控四项：面板提交的 watchKind 已经决定了 id 前缀，这里把类型与审计配置落进条目。
          // 编辑已有守时 body 可能不带这几项（工具调用方只改间隔），所以用 `undefined` 判「没传」而不是假值。
          if (isPrWatch) {
            entry.kind = 'pr'
            if (!entry.seenComments || typeof entry.seenComments !== 'object' || Array.isArray(entry.seenComments)) {
              entry.seenComments = {}
            }
            entry.audit = body.audit === undefined ? entry.audit === true : body.audit === true
            entry.adversarialAudit = body.adversarialAudit === undefined ? entry.adversarialAudit === true : body.adversarialAudit === true
            entry.auditMode = body.auditMode === undefined ? (entry.auditMode === 'inline' ? 'inline' : 'subagent') : (body.auditMode === 'inline' ? 'inline' : 'subagent')
          } else {
            // 从 PR 切回 issue：id 会变（没有 `pr:` 前缀），这里只是防御 —— 别让旧字段跟着新守。
            delete entry.seenComments
            delete entry.audit
            delete entry.adversarialAudit
            delete entry.auditMode
          }
          // 只有真正带了 goal 才覆盖：GUI 编辑保存不带这个字段，覆盖会清空
          if (typeof body.goal === 'string') entry.goal = body.goal.slice(0, 500)
          // 竞品蒸馏：触发要有许可（label/指派/跳过机器人草稿）、单次别铺开太多、每小时有上限
          entry.filters = mergeFilters(entry.filters, body.filters)
          entry.batchLimit = Math.max(1, Math.min(20, Number(body.batchLimit) || entry.batchLimit || 5))
          entry.maxWakesPerHour = Math.max(1, Math.min(60, Number(body.maxWakesPerHour) || entry.maxWakesPerHour || 6))
          if (body.sessionMaxWakes != null) entry.sessionMaxWakes = Math.max(1, Math.min(60, Number(body.sessionMaxWakes) || DEFAULT_SESSION_WAKES))
          if (typeof body.ackLabel === 'string' && body.ackLabel.trim()) entry.ackLabel = body.ackLabel.trim().slice(0, 60)
          // 优先级开关：客户可以关掉某几类"加权"，只按 updated 顺序处理
          if (body.priority && typeof body.priority === 'object') {
            entry.priority = {
              reopened: body.priority.reopened !== false,
              comments: body.priority.comments !== false,
              labels: body.priority.labels !== false,
              // 默认关：没有官方依据支持"无人认领更紧急"
              unassigned: body.priority.unassigned === true,
              stale: body.priority.stale === true,
            }
          }
          // 隔离执行（对标 DeepSeek DSec）：每次唤醒开一次性 worktree，改副本不碰主工作区
          entry.observe = body.observe === undefined ? entry.observe === true : body.observe === true
          entry.isolated = body.isolated === undefined ? entry.isolated === true : body.isolated === true
          if (body.isolateKeepDays != null) entry.isolateKeepDays = Math.max(1, Math.min(30, Number(body.isolateKeepDays) || 3))
          // 同时最多留几个隔离区（越界回收最旧的）—— 1~50
          if (body.maxIsolated != null) entry.maxIsolated = Math.max(1, Math.min(50, Number(body.maxIsolated) || 5))
          if (typeof body.activeHours === 'string') {
            // 审核 T40：工具路径 0.9.235 就拒绝了非法格式，HTTP 路径却一直**原样收下** ——
            // 于是面板填 `9-23` 会静默变成「全天有效」，而回执还打着 [activeHours=9-23]。
            const hoursCheck = validateActiveHours(body.activeHours)
            if (!hoursCheck.ok) return json(res, 400, { error: hoursCheck.reason })
            entry.activeHours = hoursCheck.normalized || null
          }
          if (typeof body.workdir === 'string' && body.workdir.trim()) {
            const workdir = body.workdir.trim()
            if (!isAbsolute(workdir)) return json(res, 400, { error: 'workdir must be an absolute path' })
            if (!existsSync(workdir)) return json(res, 400, { error: 'workdir does not exist: ' + workdir })
            entry.workdir = workdir
          }
          else if (entry.isolated && !entry.workdir) entry.workdir = process.cwd()
          entry.consecutiveFailures = 0
          entry.nextAt = null
          // 没传 enabled 就保持原值：只改间隔/标签不该把暂停的 watcher 悄悄恢复
          entry.enabled = body.enabled === undefined ? isEnabled(entry) : isEnabled({ enabled: body.enabled })
          // 暂停/恢复时清掉「上一次的错误」：暂停后不再轮询，旧错误会一直挂在面板上变成假异常
          if (body.enabled === false || body.enabled === true) {
            entry.lastError = null
            entry.deferReason = null
            entry.lastDeferred = null
            entry.consecutiveFailures = 0
            entry.nextAt = null
          }
          // 只有**新建**时才做添加前体检：编辑已有守不该再打一次网络
          // `created` 的语义就是「新建」；这里原来写成 `!created && !state.watchers[id]`，
          // 两项互为否定 → 永远 false → 下面的添加前体检从来没跑过（T1 审计发现）。
          const isNew = created
          let warnings = []
          if (isNew) {
            const pre = await precheckRepo(repo, provider, specHost)
            warnings = pre.warnings || []
            if (pre.access) entry.repoAccess = pre.access
          }
          state.watchers[id] = migrateV1Watermark(entry)
          writeState(state)
          // 编辑已有 watcher 时，间隔/配置变化要立刻生效：startWatcher 会因为 timer 已存在而直接返回
          if (entry.enabled) {
            stopWatcher(id)
            probeAccess(entry).catch(() => {})

            startWatcher(state.watchers[id])
          }
          json(res, 200, { ok: true, id, repo, intervalSec, enabled: entry.enabled, warnings })
        },
      })

      // Credentials typed by the operator. Stored 0600 under the state dir and
      // never echoed back; the answer carries only a masked summary.
      addRoute({
        kind: 'exact',
        path: '/session-superagent/credentials',
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!guardWrite(req, res)) return // 来源不对：已回 403
          const body = await readBody(req, res)
          if (!body) return // 已回 413
          const next = readSecrets()
          if (typeof body.token === 'string') {
            const token = body.token.trim()
            if (token === '') delete next.token
            else if (!/^(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})$/.test(token)) {
              return json(res, 400, { error: 'token shape not recognized (ghp_… or github_pat_…)' })
            } else next.token = token
          }
          if (typeof body.sshKeyPath === 'string') {
            const keyPath = body.sshKeyPath.trim()
            if (keyPath === '') delete next.sshKeyPath
            else if (!isAbsolute(keyPath)) return json(res, 400, { error: 'sshKeyPath must be absolute' })
            else next.sshKeyPath = keyPath
          }
          // 「用哪个 gh 账号」：指向只登录了智能体账号的配置目录；空串 = 回到宿主当前账号。
          // 只收绝对路径：相对路径会随 cwd 漂移，把设置指向一个不存在的地方。
          // Gitee 私人令牌：和 GitHub token 分开存（两家互不通用）
          if (typeof body.giteeToken === 'string') {
            const gt = body.giteeToken.trim()
            if (gt === '') delete next.giteeToken
            // 审核 T19：Gitee 令牌以前不校验形状 —— 任意字符串都会存进去并被当成凭证用。
            // Gitee 私人令牌是 **32 位十六进制**（真机形状）；不像就拒绝，别把垃圾存成凭证。
            else if (!/^[0-9a-f]{32}$/i.test(gt)) return json(res, 400, { error: 'Gitee 令牌应为 32 位十六进制' })
            else next.giteeToken = gt
          }
          // GitLab：**按 host 分开存**。自建实例与 gitlab.com 是两套账号体系，
          // 单令牌字段会让「换一个实例」把上一个实例的凭证冲掉。
          // 两种写法都收：单个 `{gitlabHost, gitlabToken}`（面板表单）与整张 `{gitlabHosts}` 映射。
          if (typeof body.gitlabHost === 'string' || typeof body.gitlabToken === 'string' || body.gitlabHosts) {
            const map = next.gitlabHosts && typeof next.gitlabHosts === 'object' ? { ...next.gitlabHosts } : {}
            const put = (rawHost, rawToken) => {
              const host = normalizeGitlabHostInput(rawHost)
              if (!host) return 'GitLab host 不合法（只写主机名，可带端口，例如 gitlab.example.com 或 gitlab.example.com:8443）'
              const token = String(rawToken ?? '').trim()
              // 空令牌 = 删掉这台实例的凭证（面板上「清空」的语义）
              if (token === '') { delete map[host]; return null }
              // 审核 T19 同款：不校验形状就会把任意字符串存成凭证，之后每条守都 401
              if (!GITLAB_TOKEN_RE.test(token)) return 'GitLab 令牌应为 20 位以上的字母数字（glpat-…）'
              map[host] = { token }
              return null
            }
            if (typeof body.gitlabHosts === 'object' && body.gitlabHosts) {
              for (const [host, row] of Object.entries(body.gitlabHosts)) {
                const problem = put(host, row && typeof row === 'object' ? row.token : '')
                if (problem) return json(res, 400, { error: problem })
              }
            }
            if (typeof body.gitlabHost === 'string' || typeof body.gitlabToken === 'string') {
              // 只给令牌不给 host：默认 gitlab.com（面板的默认值），不猜别的实例。
              const problem = put(body.gitlabHost || GITLAB_DEFAULT_HOST, body.gitlabToken)
              if (problem) return json(res, 400, { error: problem })
            }
            if (Object.keys(map).length > 0) next.gitlabHosts = map
            else delete next.gitlabHosts
          }
          if (typeof body.ghConfigDir === 'string') {
            const dir = body.ghConfigDir.trim()
            if (dir === '') delete next.ghConfigDir
            else if (!isAbsolute(dir)) return json(res, 400, { error: 'ghConfigDir must be absolute' })
            else next.ghConfigDir = dir
          }
          next.updatedAt = new Date().toISOString()
          writeSecrets(next)
          json(res, 200, { credentials: secretsSummary() })
        },
      })

      // 客户报障用：把「版本 / 挂载状态 / 每条守的最近错误」拼成一段可直接粘贴的文本。
      // 客户在别的电脑上，我们看不到他的状态文件 —— 让他一键复制这段就够了。
      addRoute({
        kind: 'exact',
        path: '/session-superagent/diagnose',
        handler: (req, res) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          const state = readState()
          const mounted = state.server || {}
          const lines = []
          lines.push('主理鱼诊断 · ' + new Date().toISOString())
          lines.push('插件版本: ' + SERVER_VERSION)
          lines.push('宿主: DSH / node ' + String(process.version || ''))
          lines.push('凭证保护: ' + (secretsHardened === 'unknown' ? '未写入过 token' : secretsHardened))
          lines.push('挂载: routes=' + String(mounted.routes ?? '?')
            + ' failed=' + String((mounted.failed || []).length)
            + ' base=' + String(mounted.base || '-')
            + ' at=' + String(mounted.at || '-'))
          if ((mounted.failed || []).length > 0) lines.push('挂载失败: ' + mounted.failed.join('; '))
          // 审核 T37 M1：同 `/state` —— 一个 null 值就会让整份诊断抛异常。
          const entries = Object.values(state.watchers || {}).filter(Boolean)
          lines.push('值守: ' + entries.length + ' 条')
          for (const entry of entries) {
            lines.push('- ' + entry.repo
              + ' | ' + (isEnabled(entry) ? '启用' : '已暂停')
              + ' | 间隔 ' + entry.intervalSec + 's'
              + ' | 会话 ' + String(entry.sessionId || '').slice(0, 20)
              + ' | 上次轮询 ' + String(entry.lastPoll || '-')
              + ' | 失败 ' + (entry.consecutiveFailures || 0)
              // 审核 T33 M5：`slice(0,160)` 会把现象之后的**建议整段切掉** ——
              // 而项目约定（KB error-must-have-next-step）要求「建议必须完整」。
              // 现在现象截 120，括号里的下一步**完整保留**（最多再兜 200 字）。
              + (entry.lastError ? ' | 错误: ' + (() => {
                const full = String(entry.lastError)
                const cut = full.indexOf('（')
                if (cut < 0) return full.slice(0, 160)
                const main = full.slice(0, cut).slice(0, 120)
                const hint = full.slice(cut).slice(0, 200)
                return main + hint
              })() : ''))
          }
          const text = redact(lines.join(String.fromCharCode(10)))
          json(res, 200, { ok: true, text })
        },
      })

      // 单条追溯：面板点「追溯」时来问。只回传结论与明细，不回传 seen/lastReported 这类大字段。
      addRoute({
        kind: 'exact',
        path: '/session-superagent/trace',
        handler: async (req, res) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
          const repo = url.searchParams.get('repo') || ''
          const number = url.searchParams.get('number') || ''
          const state = readState()
          const list = Object.values(state.watchers || {}).filter((entry) => !repo || entry.repo === repo)
          const traces = list.map((entry) => itemTrace(entry, number)).filter((trace) => trace
            && Boolean(trace.seen || trace.reported || trace.filtered.length || trace.wakes.length))
          const text = traces.length > 0
            ? formatTraceText(traces)
            : noTraceText(number, repo ? ' ' + repo : '所有守')
          // text 给模型与旧客户端；traces 给面板渲染结构化时间线（官方 Thread 详情的最小吸收）。
          json(res, 200, { ok: true, text, traces })
        },
      })

      // 门禁配置：默认 / 用户全局 / 项目 / 本地覆盖。只读 GET 不需要写权限。
      addRoute({
        kind: 'exact',
        path: '/session-superagent/gates',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
            const repo = url.searchParams.get('repo') || process.cwd()
            const loaded = loadGateConfig({ repo })
            const scopes = {}
            for (const scope of ['default', 'user', 'project', 'local']) {
              const value = readGateScope(scope, { repo })
              scopes[scope] = { path: value.path, exists: Boolean(value.config), config: value.config }
            }
            return json(res, 200, { ok: true, repo, sources: loaded.sources, config: loaded.config, scopes })
          }
          if (req.method !== 'POST') {
            res.setHeader('Allow', 'GET, POST')
            return json(res, 405, { error: 'method not allowed' })
          }
          if (!guardWrite(req, res)) return
          const body = await readBody(req, res, true)
          if (body === null) return
          if (body === INVALID_JSON_BODY) return json(res, 400, { ok: false, code: 'invalid_body', error: INVALID_JSON_BODY_TEXT })
          const scope = String(body.scope || '')
          const checked = validateConfig(body.config)
          if (!checked.ok) return json(res, 400, { ok: false, code: 'invalid_config', error: checked.error })
          try {
            const saved = writeGateConfig(scope, checked.config, { repo: body.repo || process.cwd() })
            return json(res, 200, { ok: true, scope, path: saved.path, config: saved.config })
          } catch (error) {
            return json(res, 400, { ok: false, code: 'save_failed', error: String(error?.message || error) })
          }
        },
      })

      // 预览：先跑确定性门禁；语义复审只在 release / merge 且显式开启时调用。
      addRoute({
        kind: 'exact',
        path: '/session-superagent/gates/preview',
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!guardWrite(req, res)) return
          const body = await readBody(req, res, true)
          if (body === null) return
          if (body === INVALID_JSON_BODY) return json(res, 400, { ok: false, code: 'invalid_body', error: INVALID_JSON_BODY_TEXT })
          const repo = body.repo || process.cwd()
          const text = String(body.body || '')
          const trigger = String(body.trigger || 'issue.reply')
          // 确定性门禁永远先跑：硬门禁已经不过时，不再白花一次模型调用。
          const loaded = loadGateConfig({ repo })
          const first = lintText(text, loaded.config, { trigger, current: body.current })
          if (!first.ok || body.semantic !== true) return json(res, 200, { ok: first.ok, trigger, hits: first.hits, semantic: { skipped: true } })
          // 语义复审走 GateProvider：ctx.get('gate') 优先，缺失时回退 createGate()。
          const gate = resolveGate({ config: loaded.config })
          const checked = await gate.check({ trigger, text, current: body.current, repo })
          // 确定性命中已经在 first 里；这里只补 provider 多出来的（语义复审）命中，
          // 避免同一份规则跑两遍后重复展示。
          const extra = (checked.hits || []).filter((hit) => !first.hits.some((known) => known.id === hit.id
            && known.severity === hit.severity && known.message === hit.message))
          const semantic = checked.semantic || { skipped: true }
          return json(res, 200, {
            ok: first.ok && checked.ok !== false,
            trigger,
            hits: [...first.hits, ...extra],
            semantic,
          })
        },
      })

      // 提示词润色：没有显式模型时用配置里的默认模型。
      addRoute({
        kind: 'exact',
        path: '/session-superagent/gates/optimize',
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!guardWrite(req, res)) return
          const body = await readBody(req, res, true)
          if (body === null) return
          if (body === INVALID_JSON_BODY) return json(res, 400, { ok: false, code: 'invalid_body', error: INVALID_JSON_BODY_TEXT })
          const loaded = loadGateConfig({ repo: body.repo || process.cwd() })
          const semantic = loaded.config.semantic || {}
          try {
            const text = await optimizePrompt(String(body.prompt || semantic.prompt || ''), {
              baseURL: body.baseURL || semantic.baseURL,
              model: body.model || semantic.model,
            })
            return json(res, 200, { ok: true, text })
          } catch (error) {
            return json(res, 502, { ok: false, error: '提示词润色失败：' + String(error?.message || error) })
          }
        },
      })

      addRoute({
        kind: 'exact',
        path: '/session-superagent/gates/models',
        handler: async (req, res) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
          const loaded = loadGateConfig({ repo: url.searchParams.get('repo') || process.cwd() })
          const semantic = loaded.config.semantic || {}
          try {
            const models = await listModels({ baseURL: url.searchParams.get('baseURL') || semantic.baseURL })
            return json(res, 200, { ok: true, models })
          } catch (error) {
            return json(res, 200, { ok: false, models: [], error: String(error?.message || error) })
          }
        },
      })

      // GET 保持只读版本检查；POST 走同一套写来源守卫，执行固定 argv 的插件更新。
      addRoute({
        kind: 'exact',
        path: '/session-superagent/update',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
            const value = await checkUpdate(url.searchParams.get('refresh') === '1')
            return json(res, 200, value)
          }
          if (req.method !== 'POST') {
            res.setHeader('Allow', 'GET, POST')
            return json(res, 405, { error: 'method not allowed' })
          }
          if (!guardWrite(req, res)) return
          const body = await readBody(req, res, true)
          if (body === null) return // 已回 413
          if (body === INVALID_JSON_BODY) return json(res, 400, { ok: false, code: 'invalid_body', error: INVALID_JSON_BODY_TEXT })
          const selected = validateUpdateBody(body)
          if (!selected.ok) return json(res, 400, selected)

          const versionState = () => {
            const installed = readInstalledVersion()
            return {
              installedVersion: installed,
              runningVersion: SERVER_VERSION,
              needsReload: installed !== null && installed !== SERVER_VERSION,
            }
          }
          let version = selected.version
          if (version === undefined) {
            const checked = await checkUpdate(false)
            if (!isStrictSemver(checked.latest)) {
              return json(res, 503, {
                ...versionState(),
                ok: false,
                code: 'latest_unavailable',
                error: '没有取得严格 semver 的 latest 版本，本次没有执行更新' + (checked.error ? '：' + redact(String(checked.error)) : ''),
              })
            }
            version = checked.latest
            const before = versionState()
            const installedBaseline = isStrictSemver(before.installedVersion) ? before.installedVersion : SERVER_VERSION
            if (compareSemver(version, installedBaseline) === -1) {
              return json(res, 409, {
                ...before,
                ok: false,
                code: 'downgrade_requires_explicit_version',
                version,
                error: 'npm latest ' + version + ' 低于当前安装基线 ' + installedBaseline + '，本次没有静默降级；如确需降级，请显式指定 version',
              })
            }
          }

          const result = await runExclusiveUpdate({ version, runner: runUpdateAndInvalidateCache, timeoutMs: updateTimeoutMs })
          const state = versionState()
          const common = {
            ...state,
            // 成功安装了别的版本时，即使测试替身没有改磁盘，也必须提示运行中代码尚未切换。
            needsReload: state.needsReload || (result.ok === true && version !== SERVER_VERSION),
            version,
            profile: result.profile || null,
            stdout: redact(String(result.stdout || '')),
            stderr: redact(String(result.stderr || '')),
            stdoutTruncated: result.stdoutTruncated === true,
            stderrTruncated: result.stderrTruncated === true,
          }
          if (result.ok === true && result.code === 0) {
            return json(res, 200, {
              ...common,
              ok: true,
              code: 0,
              exitCode: 0,
              message: 'DSH CLI 更新命令已以退出码 0 结束；运行中代码仍为 ' + SERVER_VERSION + '，needsReload 表示是否还需重载后才能使用新版本',
            })
          }
          const code = result.code || 'update_failed'
          const status = code === 'update_in_flight' ? 409
            : code === 'timeout' ? 504
              : ['cli_not_found', 'cli_unsupported', 'profile_unavailable', 'invalid_profile'].includes(code) ? 503
                : 500
          const error = result.error || (typeof code === 'number'
            ? 'DSH CLI 更新命令以非零退出码 ' + code + ' 结束，未确认安装成功'
            : '插件更新失败，未确认安装成功')
          // normalizeFailure 已脱敏一次；runner 直接 resolve 的 error 不经过它，路由出口必须再守一次。
          return json(res, status, { ...common, ok: false, code, exitCode: typeof code === 'number' ? code : null, error: redact(String(error)) })
        },
      })

      // Set / edit / clear the session's REAL goal through ctx.goals — the same
      // service the /goal command drives, so the panel and the conversation are
      // one source of truth (polling reads it back).
      addRoute({
        kind: 'exact',
        path: '/session-superagent/goal',
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!guardWrite(req, res)) return // 来源不对：已回 403
          const body = await readBody(req, res)
          if (!body) return // 已回 413
          const sessionId = String(body.sessionId || '').trim()
          // 审核 T19：sessionId 以前无上限、无字符集校验 —— 它会进 id、落进状态文件、拼进唤醒消息。
          if (sessionId.length > 200) return json(res, 400, { error: 'sessionId too long (max 200)' })
          const objective = String(body.objective || '').trim()
          if (!sessionId) return json(res, 400, { error: 'sessionId is required' })
          const goals = typeof ctx.get === 'function' ? ctx.get('goals') : undefined
          const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
          if (!goals || !agents) return json(res, 501, { error: 'this host has no goal service' })
          const agent = agents.get(sessionId)
          if (!agent) return json(res, 404, { error: 'session is not live' })
          try {
            const current = goals.get(agent)
            if (objective === '') {
              if (!current) return json(res, 200, { ok: true, cleared: false, sessionGoal: null })
              goals.clear(agent, current.ref)
              return json(res, 200, { ok: true, cleared: true, sessionGoal: null })
            }
            const view = current
              ? goals.edit(agent, current.ref, { objective })
              : goals.create(agent, { objective })
            return json(res, 200, {
              ok: true,
              sessionGoal: { objective: view.objective, phase: view.phase, revision: view.ref ? view.ref.revision : null },
            })
          } catch (error) {
            return json(res, 400, { error: String((error && error.message) || error) })
          }
        },
      })

      // 热重载时旧实例的 handler 摘不掉（宿主路由表行为）：默认前缀会全部撞车。
      // 那就换一个带序号的前缀整组重放 —— 面板会自己发现新前缀（客户端 discoverBase）。
      if (failedRoutes.length > 0) {
        const generation = (Number(globalThis[ROUTE_GEN_KEY]) || 1) + 1
        globalThis[ROUTE_GEN_KEY] = generation
        const altBase = DEFAULT_ROUTE_BASE + '/r' + generation
        const replay = attempted.map((options) => ({ ...options, path: String(options.path).replace(DEFAULT_ROUTE_BASE, altBase) }))
        failedRoutes.length = 0
        for (const options of replay) addRoute(options)
        if (failedRoutes.length === 0) {
          activeBase = altBase
          record('route-base', altBase)
        }
      }
      const state = readState()
      state.server = { at: new Date().toISOString(), routes: routes.length, failed: failedRoutes, base: activeBase, startedAt: new Date(PROCESS_STARTED_AT).toISOString() }
      writeState(state)
    } catch (error) {
      const state = readState()
      state.server = { at: new Date().toISOString(), routes: routes.length, failed: failedRoutes, error: String((error && error.message) || error).slice(0, 300), startedAt: new Date(PROCESS_STARTED_AT).toISOString() }
      writeState(state)
    }
    const teardown = () => {
      for (const dispose of routes) { try { dispose() } catch {} }
      routes.length = 0
      activeRoutes.length = 0
      // 插件卸载/热重载后旧定时器不能继续跑：它们还持有已 dispose 的 ctx
      for (const handle of timers.values()) { try { clearInterval(handle) } catch {} }
      timers.clear()
      clearWakeQueues(ctx)
      try { clearInterval(sweepHandle) } catch {}
    }
    // 两条路都挂上：ctx.effect 的清理函数在 effect 作用域销毁时一定被调用；
    // ctx.on('dispose') 覆盖宿主走事件广播的卸载方式。真机踩过「路由没 dispose →
    // 重载后重复路由 → 六条接口全灭」，多挂一条成本很低。
    try { ctx.effect(() => teardown) } catch {}
    ctx.on('dispose', teardown)
  }

  // Routes for the panel. `webServer` is the host's route registry (the same
  // service dsh-unlag injects); it is a required inject so this plugin simply
  // does not mount on a host that has no web surface, instead of silently
  // offering a panel that cannot read anything.
  try {
    registerRoutes(ctx.webServer)
  } catch (error) {
    const state = readState()
    state.server = { at: new Date().toISOString(), error: String((error && error.message) || error).slice(0, 300) }
    writeState(state)
  }

  // Manual test channel: {text, sessionId?} in trigger.json wakes that session
  // on the next 5 s sweep, then removes the file. Verifies the inbox path
  // without a host restart.
  const sweepTrigger = () => {
    // 测试通道：默认关闭。开着等于给本机任意进程一个「以用户口吻注入任意文本」的入口。
    if (process.env.DSH_SUPERAGENT_TRIGGER !== '1') return
    if (!existsSync(triggerFile())) return
    let payload = {}
    try { payload = JSON.parse(readFileSync(triggerFile(), 'utf8')) } catch {}
    try { unlinkSync(triggerFile()) } catch {}
    const state = readState()
    const any = Object.values(state.watchers || {}).find((w) => w && w.enabled)
    const sessionId = payload.sessionId || (any && any.sessionId)
    if (!sessionId) return
    const result = wake(ctx, sessionId, payload.text || '【watch】ping')
    state.lastTrigger = { at: new Date().toISOString(), ok: result.ok, reason: result.reason ?? null, sessionId }
    writeState(state)
  }
  const sweepHandle = setInterval(sweepTrigger, 5000)
  sweepHandle.unref?.()

  try {
    const state = readState()
    for (const entry of Object.values(state.watchers || {})) {
      if (!entry || !entry.enabled || !entry.id) continue
      try { startWatcher(entry) } catch (error) {
        // 单条坏守不能连累其他守；错误必须落盘，否则 doctor/readState 仍误报正常。
        try {
          entry.lastError = '启动挂载失败：' + String((error && error.message) || error).slice(0, 160)
          persistEntry(entry)
        } catch {}
      }
    }
  } catch {}

  // watch_ack 只管 issue —— 实测对 PR 守一律拒绝并要求换 watch_pr_ack（双盲 B 组指出描述写「issue/PR」
  // 与实际不符，模型照着描述调会在 PR 上反复失败）。PR 的评论水位是另一个工具管的，不能混。
  //
  // 注意：注释不能插在 name: 与 description: 之间 —— audit-promises.mjs 的提取正则
  // 要求 description: 后直接跟字符串字面量，中间夹一行注释就整条工具都扫不到。
  ctx.tools.register(defineTool({
    name: 'watch_ack',
    description:
      'Mark the current version of an **issue** as handled: adds the ack label (' + brand.defaultAckLabels.github + ' by default on GitHub, '
        + brand.defaultAckLabels.gitee + ' on Gitee, ' + brand.defaultAckLabels.gitlab + ' on GitLab) and advances the local watermark, so **this version** will never wake this session again — even after a restart or on another machine. '
        + 'Later activity still wakes it (a new comment from someone else, a reopen, or edited content), because the label only settles the version you already handled.'
        + ' On HikLink watchers (`hiklink:<chatNo>`) there is no label: an ack records the message as handled, and `note` with `comment:true` is sent back as a message in that chat.',
    parameters: {
      repo: { type: 'string', description: 'owner/name; defaults to the only watched repo' },
      // 审核 T32 M4：实现里这两个必填其一（缺了直接报错），schema 却没标。
      number: { type: ['number', 'string'], description: 'issue number（**不是 PR** —— PR 用 watch_pr_ack）。Gitee 的编号是字符串，如 IKSQJH' },
      numbers: { type: 'string', description: '逗号分隔的多个编号，如 "12,13,14"（number 与 numbers 至少填一个）' },
      label: { type: 'string', description: 'ack label, default ' + brand.defaultAckLabels.github + ' on GitHub / ' + brand.defaultAckLabels.gitee + ' on Gitee / ' + brand.defaultAckLabels.gitlab + ' on GitLab' },
      note: { type: 'string', description: '可选：一句话记下这条最后怎么处理的（如「已修，见 #57」「不修，上游已修」）。下次这条再被叫醒时会带回来，省得会话重新判一遍。' },
      comment: { type: 'boolean', description: '把 note 作为评论回写到原 issue/PR（默认 false）。必须同时给 note；这是显式写操作。' },
      kind: { type: 'string', description: "Gitee / GitLab 评论回写时的条目类型：'issue'（默认）或 'pull'（GitLab 的 MR）；GitHub 不需要。" },
      format: { type: 'string', description: "'text' (default) or 'json'." },
    },
    async execute(args) {
      const toolAgents = agentsService(ctx)
      const agent = toolAgents && typeof toolAgents.currentInitiator === 'function' ? toolAgents.currentInitiator() : undefined
      const sessionId = agent && agent.id
      if (!sessionId) return toolError(args, 'no live session — watch_ack must be called from a session turn')

      // 编号允许两种：GitHub 是数字（14），Gitee 的 issue 是字符串（IKSQJH）。
      // 以前一律 Number()，Gitee 那边会被过滤成空数组，报「number is required」—— 看着像用户没填。
      const numbers = String(args.numbers || args.number || '')
        .split(',')
        .map((v) => v.trim())
        .filter((v) => /^[A-Za-z0-9_-]+$/.test(v))
      if (numbers.length === 0) {
        // 审核 T33 M1：同上 —— 给了 `#14` 却报「必填」，是假话。
        const given = String(args.numbers || args.number || '').trim()
        return toolError(args, given
          ? '编号要写成 14 或 12,13，不要带 # 号（收到的是「' + given + '」）—— 去掉 # 再试一次'
          : 'number (or numbers) is required（例如 14，或 12,13）')
      }
      const state = readState()
      const watchers = Object.values(state.watchers || {})
      // 只认 issue 守：同一个仓库可以同时有 issue 守和 PR 守，不区分 kind 时
      // 会选中 PR 守并去写 seen/cursor（PR 守的水位字段是 seenComments）——
      // 等于把 issue 的水位结构写进 PR 守，两边都错乱（2026-11-13 外部 review 的 B9）。
      const isPrWatcher = (w) => w && (w.kind === 'pr' || String(w.id || '').startsWith('pr:'))
      const isIssueWatcher = (w) => w && !isPrWatcher(w)
      // issue #54：同 repo 可由多会话各守一条，ack 的标签与水位只能属于 currentInitiator。
      const sessionIssueWatchers = watchers.filter((w) => isIssueWatcher(w) && w.sessionId === sessionId)
      const enabledSessionIssueWatchers = sessionIssueWatchers.filter((w) => w.enabled)
      if (!args.repo && enabledSessionIssueWatchers.length > 1) {
        return toolError(args, '本会话有 ' + enabledSessionIssueWatchers.length + ' 条启用中的 issue 守，请用 repo 指定：'
          + enabledSessionIssueWatchers.map((w) => w.repo).join(', '))
      }
      const entry = args.repo
        ? sessionIssueWatchers.find((w) => w.repo === String(args.repo))
        : enabledSessionIssueWatchers[0]
      if (!entry) {
        // 只有本会话的 PR 守时才给 B9 提示；其它会话的 PR 守不能改变这里的错误语义。
        const prOnly = watchers.some((w) => isPrWatcher(w) && w.sessionId === sessionId
          && (!args.repo || w.repo === String(args.repo)))
        const otherSessions = watchers.some((w) => w && w.sessionId !== sessionId
          && (!args.repo || w.repo === String(args.repo)))
        return toolError(args, prOnly
          ? '这条是 PR 守 —— PR 的评论水位用 watch_pr_ack 推（watch_ack 只处理 issue 守）'
          : otherSessions
            ? (args.repo
              ? '本会话没有监控 ' + String(args.repo) + ' 的 issue 守；该 repo 有其它会话的守，不能代替本会话 ack —— 先 watch_start 建一条'
              : '本会话没有启用中的 issue 守；状态里有其它会话的守，不能代替本会话 ack —— 先 watch_start 建一条')
            : 'no watcher for that repo — start one with watch_start first')
      }
      const label = String(args.label || entry.ackLabel || defaultAckLabel(entry.provider, brand.defaultAckLabels))
      // 评论正文与状态副本是**两个用途**，不能共用同一个截断值（PR #81 第 2 个 commit，@Woisol）。
      // 200 字上限来自 0.9.254 给 `acked` 记录加的界（最多 20 条，避免状态膨胀），
      // 它约束的是「本地怎么处理的」，从未声明约束公开评论；`comment:true` 复用了这个截断值，
      // 于是超长 note 在**发往远端之前**就被切掉且无任何报错。
      const noteText = typeof args.note === 'string' ? args.note.trim() : ''
      const note = noteText.slice(0, 200)
      if (args.comment === true && !noteText) return toolError(args, 'comment:true 需要同时提供 note —— 不会发一条空评论')
      const sources = createSourceRegistry([
        createGithubProvider({ run, env: ghEnv() }),
        createGiteeProvider({ token: String(readSecrets().giteeToken || '') }),
        createGitlabProvider({ host: gitlabHostOf(entry), token: gitlabTokenFor(gitlabHostOf(entry)) }),
        createHiklinkProvider({ tokenSource: hiklinkTokenSource() }),
        ...(Array.isArray(options.providers) ? options.providers : []),
      ])
      const provider = sources.get(providerKind(entry.provider), 'ack')
      const results = []
      const postCursors = new Map()
      let failed = null
      let labelNote = ''
      const ackHost = runtimeOutbox(ctx, Array.isArray(options.providers) ? options.providers : [])
      for (const number of numbers) {
        const ticketId = `ticket:${providerKind(entry.provider)}:${repoRefOf(entry)}#${number}`
        const eventCursor = entry.obs && entry.obs[issueKey({ number })] && entry.obs[issueKey({ number })].delivered
          ? entry.obs[issueKey({ number })].delivered.cursor
          : entry.seen && entry.seen[String(number)] || 'manual'
        const id = 'ack:' + createHash('sha1').update(JSON.stringify([
          entry.id, entry.createdAt || null, number, eventCursor,
          // 幂等 id 必须用**完整** note：只比前 200 字会让「同前缀的两条长 note」撞 id，
          // 第二次 ack 会被判成已发送而静默丢掉评论。实测可复现：同一条 issue 上，
          // eventCursor 仍是上次投递的水位时，两条只在第 200 字之后不同的 note 会算出同一个 id。
          args.kind === 'pull' ? 'pull' : 'issue', args.comment === true, noteText, label,
        ])).digest('hex').slice(0, 24)
        // outbox 的提交契约是「写不进去就抛」（`commitReceipt` 的设计），
        // 但**工具边界上不能把异常直接漏给调用方** —— 双盲 A 组 2026-12-04 High：
        // 同一类写盘失败，watch_ack 抛 OUTBOX_MODULAR_COMMIT_FAILED，
        // 而其余 7 个写工具都返回 {ok:false, error}。调用方拿到的不是一个可读建议，而是一个栈。
        try {
          await ackHost.enqueue({
            id, ticketId,
            channel: {
              type: 'ack', watcherId: entry.id, watcherCreatedAt: entry.createdAt || null, repo: entry.repo, number: String(number), label,
              kind: args.kind === 'pull' ? 'pull' : 'issue', comment: args.comment === true,
            },
            body: noteText,
          })
        } catch (error) {
          failed = {
            number,
            text: redact(String((error && error.message) || error)).slice(0, 200),
            phase: 'queue',
          }
          break
        }
        const report = await ackHost.flush({ ticketId, limit: 4 })
        const current = report.results.find((result) => result.id === id)
        const persisted = await ackHost.read()
        const stored = persisted.outbox.find((message) => message.id === id)
        if (current && current.status !== 'sent' || !current && (!stored || stored.status !== 'sent')) {
          const failedResult = report.results.find((result) => result.status === 'failed') || current
          failed = {
            number,
            text: redact(failedResult && failedResult.error || report.error || 'ack failed').slice(0, 200),
            phase: failedResult && failedResult.receipt && failedResult.receipt.stage === 'comment' ? 'comment' : 'label',
          }
          break
        }
        const receipt = current && current.receipt
        if (!receipt || !receipt.cursor) {
          // 崩溃恢复后 sent 消息没有新的发送回执：只重做幂等标签与读回，不重复评论。
          const reread = await provider.acknowledge({ repo: entry.repo, number, label, kind: args.kind === 'pull' ? 'pull' : 'issue', note: '' })
          if (!reread.ok) {
            failed = { number, text: redact(reread.error || 'ack readback failed').slice(0, 200), phase: 'label' }
            break
          }
          postCursors.set(String(number), reread.cursor)
        } else {
          if (receipt.labelCreated) labelNote = '（已自动新建标签「' + label + '」）'
          postCursors.set(String(number), receipt.cursor)
        }
        results.push(number)
      }
      if (failed) {
        const current = readState().watchers && readState().watchers[entry.id]
        const sameGeneration = !entry.createdAt || !current || !current.createdAt || current.createdAt === entry.createdAt
        if (!current || current.sessionId !== sessionId || !isIssueWatcher(current) || !sameGeneration) {
          return toolError(args, ackWatcherReplacedMessage(entry.id))
        }
        // 失败要分两类：会自动恢复的（网络/限流/网关）和必须人动手的（登录/权限/编号）
        let why = classifyGhError(failed.text)
        // 文案不重复：可恢复的只说要等，不可恢复的只说要做什么（避免两句同义话叠在一起）
        //
        // **这个表必须在使用之前声明。** 它原来定义在 Gitee notfound 那一支的**后面**，
        // 而那一支的 hint 要引用下面这个 label —— `const` 的暂时性死区让那行直接
        // `ReferenceError: Cannot access 'label' before initialization`。
        // 触发条件是「Gitee 守 + ack 失败被判 notfound」：新装用户没配 Gitee token 时
        // `acknowledge()` 正好返回 404 文本，所以**首次 ack 必崩**（双盲 B 组实测 5/5 复现）。
        // 归类文案必须按 provider 说：GitLab 守的 401 说「gh 登录失效」等于让客户去修一个
        // 跟这条守完全无关的东西。
        const kindName = providerKind(entry.provider)
        const platform = kindName === PROVIDERS.GITLAB ? 'GitLab' : kindName === PROVIDERS.GITEE ? 'Gitee'
          : kindName === PROVIDERS.HIKLINK ? 'HikLink' : 'GitHub'
        const LABELS = {
          network: '网络抖动',
          ratelimit: '被 ' + platform + ' 限流',
          gateway: platform + ' 或代理故障',
          auth: kindName === PROVIDERS.GITHUB ? 'gh 登录失效' : platform + ' 令牌失效',
          notfound: kindName === PROVIDERS.GITHUB ? '仓库或编号不存在' : '项目或编号不存在',
          nogh: '找不到 gh 命令',
          other: '未归类的错误',
        }
        const label = LABELS[why.kind] || LABELS.other
        // Gitee 的 404 有一个特例：仓库存在、**标签不存在**也是 404。
        // 不点破的话客户会去查仓库，而真正要做的是「先去 Gitee 建这个标签」。
        if (isGitee(entry) && why.kind === 'notfound') {
          why = { ...why, hint: '（Gitee 的 ack 标签必须先存在：先去仓库的「标签」页建好「' + label + '」，再 ack 一次）' }
        }
        // GitLab 的标签由 ack 自己按需创建（createGitlabProvider 的 acknowledge 会先 ensure），
        // 所以 404 只能是项目 / iid / host 写错 —— 别让客户照着 Gitee 的经验去建标签。
        if (isGitlab(entry) && why.kind === 'notfound') {
          why = { ...why, hint: '（GitLab 项目不存在、编号不对，或 token 看不到这个项目；自建实例还要确认 host 写对了 —— 标签会自动创建，不用手建）' }
        }
        const retryable = ['network', 'ratelimit', 'gateway'].includes(why.kind)
        const advice = retryable ? '暂时失败，稍后再 ack 一次即可' : '需要你处理'
        if (args && args.format === 'json') {
          return JSON.stringify({
            schemaVersion: 1, ok: false, repo: entry.repo, acked: results,
            failed: { number: failed.number, text: failed.text, kind: why.kind, retryable, advice, phase: failed.phase || 'label' },
          })
        }
        const phaseNote = failed.phase === 'comment' ? '（标签已打，评论回写失败）' : ''
        return retryable
          ? `[error: #${failed.number} ${advice}（${label}）]${phaseNote}`
          : `[error: #${failed.number} ${advice}] ${why.hint}${phaseNote}`
      }
      const latest = readState()
      const live = latest.watchers && latest.watchers[entry.id]
      const nowIso = new Date().toISOString()
      const sameGeneration = !entry.createdAt || !live || !live.createdAt || live.createdAt === entry.createdAt
      if (!live || live.sessionId !== sessionId || !isIssueWatcher(live) || !sameGeneration) {
        return toolError(args, ackWatcherReplacedMessage(entry.id))
      }
      if (live && live.sessionId === sessionId && isIssueWatcher(live) && sameGeneration) {
        live.lastAcked = { numbers: results, label, at: nowIso }
        // 兼容投影直接更新，不参与 v2 决策，也不再依赖旧 helper。
        live.seen = { ...(live.seen || {}) }
        live.pending = { ...(live.pending || {}) }
        for (const number of results) {
          live.seen[String(number)] = nowIso
          delete live.pending[String(number)]
        }
        if (live) {
          for (const number of results) {
            const key = issueKey({ number })
            const cursor = postCursors.get(String(number))
            if (!cursor) return toolError(args, '远端标签已写入，但缺少 post-cursor，本地 handled 未提交')
            applyV2(live, handleV2(live, key, cursor, { round: live.round + 1, at: nowIso }))
          }
        }
        // 打标签本身就是一次外部更新，但**整段不再有「推全局 cursor」这回事**：
        // v2 的公理是「新鲜度只由该条自己的 cursor 决定」（docs/设计-水位v2与房间划分.md
        // 公理 1），全局 `cursor` 只用于首次同步、不参与后续新鲜度判断 —— 所以
        // `entry.cursor` 恒为 null 是正常形态，不是缺陷。
        //
        // 防「自己叫醒自己」由 `commitV2Listed()` 实现：唤醒**真的送达之后**，
        // 把 delivered 逐条写进该条自己的 `obs[key]`；下一轮同 cursor 直接判 `handled`
        // 或 `unchanged`，既不重复叫醒，也不会像单条 ack 那样把别的条目吞掉。
        //
        // ⚠ 历史注释曾在此写「防自唤醒已经由『整批都列出去 / 没有积压』时推进」——
        // 那是随 v2 一起**删除**的 v1 整页推水算法，代码里从来没存在过（2026-12-06
        // 核对：`grep '整批都列出去'` 只命中注释本身）。它顺手掩盖了一个真故障：
        // issue 轮询路径判定前不回读盘上 `obs`，于是 `watch_ack` 写进去的 `handled`
        // 要等到下一次进程级写回才被看见 ⇒ 冷却一过就把同一批再叫一遍。
        // 已在 `pollWithItems()` 入口补上「判定前合并盘上水位」。
        //
        // 单条 ack **仍然不许**抬整页水位：那样会把「本轮只在『另有 N 条』里出现」
        // 或「还压在上限/忙里没列出去」的条目一起判成旧闻（2026-11-20 真机 #131：
        // ack #133 把 cursor 推到 17:30，而 #131 的 updated_at 是 13:09，从此永久静默）。
        // 「叫醒之后」的闭环（见 docs/为什么做这个产品.md 诉求 2）：
        // 以前只记「叫醒过」，不记「怎么处理的」—— 同一条被重开时会话只能重新判一遍。
        // 有界：只留最近 20 条，超出丢最旧的。
        if (note) {
          const acked = { ...(live.acked || {}) }
          for (const number of results) acked[String(number)] = { at: nowIso, note }
          const keep = Object.entries(acked).sort((a, b) => String(b[1].at).localeCompare(String(a[1].at))).slice(0, 20)
          live.acked = Object.fromEntries(keep)
        }
        writeState(latest)
      }
      for (const number of results) {
        try {
          await completeRuntimeForAck(ctx, live, number, `ack:${entry.id}:${number}:${nowIso}`)
        } catch (error) {
          return toolError(args, '远端 ack 已完成，但 Ticket 收尾失败：' + String(error && error.message || error))
        }
      }
      if (args && args.format === 'json') {
        // labelNote 是「标签是新建的还是本来就有的」——JSON 分支以前把它丢了，消费方只能猜
        return JSON.stringify({ schemaVersion: 1, ok: true, repo: entry.repo, label, acked: results, at: nowIso, labelNote: labelNote || null, ...(args.comment === true ? { commented: true } : {}) })
      }
        return `acked ${entry.repo} #${results.join(' #')} with label "${label}"` + labelNote
          + (typeof args.note === 'string' && args.note.trim() ? '｜记下了：' + args.note.trim().slice(0, 200) : '')
          + (args.comment === true ? '｜已回写评论' : '')
    },
  }))

  // 单条追溯：agent 被问"这条为什么没叫醒我"时不用猜，直接查
  ctx.tools.register(defineTool({
    name: 'watch_trace',
    description:
      'Explain what happened to one issue/PR: whether it was filtered (and why), absorbed by the cooldown, already reported, or never seen. Read-only — changes nothing. Use it when the customer asks "why did this not wake me".',
    parameters: {
      repo: { type: 'string', description: 'owner/name; defaults to the only watched repo' },
      // Gitee 的 issue 编号是字符串（IKSQJH），写成 number 会被宿主直接拒掉
      // 审核 T32 M4：实现里它是必填（缺了直接报错），schema 却没标 —— 模型只能靠调一次失败才知道
      number: { type: ['number', 'string'], required: true, description: 'issue or PR number to trace' },
      format: { type: 'string', description: "'text' (default) or 'json'." },
    },
    async execute(args) {
      const state = readState()
      const all = Object.values(state.watchers || {})
      const wanted = typeof args.repo === 'string' && args.repo.trim() ? args.repo.trim() : null
      const list = wanted ? all.filter((entry) => entry && entry.repo === wanted) : all
      if (list.length === 0) {
        const message = 'no watcher for that repo — ' + (wanted ? 'nothing is watching ' + wanted : 'run watch_status to see what is watched')
        // format=json 时错误也要是 JSON：消费方不该在两种格式间猜
        return (args && args.format === 'json') ? JSON.stringify({ schemaVersion: 1, error: message }) : '[error: ' + message + ']'
      }
      // 编号可能是数字（GitHub 的 14）也可能是字符串（Gitee 的 IKSQJH）：
      // 统一转成字符串再比 —— 以前这里 Number('IKSQJH') = NaN，Gitee 的条目永远查不到。
      const rawNumber = args.number == null ? '' : String(args.number).trim()
      if (!/^[A-Za-z0-9_-]+$/.test(rawNumber)) {
        // 审核 T33 M1：编号**给了**就别说「没给」—— `#14` 是从 issue 页面直接复制的形状。
        // 说「没给」会让模型原样再传一次，拿到同一句报错，然后死循环或转头问客户。
        const why = rawNumber
          ? '编号要写成 14，不要带 # 号（收到的是「' + rawNumber + '」）—— 去掉 # 再试一次'
          : 'number is required（例如 14；Gitee 的编号是 IKSQJH 这种字符串）'
        return toolError(args, why)
      }
      const number = rawNumber
      const traces = list.map((entry) => itemTrace(entry, number)).filter((trace) => trace
        && Boolean(trace.seen || trace.reported || trace.filtered.length || trace.wakes.length))
      if (args && args.format === 'json') {
        return JSON.stringify({ schemaVersion: 1, number: String(number), results: traces }, null, 2)
      }
      if (traces.length === 0) {
        return noTraceText(number, wanted ? ' ' + wanted : '所有守')
      }
      return formatTraceText(traces)
    },
  }))

  // Hub 分派的决策入口：预设调它把「一条事件该给谁」交回插件算，
  // 未命中就落进收件箱（绝不静默丢弃）。不做注入 —— 注入仍走 watch_start/watch。
  ctx.tools.register(defineTool({
    name: 'hub_route',
    description:
      'Decide which session an incoming event should wake, using the configured routing rules. Returns the matched target and the rule id, or "unrouted" with the candidate list. An unrouted event is recorded in the inbox (visible via hub_inbox and the panel; **not** in watch_status) — except when the reason is `llm` (LLM fallback deliberately does not record) or when the caller passes `record: false`. In those two cases the event is **not** recorded anywhere; the receipt says so explicitly. The inbox holds at most 50 entries — an older entry is evicted when full, and the receipt reports it as `droppedByCap`. This tool does NOT deliver anything — delivery still goes through watch_start / the watch route.',
    parameters: {
      subject: { type: 'string', description: '用来匹配规则的字符串，例如 "repo:owner/name" 或 "channel:github repo:owner/name cause:issue labels:p1,bug"。标签段（labels:）能取到就带上 —— 不带的话按标签匹配的规则永远命不中。' },
      rules: {
        type: 'array',
        items: { type: 'object' },
        description: '有序规则数组，四种：{kind:"explicit",sessionId} / {kind:"pattern",match,sessionId} / {kind:"default",sessionId} / {kind:"llm",candidates}。'
          + '优先级 explicit > pattern > default > llm；前三种首个命中即返回。'
          + 'default 是「人已经挑好的兜底目标」，排在 llm 之前 —— 已指定过的目标不该再让模型去猜。'
          + '**pattern 的 match 必填且不能为空**：漏写会变成空正则（匹配一切）并把所有事件吸过去，现在会显式跳过并在 skipped 里报 missing-match。'
          + '形态不安全（嵌套量词 / 空分支重复）的规则也会被跳过，原因见 skipped。',
      },
      candidates: { type: 'array', items: { type: 'string' }, description: '候选会话 id（宿主里活着的）。未命中时会原样放进收件箱，便于事后判断是不是规则缺了。' },
      record: { type: 'boolean', description: '未命中时是否记进收件箱（默认 true）。设 false 只做判定、不落记录。' },
      format: { type: 'string', description: "'text' (default) or 'json'" },
    },
    async execute(args) {
      // 候选 = 调用方显式给的 ∪ 状态里出现过的（已配置过的会话）。
      // 后者是关键：插件拿不到宿主会话列表，但「配过守的会话」就是使用者已经配置好的目标。
      const explicit = Array.isArray(args && args.candidates) ? args.candidates : []
      const callerAgents = agentsService(ctx)
      const caller = callerAgents && typeof callerAgents.currentInitiator === 'function' ? callerAgents.currentInitiator() : undefined
      const callerId = (caller && caller.id) || ''
      const merged = [...new Set([...explicit, ...knownSessions(callerId)].map((v) => String(v || '').trim()).filter(Boolean))]
      const input = {
        subject: String((args && args.subject) || ''),
        rules: Array.isArray(args && args.rules) ? args.rules : [],
        candidates: merged,
      }
      let decision = resolveTarget(input)
      // 目标可达性校验：以前只按规则算出 targetSessionId 就当作"已路由"，
      // 完全不看那个会话在不在、能不能投递 —— 而 watch_start 会独立拒绝死会话/worker-*/超长 id。
      // 两条判据不一致的后果：事件既不在收件箱、也没有任何 watcher，**凭空消失**，
      // 直接违反工具描述里的 "never silently dropped"（2026-12-02 双盲 A 组 Blocker，Lead 已复现）。
      // 现在：目标不可达 ⇒ 降级成未路由，进收件箱留痕。
      let rejectedTarget = null
      if (decision.targetSessionId) {
        const why = unwakeableTargetReason(ctx, decision.targetSessionId)
        if (why) {
          rejectedTarget = { sessionId: decision.targetSessionId, reason: why }
          // 降级时**必须把原 decision 的其余字段一起带走** —— 双盲核心组 2026-12-04 实测：
          // 只保留 4 个字段会让两件事同时失真：
          //   ① skipped 丢了 → 2.0.73 做的「文本回执显示被跳过的规则」在这条路径上不生效
          //   ② rejectedTarget 没传进 decision → unroutedExplain 走下下策，
          //      回执说「有 2 个候选，但没有任何规则命中」—— 而规则**明明命中了**，
          //      只是目标会话不在了。预设 agent 会照这句错话去「补规则」。
          //   真实环境里「目标会话不存在」比「规则形态不安全」常见得多。
          decision = {
            ...decision,
            targetSessionId: null,
            reason: 'unrouted',
            rejectedTarget,
          }
        }
      }
      let recorded = false
      let recordSkippedReason = null
      // 被上限挤掉的条数（>0 说明收件箱已满，最旧的被丢掉了）。不报出来就是「静默丢弃」。
      let droppedByCap = 0
      // 哪些情况该记进收件箱？只有「真的没地方去」才记。
      // - 'unrouted'：没有规则命中 → 必须留痕（绝不静默丢弃）
      // - 'explicit'：调用方显式说「别记」→ 不记
      // - 'llm'：**不记**。它带着候选池，意思是「交给预设从里面挑」，
      //   不是「没路由」。以前一律记进去，于每走一次 LLM 兜底就多一条噪音，
      //   而收件箱是「无处可去的事件」的最后保障 —— 混进待挑选的条目会把它淹掉，
      //   用户看到一堆条目，分不清哪些是真没人管。
      // 但这里有个空档（我自己上一版引入的）：llm 不记之后，
      // 如果预设拿到候选却**什么都没做**（没调 watch_start，也没回 unrouted），
      // 这个事件就完全无痕地消失了 —— 实测确认收件箱 0 条、watchers 也没有。
      // 所以留一个显式口子：调用方可以传 record: true 强制留痕，
      // 用于「我确实挑不出来、也不想假装处理过」的情况。
      const forceRecord = args && args.record === true
      const shouldRecord = !decision.targetSessionId
        && decision.reason !== 'explicit'
        && (decision.reason !== 'llm' || forceRecord)
      // 「为什么没派出去」的可读原因 + 候选池快照。
      // 取经 Intercom：未分派要带封闭枚举的原因和 live pool state，
      // 否则用户看到一条收件箱条目也判断不出下一步该做什么。
      const explain = unroutedExplain(decision, {
        knownSessions: knownSessions(callerId).length,
        liveSessions: merged.length,
      })
      // 无论记不记进收件箱，**判定本身**都计数 —— 这正是「试跑」要看的东西：
      // 收件箱只装未路由的，而用户想知道的是「全部流量会被派成什么样」。
      bumpHubDecision(decision)
      // 「调用方明确要求不记」是正常语义，不是故障 —— 后面文本回执要据此分开说。
      const explicitSkipRecord = Boolean(args && args.record === false)
      if (shouldRecord && !explicitSkipRecord) {
        const saved = recordUnrouted({
          subject: input.subject,
          reason: decision.reason,
          ruleId: decision.ruleId,
          candidates: decision.candidates,
          why: explain.code,
          whyText: explain.text,
          pool: explain.pool,
          ...(rejectedTarget ? { rejectedTarget } : {}),
        })
        // 必须看 ok（真的落盘了），不能只看 count（mutator 跑过就算数）——
        // 双盲 A 组实测：状态文件只读时 count>0 但盘上 0 条，回执却报「已记进收件箱，不会丢」。
        recorded = saved.ok === true && saved.count > 0
        droppedByCap = saved.dropped
        // **「没记」有三种原因，必须能分开**（双盲 A 组 2026-12-04 Medium）：
        //   1. 调用方要求 record:false  —— 正常语义，别当故障
        //   2. 写盘失败（saved.ok=false）—— 真故障，事件会丢
        //   3. 去重命中（count=0）      —— 已经有一条一样的，不是故障
        // 以前 JSON 回执里三种都只是 recorded:false，消费方无法区分 ——
        // 而 hub_route 的唯一消费者是预设 agent，它读的就是 JSON。
        if (!recorded) {
          recordSkippedReason = saved.ok !== true ? 'write-failed'
            : (saved.count === 0 ? 'duplicate' : 'unknown')
        }
      } else if (explicitSkipRecord) {
        recordSkippedReason = 'caller-opted-out'
      }
      if (args && args.format === 'json') {
        // 「为什么没定下目标」只在**真的没定下目标**时返回。
        //
        // 双盲 A 组实测的矛盾：命中 pattern 时 decision.reason = 'pattern'、
        // targetSessionId = 'S1'，但 why/whyText 无条件写进回执，内容是
        // 「有 1 个候选，但没有任何规则命中这条事件」。同一个对象里
        // 「路由到 S1」和「没有任何规则命中」并存 —— 而 hub_route 的唯一消费者
        // 是预设 agent，它读的是 JSON，会据此去「补规则」或重复派活。
        const routed = Boolean(decision.targetSessionId)
        return JSON.stringify({
          schemaVersion: 1,
          ...decision,
          recorded,
          ...(recordSkippedReason ? { recordSkippedReason } : {}),
          ...(routed ? {} : {
            // 以前调用方只拿到 `reason:'unrouted'`，判断不出是规则没配还是会话都不在。
            why: explain.code,
            whyText: explain.text,
            pool: explain.pool,
          }),
          // 规则算出了一个目标、但那个会话不可达时的留痕。
          // 以前只写进收件箱，调用方从返回值里看不到 —— 于是它只知道「unrouted」，
          // 不知道「本来要投给 gone，因为会话不在所以没投」。排查得去翻状态文件。
          ...(rejectedTarget ? { rejectedTarget } : {}),
          ...(droppedByCap > 0 ? { droppedByCap } : {}),
          // 被跳过的规则（形态不安全 / 缺匹配式 / subject 超长 / 坏正则）。
          // 注意：这里**不要**再加一个 skippedRules 别名。
          // `skipped` 已经在上面由 ...decision 展开带入（契约里是 stable），
          // 我曾在 2.0.95 以为它「漏登记」而补过 skippedRules —— 其实两者是同一个值，
          // 两个名字让消费方不知道该读哪个（双盲 B 组 2026-12-04 Low）。已删除。
        }, null, 2)
      }
      if (decision.targetSessionId) {
        return '路由到 ' + decision.targetSessionId + '（规则 ' + decision.ruleId + '，依据 ' + decision.reason + '）'
      }
      // 被跳过的规则用文本也要说 —— hub_route 的实际消费者（预设 agent）多读文本。
      // 双盲 C 组实测：纯文本下 missing-match / nested-quantifier / subject-too-long
      // 三种跳过完全不可见，回执和「没有任何规则命中」逐字相同，用户会去改一条本来正确的规则。
      const skipNote = Array.isArray(decision.skipped) && decision.skipped.length > 0
        ? '；跳过了 ' + decision.skipped.length + ' 条规则（'
          + decision.skipped.slice(0, 3).map((x) => String(x.ruleId) + ':' + String(x.reason)).join('，')
          + (decision.skipped.length > 3 ? ' 等' : '') + '）'
        : ''
      return '未路由（' + decision.reason + '）：候选 ' + (decision.candidates.join(', ') || '（无）') + skipNote
        + (recorded
          ? (rejectedTarget ? '；目标 ' + rejectedTarget.sessionId + ' 不可达 —— ' + rejectedTarget.reason + '；已降级为未路由并记进收件箱' : '；已记进收件箱')
            + (droppedByCap > 0
              // 只有真的挤掉了才说「另有更早的被挤掉」；去重合并不算丢弃（M2）。
              ? '（**收件箱已满，另有 ' + droppedByCap + ' 条更早的被上限挤掉**）'
              : '，不会丢')
          // 没记进去必须是**明确的坏消息**，不能只说「未记录」让用户以为是自己选了不记。
          // 三种「没记进收件箱」的原因必须分开说，否则用户会去查一个根本没坏的目录：
          //   ① 调用方明确 record:false —— 是用户自己选的，不是故障
          //   ② llm 兜底默认不记 —— 这是设计，不是失败
          //   ③ 真的写盘失败了 —— 这才需要人管
          : (explicitSkipRecord
            ? '；按 record:false 未记录（你明确要求不记）'
            : (decision.reason === 'llm'
              ? '；llm 兜底默认不记收件箱（要留痕请加 record:true）'
              : '；**写盘失败，这一条没有落盘**（收件箱可能已满或状态目录不可写）—— 请检查状态目录权限后重试')))
    },
  }))

  // 列出宿主当前可选的 agent 预设（只读）。
  //
  // 为什么是「现查」而不是写死清单（用户 2026-12-04 要求）：
  //   预设会被装、卸、改名。写死的 standard/ptc/minimal/cordis 清单，
  //   过一阵就会变成「列着一个已经不存在的选项」—— 那比不列更糟，
  //   因为照着它填参数的人会得到一个空的或错的会话。
  //
  // 数据来源：宿主的 `agentPresets` 服务（`@deepseek-ai/dsh-agent-preset` 的
  // `agent-preset-registry` 行提供，见 cordis.patch.yml 第 23 行注释）。
  // **拿不到就明说拿不到**，不返回空数组冒充「没有预设」——
  // 那两者对调用方是相反的意思（一个「一个都没有」，一个「我不知道」）。
  // ── 会话创建 ─────────────────────────────────────────────────────────
  //
  // 用户 2026-12-05 指出：工作区里已经有全套 MD 和 GitHub 仓库文件，每个仓库却还要
  // 人工在 GUI 里点一次「新建会话」，再把 id 抄进守配置。这一步应该由插件提供。
  //
  // 宿主能力藏在 worker 执行路径里（workspaceRegistry.create + sessionController.create），
  // 这里把它提成一个**显式工具**，并坚持三条：不猜 API（缺服务就点名）、
  // 不覆盖已有会话、建完必须能解析回来才算成功。
  ctx.tools.register(defineTool({
    name: 'session_create',
    description:
      'Create a session bound to an absolute workdir, so a watcher can be attached to it without clicking "new session" in the GUI. Detects host capability at call time: if workspaceRegistry.create / sessionController.create are unavailable it says exactly which one is missing instead of pretending. Never overwrites an existing sessionId — it reports reused:true and leaves that session untouched. Success means the session can be resolved back to an agent; "created but not resolvable" is reported as a failure, not a success.',
    parameters: {
      repo: { type: 'string', description: "owner/name，用来生成会话 id（也可以自己传 sessionId）。同时是该会话的默认标题。" },
      workdir: { type: 'string', description: '仓库的绝对路径（必填）。相对路径会被宿主按进程 cwd 解析，那不是你写的那个目录，所以直接拒绝。' },
      sessionId: { type: 'string', description: "可选。只允许小写字母 / 数字 / 连字符。不传就由 repo 生成（agent-<repo>）。" },
      preset: { type: 'string', description: "agent 预设 id，默认 standard（能读写、能执行）。Hub 那种只读预设不适合干活。" },
      title: { type: 'string', description: '可选。会话标题，默认用 repo。' },
      format: { type: 'string', description: "'text' (default) or 'json'" },
    },
    async execute({ repo, workdir, sessionId, preset, title, format } = {}) {
      let plan
      try {
        plan = planCreateSession({ repo, workdir, sessionId, preset, title })
      } catch (error) {
        // 入参问题不该让整个 turn 炸掉：当结果返回，理由是给人看的
        const reason = String(error && error.message || error)
        if (format === 'json') return JSON.stringify({ schemaVersion: 1, ok: false, code: 'bad-input', reason })
        return '会话没有创建：' + reason
      }

      const creator = createSessionCreator(ctx)
      const capability = creator.capability()
      if (!capability.ready) {
        // 先报能力，再谈入参 —— 否则用户会去改一个根本不影响结果的参数
        const out = await creator.create(plan)
        const r = interpretCreateResult({ sessionId: plan.sessionId, ...out })
        if (format === 'json') return JSON.stringify({ schemaVersion: 1, ...r })
        return '会话没有创建：' + r.reason
      }

      const out = await creator.create(plan)
      const result = interpretCreateResult({ sessionId: plan.sessionId, ...out })
      const payload = {
        schemaVersion: 1,
        ...result,
        workdir: plan.workdir,
        preset: plan.preset,
        title: plan.title,
        // 下一句该做什么，直接给出来：建会话的目的就是绑守
        next: result.ok ? 'watch_start({ repo, targetSessionId: "' + plan.sessionId + '" })' : undefined,
      }
      if (format === 'json') return JSON.stringify(payload)
      if (!result.ok) return '会话没有创建：' + result.reason
      return (result.reused ? '这个会话本来就在' : '会话已创建')
        + '：' + plan.sessionId
        + '（workdir=' + plan.workdir + '，preset=' + plan.preset + '）'
        + (result.reused ? '，没有覆盖它' : '')
        + '。下一步可以把它绑给守：watch_start({ repo: "' + (plan.repo || plan.title) + '", targetSessionId: "' + plan.sessionId + '" })'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'sat_presets',
    description:
      'List the agent presets this DSH host currently offers (read-only). Use it before choosing a preset for a delegated session — do NOT assume a fixed list, presets can be installed, removed or renamed. Returns {ok, presets} when it can read the registry, or {ok:false, reason} when it cannot; ok:false is NOT the same as an empty list.',
    parameters: {
      format: { type: 'string', description: "'text' (default, human) or 'json' (same data, structured)." },
    },
    async execute(args) {
      const wantJson = args && args.format === 'json'
      // 逐个候选服务名去问：宿主不同版本挂的名字可能不同，
      // 但只要有一个能给出「列表」，就用它。
      const probes = ['agentPresets', 'agentPreset', 'presets', 'presetRegistry']
      const selfPresetSource = 'built-in'
      let rows = null
      let from = null
      // 哪个候选「问了但没在预算内回话」—— 与「没有这个服务」是两件事，回执要能分开说。
      const timedOutProbes = []
      for (const name of probes) {
        const svc = ctx.get(name)
        if (!svc) continue
        // 形状不确定：可能是数组、可能是 {list()}、可能是 Map。
        // 三种都试，试不出来就换下一个候选，不去猜。
        let got = null
        try {
          if (Array.isArray(svc)) {
            got = svc
          } else if (typeof svc.list === 'function' || typeof svc.all === 'function'
            || typeof svc.entries === 'function') {
            // **宿主服务也必须限时**（与 runningSubagents 同一个理由）。
            //
            // 这几个是宿主给的异步接口，我们对它内部耗时没有保证。
            // 以前这里直接 `await svc.list()` —— 宿主不回来，这个工具就永远不返回，
            // 而它背后的 Hub 预设 agent 会一直卡在这一次工具调用上，整个 turn 走不完。
            // 超时后按「这个候选不可用」处理（与下面的 catch 同一个语义），
            // 并把原因记进 timedOutProbes，让回执能说清「不是没有，是问了没答」。
            const call = typeof svc.list === 'function' ? () => svc.list()
              : (typeof svc.all === 'function' ? () => svc.all() : () => svc.entries())
            const probed = await withTimeout(call(), OBSERVE_BUDGET_MS, name)
            if (probed && probed.__timedOut) { timedOutProbes.push(name); got = null }
            else if (probed && probed.error) got = null
            else got = probed ? probed.value : null
          } else if (svc instanceof Map) {
            got = [...svc.values()]
          }
        } catch (error) {
          // 服务在但调用失败：记下原因，继续试下一个候选
          got = null
        }
        if (Array.isArray(got) && got.length > 0) { rows = got; from = name; break }
      }
      // ── 第二来源：patch 文件里的 preset 声明 ──────────────────────────
      //
      // 宿主的 `agentPresets` 之类服务在真实环境一个都没有（2.0.69 实测），
      // 但**预设本来就是声明在 patch 里的** —— 这是可枚举的事实来源：
      //
      //   - id: preset-standard
      //     name: '@deepseek-ai/dsh-agent-preset'
      //     config:
      //       id: standard
      //       name: Standard
      //
      // 关键区分：顶层 `name:` 是**插件包名**，`config.name` 才是**预设显示名**。
      // 搞混了就会把 '@deepseek-ai/dsh-agent-preset' 当成预设名报给用户。
      //
      // 读不到就说读不到，任何一步失败都记进 sources，不假装成功。
      // 仅供测试：关掉 patch 来源，用来验证「全都读不到」时的兜底路径。
      // 对用户没有任何影响（正常使用不会设这个）。
      const noPatch = process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS === '1'
      const patchRows = []
      const patchSources = []
      const candidates = []
      // 自己的 patch（安装后位于插件根目录）
      try {
        const here = dirname(fileURLToPath(import.meta.url))
        candidates.push({ label: 'self', file: join(here, '..', 'cordis.patch.yml') })
      } catch { /* import.meta 不可用时跳过 */ }
      // 宿主 home 的 patch：环境变量优先，其次常见布局
      if (process.env.DSH_HOME) candidates.push({ label: 'home', file: join(process.env.DSH_HOME, 'cordis.patch.yml') })
      candidates.push({ label: 'home', file: join(homedir(), '.dsh', 'cordis.patch.yml') })

      // 极小的 YAML 扫描器，只认 \`- id: preset-*\` + \`config\` 直属层。
      //
      // 双盲核心组 2026-12-04 实测三个缺陷，全部修掉：
      //   ① 块标量（suffix: |）的**正文**里有 \`- id: preset-phantom\` 时，
      //      会被当成真预设报出去 —— 用户照着建会话会得到空会话
      //   ② 行内注释 \`name: Real   # 显示名\` 被当成值的一部分
      //   ③ 块标量样式符 \`|\` / \`>-\` 被当成 description 的值
      const parsePatches = (text) => {
        const rawLines = String(text).split(/\r?\n/)
        // 先剥掉块标量正文：一旦某行以 \`key: |\` 或 \`key: >-\` 之类结尾，
        // 其后所有**更深缩进**的行都属于这个标量的正文，不参与结构解析。
        const structural = []
        let blockIndent = -1
        for (const line of rawLines) {
          const ind = line.length - line.trimStart().length
          if (line.trim() === '') { structural.push(''); continue }
          if (blockIndent >= 0) {
            if (ind > blockIndent) { structural.push(''); continue }
            blockIndent = -1
          }
          // 这一行是否开启一个块标量？（值只由 | 或 > 及其修饰符构成）
          if (/^\s*[A-Za-z_][A-Za-z0-9_-]*:\s*[|>][+-]?\s*(?:#.*)?$/.test(line)) {
            blockIndent = ind
            structural.push('')
            continue
          }
          structural.push(line)
        }

        // 去掉行内注释：只在「不在引号内」且前面有空白时才算注释。
        const stripComment = (val) => {
          let inS = false
          let inD = false
          for (let k = 0; k < val.length; k += 1) {
            const c = val[k]
            if (c === "'" && !inD) inS = !inS
            else if (c === '"' && !inS) inD = !inD
            else if (c === '#' && !inS && !inD && (k === 0 || /\s/.test(val[k - 1]))) {
              return val.slice(0, k).trimEnd()
            }
          }
          return val
        }

        const lines = structural
        const found = []
        for (let i = 0; i < lines.length; i += 1) {
          const m = /^(\s*)-\s*id:\s*preset-([A-Za-z0-9_-]+)\s*$/.exec(lines[i])
          if (!m) continue
          const baseIndent = m[1].length
          const entry = { declId: 'preset-' + m[2] }
          let inConfig = false
          let configIndent = -1
          const ALLOW = new Set(['id', 'name', 'description', 'order'])
          for (let j = i + 1; j < lines.length; j += 1) {
            const line = lines[j]
            if (!line.trim() || line.trim().startsWith('#')) continue
            const ind = line.length - line.trimStart().length
            if (ind <= baseIndent) break
            if (/^\s*config:\s*(?:#.*)?$/.test(line)) { inConfig = true; continue }
            if (!inConfig) continue
            const kv = /^(\s*)([A-Za-z_][A-Za-z0-9_-]*):(.*)$/.exec(line)
            if (!kv) continue
            const keyIndent = kv[1].length
            const key = kv[2]
            if (configIndent < 0) configIndent = keyIndent
            if (keyIndent > configIndent) continue
            if (keyIndent < configIndent) break
            if (!ALLOW.has(key)) break
            const rawVal = stripComment(kv[3].trim()).trim()
            if (!rawVal) continue
            // 块标量样式符不是值（正文已在上面整段剥掉）
            if (/^[|>][+-]?$/.test(rawVal)) continue
            let val = rawVal.replace(/^(['"])([\s\S]*)\1$/, '$2')
            if (!val.startsWith('!!js') && entry[key] === undefined) entry[key] = val
          }
          if (entry.id) found.push(entry)
        }
        return found
      }

      for (const c of (noPatch ? [] : candidates)) {
        try {
          const text = readFileSync(c.file, 'utf8')
          const got = parsePatches(text)
          for (const e of got) {
            // 去重：同一个预设可能被 home 和 self 各声明一次
            if (!patchRows.some((x) => x.id === e.id)) patchRows.push({ ...e, source: 'patch:' + c.label })
          }
          patchSources.push(c.label + ' OK(' + got.length + ')')
        } catch (error) {
          const code = (error && error.code) || 'error'
          patchSources.push(c.label + ' ' + code)
        }
      }

      // **patch 扫到的不是完整列表**（双盲契约组 B1 抓的，我在 2.0.75 引入的缺陷）：
      //
      // 官方内置 bundle 声明的预设（preset-cordis / preset-minimal / preset-ptc 等）
      // 其 patch 在 asar 内，文件系统读不到。所以 patch 来源天然是**有缺口的**。
      //
      // 原来这一档返回 `ok:true` 且没有 partial —— 模型会据此得出「本机只有 2 个预设」
      // 的错误结论，进而漏选。而 README 承诺的是「读得到就列全，读不到会明说」。
      // 只扫到一部分，既不是「列全」也不是「读不到」，必须单独说清楚。
      let partial = false
      if (!rows && patchRows.length > 0) { rows = patchRows; partial = true }

      if (!rows) {
        const reason = '宿主没有暴露可读的预设注册表（试过 ' + probes.join(' / ') + '），patch 里也没找到声明（' + patchSources.join('，') + '）'
          // 「问了没答」和「根本没这个服务」必须分开说 —— 前者可能是宿主卡了，
          // 后者是版本差异，用户该做的动作完全不同。
          + (timedOutProbes.length ? '。注意：' + timedOutProbes.join(' / ') + ' 在 ' + OBSERVE_BUDGET_MS + 'ms 内没有回应（不是不存在，是没答）' : '')
        // 拿不到宿主的完整列表时，**至少把自己确定知道的那个说出来**。
        //
        // 2026-12-04 实测：在真实的 DSH 宿主上这四个候选服务名一个都没有，
        // 也就是说这个工具此前**永远只会回「拿不到」** —— README 却写着
        // 「可以现查本机有哪些预设可选」，名不副实。
        //
        // 改为两级回答：宿主注册表（拿得到就最全）+ 本插件自己声明的预设（一定知道）。
        // 仍然**不编造**其它预设：宿主没交出来的，我们不知道就是不知道。
        const own = [{
          id: 'superagent',
          name: 'SuperAgent',
          description: '本插件自带的预设：只做分派、不执行命令（旧称中控 Hub）',
          source: selfPresetSource,
        }]
        if (wantJson) {
          return JSON.stringify({
            schemaVersion: 1, ok: false, reason,
            // ok:false 表示「这不是完整列表」，presets 里是可以确认的那部分。
            presets: own, partial: true,
          }, null, 2)
        }
        return '拿不到宿主的完整预设列表：' + reason + '\n'
          + '这不代表「一个预设都没有」—— 只代表这个宿主版本没把列表交出来，'
          + '所以除下面这一个之外，其它预设我不敢替你列。\n'
          + '本插件自己带的那一个是确定的：\n'
          + '  - superagent · SuperAgent（只做分派、不执行命令；旧称中控 Hub）\n'
          + '要看全部，请到 GUI 新建会话时的模式选择器里看。'
      }
      // 归一化成 {id, name, description}：不同来源字段名不一致，
      // 缺哪个就留空，绝不编一个看起来合理但实际不存在的值。
      const presets = rows.map((row, index) => {
        const r = row && typeof row === 'object' ? row : {}
        const cfg = r.config && typeof r.config === 'object' ? r.config : r
        const name = String(cfg.name || r.name || '').trim()
        const description = String(cfg.description || r.description || '').trim()
        return {
          id: String(cfg.id || r.id || '').trim() || ('preset-' + index),
          name,
          description,
          // **空字符串要标出来，不能只留空**。
          //
          // 真实情况：`$DSH_HOME/cordis.patch.yml` 里的 `standard` 预设只写了
          // `id / order / plugins`，没写 `config.name` —— 所以它本来就没有显示名。
          // 只返回 `name: ''` 的话，读的人（模型或用户）无法区分三件事：
          //   (a) 这个预设确实叫空名字
          //   (b) 我们解析失败了
          //   (c) 数据里压根没这个字段
          // 主线要求是「拿不到就明确说拿不到，绝不编造」，所以显式给标记。
          hasName: name !== '',
          hasDescription: description !== '',
          // patch 来源逐行不同（self / home），优先用行自己的；
          // 宿主注册表是一整批，用统一 from。
          source: r.source || from,
        }
      })
      // 有预设缺显示名时给一条人能读的说明（不编造，只陈述事实 + 指路）。
      const unnamed = presets.filter((p) => !p.hasName).map((p) => p.id)
      const sources = rows && rows.some((r) => r && r.source) ? null : from
      const usedSources = rows && rows.some((r) => r && r.source)
        ? [...new Set(rows.map((r) => r.source))]
        : (from ? [from] : [])
      if (wantJson) {
        const out = { schemaVersion: 1, ok: true, source: sources, sources: usedSources, presets }
        if (partial) {
          out.partial = true
          out.note = PARTIAL_PRESET_NOTE
        }
        // 缺显示名要说出来，不能让读的人自己去猜 `name: ''` 是哪种情况
        if (unnamed.length) {
          out.unnamed = unnamed
          out.unnamedNote = '这些预设的声明里没有写显示名（config.name）—— 它们的 name 是真的为空，'
            + '不是解析失败。回执里 hasName=false 就是这个意思。'
        }
        return JSON.stringify(out, null, 2)
      }
      const where = [...new Set(presets.map((x) => x.source).filter(Boolean))].join(' + ') || '未知来源'
      const partialNote = partial ? '\n' + PARTIAL_PRESET_NOTE : ''
      const unnamedNote = unnamed.length
        ? '\n注：' + unnamed.join('、') + ' 的声明里没写显示名（config.name），所以 name 为空 —— 这是真的为空，不是读失败。'
        : ''
      return '当前可选预设（来自 ' + where + '，共 ' + presets.length + ' 个）：\n'
        + presets.map((p) => '- ' + p.id + (p.name ? ' · ' + p.name : '') + (p.description ? '\n  ' + p.description : '')).join('\n')
        + partialNote + unnamedNote
    },
  }))

  // 收件箱的查看与清理。**不自动删**：只有人知道那条还需不需要看，
  // 自动清等于把「绝不静默丢弃」变成「悄悄丢掉」。
  ctx.tools.register(defineTool({
    name: 'hub_inbox',
    description:
      'List or clean the unrouted inbox: events that had activity but could not be dispatched. Two cases land here — (a) **no rule matched** (fix: add a rule), and (b) a rule **did** match but its target session is no longer in the host, so it was downgraded to unrouted and recorded (fix: recreate that session, or point the rule at a live one). Each entry carries `why`/`whyText` saying which case it is. Listing is read-only. `clear: true` empties it; `drop` removes specific entries by subject. Entries are **not** removed by you alone: the inbox keeps at most 50, and adding a 51st evicts the oldest (the `hub_route` receipt reports that as `droppedByCap`). `drop` / `clear` are the only explicit removals.',
    parameters: {
      format: { type: 'string', description: "'text' (default, human) or 'json' (same data, structured)." },
      drop: { type: 'array', items: { type: 'string' }, description: '移除这些 subject 对应的条目（**按 subject 匹配**，同一 subject 的不同 reason 会一起清掉）。' },
      clear: { type: 'boolean', description: '清空整个收件箱。' },
      confirm: { type: 'boolean', description: '写操作（drop / clear）必须显式 true。' },
    },
    async execute(args) {
      const list = readUnrouted()
      // drop 必须是数组。传字符串/数字时以前会「看起来传了但什么也没删」，
      // 回执照样返回列表，用户分不清「删了」和「没删」（双盲 A 组 2026-12-04 Low）。
      if (args && args.drop !== undefined && args.drop !== null && !Array.isArray(args.drop)) {
        return toolError(args, 'drop 必须是字符串数组（要删哪些 subject）—— 收到的是 '
          + (typeof args.drop) + '。用法：drop: ["repo:o/r#1"]')
      }
      const dropList = Array.isArray(args && args.drop) ? args.drop : []
      const dropping = Boolean(dropList.length > 0 || (args && args.clear))
      if (dropping) {
        if (!(args && args.confirm === true)) {
          return toolError(args, 'drop / clear 是写操作，需要 confirm: true')
        }
        // 在锁内基于**最新**磁盘状态计算：不用入口的 list 快照，
        // 否则并发写入的事件会被整体替换掉（B 组 Blocker）。
        let removed = 0
        let remaining = 0
        let mergedAfter = null
        try {
          const state = readState()
          mergedAfter = writeState({ ...state }, {
            unroutedMutator: (current) => {
              const next = args.clear ? [] : dropUnrouted(current, dropList)
              removed = current.length - next.length
              remaining = next.length
              return next
            },
          })
        } catch (error) {
          return toolError(args, '清理失败：' + String((error && error.message) || error))
        }
        // **writeState 内部会吞掉写盘异常**，只把失败记进 writeError 并正常返回 ——
        // 所以上面的 catch 永远进不来（双盲核心组实测：chmod 444 之后仍报「已移除 1 条」，
        // 盘上一条没少；用户会在「已清空」的假象下继续用满 50 条上限）。
        if (mergedAfter && mergedAfter.writeError) {
          const msg = String((mergedAfter.writeError && mergedAfter.writeError.message) || '未知错误')
          return toolError(args, '清理失败：' + msg + ' —— 收件箱没有真的清掉，请检查状态目录权限后重试')
        }
        if (args && args.format === 'json') {
          return JSON.stringify({ schemaVersion: 1, removed, remaining }, null, 2)
        }
        return '已移除 ' + removed + ' 条，收件箱剩 ' + remaining + ' 条'
      }
      if (args && args.format === 'json') {
        // decisionStats 是**试跑视图**：不占收件箱名额、不写盘、重启清零（带 since 说明窗口）。
        // 收件箱只装「未路由」的，而用户真正想知道的是「全部流量会被派成什么样」——
        // 那正是他敢不敢开自动派活的依据（取经 HiSeax 的 accept:observe）。
        return JSON.stringify({
          schemaVersion: 1, count: list.length, entries: list,
          decisionStats: hubDecisionStatsSnapshot(),
        }, null, 2)
      }
      const stat = hubDecisionStatsSnapshot()
      const statNote = stat.since
        ? '自 ' + String(stat.since).slice(0, 16).replace('T', ' ') + ' 起：已派 '
          + stat.routedTotal + ' 条（' + (stat.routed.slice(0, 3).map((r) => r.sessionId + ' ' + r.count).join('、') || '无')
          + '），未路由 ' + stat.unrouted + ' 条'
        : '还没有判定记录'
      if (list.length === 0) return '收件箱是空的：没有「有动静但没命中规则」的事件。' + String.fromCharCode(10) + statNote
      return '收件箱 ' + list.length + ' 条（最近 10 条）；' + statNote + String.fromCharCode(10)
        + list.slice(-10).map((row) => {
          const at = String(row.at || '').slice(0, 16).replace('T', ' ')
          const seen = Number(row.seenCount) > 1 ? ' ×' + row.seenCount : ''
          return '- ' + String(row.subject || '（无 subject）') + ' [' + String(row.reason || '?') + ']' + at + seen
        }).join(String.fromCharCode(10))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'watch_doctor',
    description:
      'Self-check the watchers: gh login, repo access, ack label existence, isolation workdir. Prints a checklist. It does not change any watcher config, but it does write one temporary probe file inside the isolation workdir (and deletes it immediately) to prove the directory is writable.',
    parameters: {
      repo: { type: 'string', description: 'only check this owner/name; default = every watcher' },
      format: { type: 'string', description: "'text' (default) or 'json'." },
    },
    async execute(args) {
      const lines = []
      // 未挂守扫描的结构化结果（`format=json` 时挂到根上）。默认 null = 没跑/被跳过。
      let repoScan = null
      // 第 7 段「未挂守扫描」：只在**没有指定 repo** 时跑（指定 repo 是单仓排障，
      // 扫全账号与它无关，还会让一次排障变慢）。
      //
      // 三条约束：**只读**（只发 GET / GraphQL query，绝不挂守）、**批量**（GraphQL 别名
      // 一次 50 个仓库 → 58 个仓库只花 2 次调用）、**降级**（任何失败只影响这一段，
      // 整条诊断照常出结果）。外层 try 是最后一道：连构造请求抛异常也不许冒泡。
      //
      // 返回 `{ payload, lines }` 而不是直接改写上面的 `lines` —— 因为它在 execute 一开始
      // 就**并行启动**（见下面的 kickoff），而输出顺序要求它排在最后。
      const scanSegment = async (allWatchers) => {
        if (args.repo !== undefined && args.repo !== null && String(args.repo).trim() !== '') {
          return { payload: null, lines: [] }
        }
        let scanResult = null
        try {
          // 生产走 run('gh', …)；测试经 repoScanExecOverride 换成纯函数桩（离线可复现）
          const exec = typeof repoScanExecOverride === 'function'
            ? repoScanExecOverride
            : (argv, options = {}) => run('gh', argv, {
              input: options.input, timeoutMs: REPO_SCAN_TIMEOUT_MS, env: ghEnv(),
            })
          scanResult = await runRepoScan({ exec, watchers: summarizeWatched(allWatchers) })
        } catch (error) {
          scanResult = { reason: '内部错误：' + String((error && error.message) || error).slice(0, 80) }
        }
        return { payload: repoScanPayload(scanResult), lines: formatRepoScanLines(scanResult) }
      }
      // 宿主版本档位（取经 dsh-chief 6.1）。它按宿主版本给三档兼容状态
      // （完整可用 / 走适配层 / 提示升级），我们只在 package.json 声明了
      // `engines.dsh` 范围、**运行时从不检查** —— 宿主升到范围外时没有任何提示。
      //
      // 但必须诚实：**运行时具体版本号我读不到**。官方实现几乎都在 asar 内，
      // `profileContext` 我能确认的字段只有 `startedBundles`，没有证据表明它有 version。
      // 所以：能拿到就报版本与是否在范围内；拿不到就明说「读不到」。
      // **绝不编一个版本号出来。**
      {
        const declared = '>=0.2.2-rc.1 <0.3.0-0'
        let pc = null
        try { pc = ctx && typeof ctx.get === 'function' ? ctx.get('profileContext') : null } catch { pc = null }
        // 只认明确是版本号的字段名；没有就当没有，不去猜别的键
        const raw = pc && typeof pc === 'object'
          ? (pc.version || pc.dshVersion || (pc.package && pc.package.version) || '')
          : ''
        const version = typeof raw === 'string' ? raw.trim() : ''
        if (!version) {
          lines.push('宿主版本：运行时读不到（本插件声明兼容 ' + declared + '）')
        } else {
          // **按声明的范围判，不是「次版本号是不是 0.2」** —— 双盲核心组 2026-12-04 实测：
          // 原来的 /^0\.2\./ 对低于下界的 0.2.0 / 0.2.1 / 0.2.2-rc.0 都说「在范围内」，
          // 对带前导 v 的合法版本 v0.2.2 反而说「超出范围」—— 两个方向都错。
          //
          // 兼容 semver 的 rc 语义：0.2.2-rc.1 < 0.2.2，所以 0.2.2-rc.0 低于下界。
          const parseVer = (v) => {
            // 末尾必须锚 $ —— 原来没有，于是 0.2.2.1、0.2.2.x 都能匹配到前缀 0.2.2 并被当成合法版本。
            const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v).trim())
            if (!m) return null
            return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] || null }
          }
          const cmpVer = (a, b) => {
            if (a.major !== b.major) return a.major - b.major
            if (a.minor !== b.minor) return a.minor - b.minor
            if (a.patch !== b.patch) return a.patch - b.patch
            // 有预发布标记的 < 同版本正式版
            if (a.pre && !b.pre) return -1
            if (!a.pre && b.pre) return 1
            if (a.pre && b.pre) return a.pre < b.pre ? -1 : (a.pre > b.pre ? 1 : 0)
            return 0
          }
          const v = parseVer(version)
          const lo = parseVer('0.2.2-rc.1')
          const hi = parseVer('0.3.0-0')
          // 解析不出来就明说不知道，不猜「大概没问题」
          const inRange = v && lo && hi ? (cmpVer(v, lo) >= 0 && cmpVer(v, hi) < 0) : null
          const verdict = inRange === null
            ? '（**无法解析版本号**，本插件声明兼容 ' + declared + ' —— 请自行确认）'
            : (inRange
              ? '（在声明范围 ' + declared + ' 内）'
              : '（**超出声明范围 ' + declared + '** —— 行为可能异常，请到插件市场确认兼容性）')
          lines.push('宿主版本：' + version + verdict)
        }
      }
      const state = readState()
      const diskBootAt = state.server && state.server.startedAt ? Date.parse(state.server.startedAt) : NaN
      const bootAt = Math.max(Number.isFinite(diskBootAt) ? diskBootAt : 0, Number(PROCESS_STARTED_AT) || 0)
      const processBornAt = bootProbeOverride() || (Number(PROCESS_STARTED_AT) || 0)
      const all = Object.values(state.watchers || {})
      const wanted = args.repo ? all.filter((w) => w && w.repo === String(args.repo)) : all
      // 未挂守扫描**立刻并行启动**：它要打 2~4 次网络往返（几秒），而下面这段自检
      // 还要逐条 `gh api` 查每个守的仓库/标签。串行做等于把两边的时间加起来；
      // 并行不改变任何请求、不改变结果，只省掉等待 —— 没有代价。
      // （真机实测：整条 watch_doctor 从 28s 降到与本地自检同量级。）
      const scanPending = scanSegment(all)

      // -3. 凭证失效：不会自愈，必须人去登录
      {
        const needAuth = wanted.filter((w) => w.needsReauth === true)
        if (needAuth.length > 0) {
          lines.push('FAIL 凭证失效（' + needAuth.length + ' 条守）：跑 gh auth login 重新登录，'
            + '在此之前这些守只会一直失败 —— 它不会自己恢复')
        }
      }
      // -2. 状态来源：从备份或损坏里恢复过，客户有权知道（否则他会纳闷「我的守怎么少了一条」）
      if (stateSource === 'backup') {
        // 措辞必须与行为一致（双盲 A 组 2026-12-04 High）：
        // 从备份恢复会丢掉「最后一次写入」的那条 —— 因为 .bak 是**上一个**版本。
        // 用户看到「我的守少了一条」时，这里要能直接解释，而不是让他自己猜。
        lines.push('WARN 状态文件坏过一次，已从备份恢复 —— **最后一次写入的那条可能丢了**'
          + '（备份是上一个版本）。坏掉的原文件留在 .corrupt-* 里，可人工检查')
      } else if (stateSource === 'corrupt') {
        lines.push('FAIL 状态文件和备份都读不了 —— 已从空状态开始，原文件留在 .corrupt-*；请重新添加守')
      }
      // -1. 版本一致性：文件换了但没重启时，服务端仍然跑老代码（客户端热重载会掩盖这件事）
      const installed = installedVersion()
      if (installed && installed !== SERVER_VERSION) {
        lines.push(`WARN 代码已更新但未生效：磁盘 ${installed} / 正在运行 ${SERVER_VERSION} —— 需要重启宿主（不是重装）`)
      } else if (installed) {
        lines.push(`OK 版本一致：${SERVER_VERSION}`)
      }

      // 0. 挂载状态：面板/HTTP 靠路由，路由注册失败时工具仍然可用 —— 这种「半死」状态
      //    光看工具是发现不了的（2026-11-02 真机踩过：duplicate exact route 让六条接口全灭）
      if (state.server) {
        const routeCount = Number(state.server.routes)
        const hasRouteCount = state.server.routes !== undefined && state.server.routes !== null && state.server.routes !== ''
          && Number.isInteger(routeCount) && routeCount >= 0
        const mounted = hasRouteCount ? routeCount : null
        const failed = Array.isArray(state.server.failed) ? state.server.failed : []
        if (state.server.error) {
          lines.push(`FAIL 面板接口挂载：${state.server.error}（工具仍可用，但面板会空白；重载一次即可）`)
        } else if (failed.length > 0) {
          // routes 是成功的 disposer 数，failed 是实际注册失败数；总数来自这次挂载，不写死。
          const total = mounted === null ? null : mounted + failed.length
          lines.push(total === null
            ? `WARN 面板接口部分失败（成功/总数未知）：${failed.join('；')}`
            : `WARN 面板接口部分失败（${mounted}/${total} 成功）：${failed.join('；')}`)
        } else if (mounted === null) {
          lines.push('WARN 面板接口挂载：路由数未知（旧版本没有记录 routes）')
        } else {
          lines.push(`OK   面板接口挂载：${mounted} 条，无失败`)
        }
      } else {
        lines.push('WARN 还没有挂载记录（刚装上或从未加载过路由）')
      }

      // 1. gh 是否登录（只有 GitHub 守才需要它；全 Gitee / 全 GitLab 的客户看到 FAIL 是假故障）
      const hasGithub = all.some((w) => w && isGithub(w))
      if (!hasGithub) {
        lines.push('INFO 没有 GitHub 守：跳过 gh 登录检查（Gitee / GitLab 走令牌，见下面每条守的检查）')
      } else {
        const auth = await run('gh', ['auth', 'status'], { env: ghEnv() })
        const authed = auth.code === 0
        lines.push(`${authed ? 'OK  ' : 'FAIL'} gh 登录：${auth.code === 0 ? '正常' : redact([auth.stderr, auth.stdout].join(' ')).slice(0, 120)}`)
      }

      if (wanted.length === 0) {
        lines.push('INFO 当前没有任何 watcher —— 先 watch_start 或到面板加一条')
        // 一条守都没有时这段最关键：正是「全都漏了」的情形
        {
          const segment = await scanPending
          repoScan = segment.payload
          for (const line of segment.lines) lines.push(line)
        }
        if (args && args.format === 'json') {
          const checks = lines.map((line) => {
            const m = /^(OK|WARN|FAIL|INFO)\s*(.*)$/.exec(line)
            return { status: m ? m[1].toLowerCase() : 'info', text: (m ? m[2] : line).trim() }
          })
          return JSON.stringify({ schemaVersion: 1, checks, repoScan }, null, 2)
        }
        return lines.join('\n')
      }

      for (const entry of wanted) {
        const entryIsGitee = isGitee(entry)
        const entryIsGitlab = isGitlab(entry)
        // 2. 仓库可访问（Gitee / GitLab 走 REST，不走 gh）
        if (entryIsGitlab) {
          const host = gitlabHostOf(entry)
          const token = gitlabTokenFor(host)
          const repoRes = await gitlabProject({ host, project: entry.repo, token })
          if (repoRes.ok) {
            lines.push('OK   gitlab:' + host + '/' + entry.repo + ' 可访问')
          } else {
            const status = Number(repoRes.status) || 0
            const why = status === 401 || status === 403 ? 'GitLab 令牌无效或没权限（在设置 → 凭证里填这台实例的令牌）'
              : status === 404 ? 'GitLab 项目不存在，或 token 看不到这个私有项目（自建实例还要确认 host 写对了）'
                : '连不上 GitLab（' + String(repoRes.error || '').slice(0, 80) + '）'
            lines.push('FAIL gitlab:' + host + '/' + entry.repo + ' 不可访问：' + why)
          }
          if (!token) lines.push('WARN 这台 GitLab 没配令牌：公开项目能读，私有项目读不到，也打不了 ack 标签')
          lines.push('INFO GitLab 没有 ETag 条件请求，所以这条守每轮都会真的读一次列表（注意额度）')
        } else if (entryIsGitee) {
          const token = String(readSecrets().giteeToken || '')
          const repoRes = await giteeRepo({ repo: entry.repo, token })
          if (repoRes.ok) {
            lines.push('OK   gitee:' + entry.repo + ' 可访问')
          } else {
            const status = Number(repoRes.status) || 0
            const why = status === 401 || status === 403 ? 'Gitee token 无效或没权限（在设置里填私人令牌）'
              : status === 404 ? 'Gitee 仓库不存在，或 token 看不到这个私有仓库'
                : '连不上 Gitee（' + String(repoRes.error || '').slice(0, 80) + '）'
            lines.push('FAIL gitee:' + entry.repo + ' 不可访问：' + why)
          }
          if (!token) lines.push('WARN 没有配置 Gitee token：公开仓库能读，私有仓库读不到，也打不了 ack 标签')
          lines.push('INFO Gitee 没有 ETag 条件请求，所以这条守每轮都会真的读一次列表（注意额度）')
        } else {
          const repoRes = await run('gh', ['api', `repos/${entry.repo}`, '--jq', '.full_name'], { env: ghEnv() })
          if (repoRes.code === 0) {
            lines.push(`OK   ${entry.repo} 可访问：${repoRes.stdout.trim()}`)
          } else {
            // 仓库改名/转移在 GH 上是 301，客户看到的却只是「一直没动静」
            const why = classifyGhError([repoRes.stderr, repoRes.stdout].join(' '))
            lines.push(`FAIL ${entry.repo} 不可访问：${why.hint}`)
          }

          // 2b. gh 账号配置目录：设了但目录不可读 / 没登录时，客户看到的只是「一直失败」
          {
          const dir = readSecrets().ghConfigDir
          if (!dir) {
            lines.push('OK   gh 账号：使用宿主当前登录的账号（未绑定独立配置目录）')
          } else if (!existsSync(dir)) {
            lines.push('FAIL gh 账号：绑定的配置目录不存在（检查设置里的路径）')
          } else if (!existsSync(join(dir, 'hosts.yml'))) {
            lines.push('FAIL gh 账号：配置目录里没有 hosts.yml（该目录还没登录过：先在那个目录下跑 gh auth login）')
          } else {
            lines.push('OK   gh 账号：已绑定独立配置目录（hosts.yml 存在）')
          }
          }
        }
        // 3. ack 标签是否存在（三家都要看：Gitee 不会自动建标签，更要说清楚）
        const label = entry.ackLabel || defaultAckLabel(entry.provider, brand.defaultAckLabels)
        if (entryIsGitlab) {
          // GitLab 的标签也由 watch_ack 按需创建，但「建不出来」（权限不足）要先看得出来。
          const labRes = await gitlabLabels({ host: gitlabHostOf(entry), project: entry.repo, token: restTokenFor(entry) })
          if (!labRes.ok) {
            const status = Number(labRes.status) || 0
            lines.push(`WARN ack 标签「${label}」：查不到（HTTP ${status || '?'}）——`
              + (status === 401 || status === 403 ? 'GitLab 令牌无效或没权限' : '连不上 GitLab，稍后再试'))
          } else if (gitlabHasLabel(labRes.data, label)) {
            lines.push(`OK   ack 标签「${label}」：已存在`)
          } else {
            lines.push(`WARN ack 标签「${label}」：不存在 —— 第一次 watch_ack 会自动建（建不出来时看它的报错）`)
          }
        } else if (entryIsGitee) {
          // Gitee 的标签必须先存在（watch_ack 会先查再建，但建不出来时要能看出是哪一步）——
          // 以前这里只写一句规则，等于没检查。现在真的去查一次。
          const labRes = await giteeLabels({ repo: entry.repo, token: String(readSecrets().giteeToken || '') })
          if (!labRes.ok) {
            const status = Number(labRes.status) || 0
            lines.push(`WARN ack 标签「${label}」：查不到（HTTP ${status || '?'}）——`
              + (status === 401 || status === 403 ? 'Gitee token 无效或没权限' : '连不上 Gitee，稍后再试'))
          } else if (giteeHasLabel(labRes.data, label)) {
            lines.push(`OK   ack 标签「${label}」：已存在`)
          } else {
            lines.push(`WARN ack 标签「${label}」：不存在 —— 第一次 watch_ack 会自动建（建不出来时看它的报错）`)
          }
        } else {
          const labRes = await run('gh', ['api', `repos/${entry.repo}/labels/${encodeURIComponent(label)}`, '--jq', '.name'], { env: ghEnv() })
          lines.push(`${labRes.code === 0 ? 'OK  ' : 'WARN'} ack 标签「${label}」：${labRes.code === 0 ? '已存在' : '不存在（首次 watch_ack 会自动创建）'}`)
        }

        // 4. 隔离工作目录
        if (entry.isolated) {
          const wd = entry.workdir
          if (!wd) lines.push('WARN 隔离开着但没有 workdir，会在宿主 cwd 里建 worktree')
          else if (!existsSync(wd)) lines.push(`FAIL 隔离工作目录不存在：${wd}`)
          else {
            const gitRes = await run('git', ['-C', wd, 'rev-parse', '--is-inside-work-tree'], { timeoutMs: 15000 })
            lines.push(`${gitRes.code === 0 ? 'OK  ' : 'FAIL'} 隔离工作目录 ${wd}：${gitRes.code === 0 ? '是 git 仓库' : '不是 git 仓库'}`)
            // 目录在但不可写时，第一次唤醒建 worktree 就会失败（真机上更常见的是权限/磁盘）
            // 审核 T32：这里确实会**写一个探针文件**（再立刻删）。
            // 以前描述写「Read-only」，客户和模型都以为它完全不碰磁盘 —— 已改成如实描述。
            const probe = join(wd, '.dsh-doctor-probe')
            try {
              writeFileSync(probe, String(Date.now()))
              rmSync(probe, { force: true })
              lines.push(`OK   隔离工作目录可写（写过一个临时探针并已删除）`)
            } catch (error) {
              lines.push(`FAIL 隔离工作目录不可写：${wd}（${String((error && error.code) || error).slice(0, 40)}）`)
            }
          }
        }

        // 5. 轮询停滞：定时器丢了或进程被挂起时，面板上一切「正常」，其实早就不看了
        if (isEnabled(entry) && entry.lastPoll) {
          const intervalMs = (Number(entry.intervalSec) || 60) * 1000
          const staleMs = Math.max(intervalMs * 3, 5 * 60 * 1000)
          const age = Date.now() - Date.parse(entry.lastPoll)
          const startedAt = bootProbeOverride() || (Number.isFinite(bootAt) && bootAt > 0 ? bootAt : NaN)
          const uptimeMs = Number.isFinite(startedAt) ? Date.now() - startedAt : Infinity
          const lastPollAt = Date.parse(entry.lastPoll)
          const beforeBoot = Number.isFinite(processBornAt) && processBornAt > 0
            && Number.isFinite(lastPollAt) && lastPollAt < processBornAt
          if (beforeBoot && uptimeMs > staleMs) {
            lines.push(`WARN ${entry.repo} 重启后还没轮询过（进程已启动 ${Math.round(uptimeMs / 60000)} 分钟，上次轮询在启动前 ${Math.round(age / 60000)} 分钟）—— 启动挂载可能失败，重启宿主或点「立即」重建轮询`)
          } else if (Number.isFinite(age) && age > staleMs && uptimeMs > staleMs) {
            lines.push(`WARN ${entry.repo} 已经 ${Math.round(age / 60000)} 分钟没轮询过（预期每 ${Math.round(intervalMs / 1000)} 秒）—— 定时器可能丢了`)
          } else if (Number.isFinite(age) && age > staleMs) {
            lines.push(`INFO ${entry.repo} 上次轮询是 ${Math.round(age / 60000)} 分钟前，但进程才启动 ${Math.round(uptimeMs / 60000)} 分钟 —— 刚重启，等下一轮即可`)
          }
          // 连续失败很多次时间隔已被拉长（retry budget）：要解释清楚，别让人以为又卡住了
          if (Number(entry.consecutiveFailures) >= 6) {
            lines.push(`INFO ${entry.repo} 已连续失败 ${entry.consecutiveFailures} 次，重试间隔已放慢到最多每 ${RETRY_SLOW_CAP_MINUTES / 60} 小时一次`)
          }
        }

        // 6. 最近一次状态
        // 审核 M4：lastError 里可能原样带着 Gitee 返回的请求/令牌 —— 工具结果会进模型上下文，先脱敏
        const last = entry.lastError ? `错误：${redact(entry.lastError)}` : entry.lastDeferred ? `等待：${redact(entry.lastDeferred)}` : '正常'
        lines.push(`INFO ${isEnabled(entry) ? '运行中' : '已暂停'} · 上次轮询 ${entry.lastPoll || '无'} · ${last}`)
      }

      // 7. 未挂守扫描（**只读**，追加在最后）
      //
      // 补的缺口：仓库**没挂守**时，那里的新 PR/issue 会静默漏掉，Hub 完全不知道。
      // 真机：用户问「有新的 pr 和 issue，怎么没接进来？」—— 那个仓库从来没挂过守。
      //
      // 函数体见 execute 开头的 scanSegment（零守与有守两条路径共用一份实现）。
      // 放在最后的原因：既有消费方按 prefix 解析 checks[]，新段落追加在尾部不会打乱它们。
      {
        const segment = await scanPending
        repoScan = segment.payload
        for (const line of segment.lines) lines.push(line)
        // 扫描只查 GitHub（gh repo list）：有 GitLab 守时要说清楚，否则客户会以为
        // 「没报出来 = 那些 GitLab 项目都挂好守了」。
        if (visibleGitlabCount(all) > 0) {
          lines.push('INFO 未挂守扫描只覆盖 GitHub：GitLab 项目要逐个 gitlab:host/group/project 手动确认')
        }
      }

      // format=json 时从同一份文本行解析出结构 —— 单一来源，不会出现两套逻辑走偏
      if (args && args.format === 'json') {
        const checks = lines.map((line) => {
          const m = /^(OK|WARN|FAIL|INFO)\s*(.*)$/.exec(line)
          return { status: m ? m[1].toLowerCase() : 'info', text: (m ? m[2] : line).trim() }
        })
        // `repoScan` 是**新增字段**（可选）：checks[] 仍是主口径，结构化消费方
        // 不想解析中文文案时可以直接读它。指定 repo 时不出这一段（跳过 = null）。
        return JSON.stringify({ schemaVersion: 1, checks, repoScan }, null, 2)
      }
      return lines.join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'github',
    description: 'Call the GitHub REST API. The credential stays inside the plugin — it is never returned, and every result is redacted. Write methods require confirm: true.',
    parameters: {
      method: { type: 'string', description: 'HTTP method, default GET.' },
      path: { type: 'string', required: true, description: 'API path after https://api.github.com/, e.g. repos/o/r/issues.' },
      body: { type: 'string', description: 'JSON body for write methods.' },
      confirm: { type: 'boolean', description: 'Must be true for POST/PATCH/PUT/DELETE.' },
    },
    async execute(args) {
      const method = String(args.method || 'GET').toUpperCase()
      if (String(args.path || '').trim().startsWith('-')) {
        return '[error: path must be a GitHub API path, not a flag]'
      }
      if (!['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) {
        return `[error: unsupported method ${method}]`
      }
      const write = ['GET', 'HEAD'].indexOf(method) === -1
      if (write && args.confirm !== true) {
        return `[error: ${method} requires confirm: true — this plugin never writes to GitHub without an explicit flag]`
      }
      const request = githubApiRequest(method, args.path, args.body)
      const res = await run('gh', request.argv, {
        input: request.input, env: ghEnv(),
      })
      const text = redact([res.stdout, res.stderr].filter(Boolean).join(String.fromCharCode(10)).trim())
      // 失败要带「下一步」：只贴 gh 的原始报错，调用方还得自己猜
      return formatGhCall({ code: res.code, text, classify: classifyGhError })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'repo_here',
    description: 'Report the GitHub repository of the current working directory (owner/name, default branch, visibility). Read-only.',
    parameters: {},
    async execute() {
      const res = await run('gh', ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef,visibility,url'], { cwd: process.cwd(), env: ghEnv() })
      const text = redact([res.stdout, res.stderr].filter(Boolean).join(String.fromCharCode(10)).trim())
      // 与 github 工具同一套：失败带分类与下一步，而不是只贴原始 stderr
      return formatGhCall({ code: res.code, text, classify: classifyGhError })
    },
  }))

  // ── PR 响应监控：三个工具 ────────────────────────────────────────────────
  // 与 issue 守完全独立：id 一律带 `pr:` 前缀，`kind: 'pr'` 让调度器分流，
  // 这样同一个仓库的两条守（issue 一条、PR 一条）不会互相覆盖。
  ctx.tools.register(defineTool({
    name: 'watch_pr_start',
    description: 'Watch a repository\'s open pull requests and wake THIS session when they change: a new discussion comment, a new review (approve / request changes, with the inline-comment count), or a new commit pushed by someone other than you. Read-only: it never posts comments, labels or reviews — answering the review is the session\'s job. Works with GitHub (owner/name) and Gitee (prefix with gitee:). GitLab merge-request review is **not supported yet** — watch GitLab issues with watch_start instead. Idempotent per (repo, session). Default interval 300 s, minimum 30 s.',
    parameters: {
      repo: { type: 'string', required: true, description: 'owner/name (GitHub) 或 gitee:owner/name（Gitee）；多个用空格或逗号分隔。GitLab（gitlab:host/group/proj）暂不支持 MR 评审监控。' },
      targetSessionId: { type: 'string', description: TARGET_SESSION_DESC },
      intervalSec: { type: 'number', description: 'Polling interval in seconds, clamped to 30-3600, default 300.' },
      audit: { type: 'boolean', description: 'Append "审计: 开启" to the wake message so the session self-reviews before replying (default false).' },
      adversarialAudit: { type: 'boolean', description: 'Stronger form of audit: self-review adversarially before replying (default false).' },
      auditMode: { type: 'string', description: "How the audit runs: 'inline' (in-session) or 'subagent' (default)." },
      observe: { type: 'boolean', description: 'Observe only: record what WOULD be woken, never wake (and never advance the watermark).' },
      activeHours: { type: 'string', description: 'Wake only inside these windows, e.g. "09:00-12:00,14:00-23:00" (comma/semicolon-separated; supports overnight).' },
      goal: { type: 'string', description: 'Optional per-watcher goal appended to the wake message.' },
      maxWakesPerHour: { type: 'number', description: 'Max wakes per hour for this watcher, clamped to 1-60, default 6.' },
      sessionMaxWakes: { type: 'number', description: 'Max wakes per hour for the whole session (across watchers), clamped to 1-60, default 12.' },
      format: { type: 'string', description: "'text' (default) or 'json'." },
    },
    async execute(args) {
      const toolAgents = agentsService(ctx)
      const agent = toolAgents && typeof toolAgents.currentInitiator === 'function' ? toolAgents.currentInitiator() : undefined
      if (!(agent && agent.id)) return toolError(args, 'no live session — watch_pr_start must be called from a session turn')
      // Hub 分派：不传 targetSessionId 时 target === 自己，行为与旧版逐字段相同。
      const resolved = resolveSessionTarget(ctx, args)
      if (resolved.error) return toolError(args, resolved.error)
      const sessionId = resolved.target
      // #80：会话不在内存但磁盘上还在 ⇒ 已按磁盘证据放行。这一步**必须让人看见**：
      // 静默放行会让用户以为「会话一直好好的」，下次真出问题时又无从下手。
      const revivedNote = resolved.revived
        ? REVIVED_SESSION_NOTE
        : null

      // 审计模式是**对外契约的一部分**（写进唤醒消息末尾），非法值宁可当场拒，别静默退回默认
      const auditMode = args.auditMode === undefined ? 'subagent' : String(args.auditMode)
      if (auditMode !== 'inline' && auditMode !== 'subagent') {
        return toolError(args, 'auditMode 只支持 inline / subagent（收到 ' + JSON.stringify(String(args.auditMode)) + '）')
      }

      if (!String(args.repo || '').trim()) return toolError(args, 'repo is required（owner/name 或 gitee:owner/name）')
      const specs = String(args.repo).split(/[,\s]+/).map((item) => item.trim()).filter(Boolean)
        .map((item) => ({ item, spec: parseRepoSpecForUser(item) }))
      const bad = specs.filter(({ spec }) => !spec.ok).map(({ item }) => item)
      if (bad.length > 0) return toolError(args, REPO_SPEC_ERROR + bad.join(', '))
      // GitLab 的 MR 评审监控是 phase 2。**必须当场拒绝**：静默按 GitHub 建一条，
      // 会让客户以为「GitLab 的 MR 也在看」，实际每轮 404。
      const gitlabSpecs = specs.filter(({ spec }) => spec.provider === 'gitlab').map(({ item }) => item)
      if (gitlabSpecs.length > 0) {
        return toolError(args, 'GitLab 的 MR 评审监控暂未支持（本轮只有 issue 守）：' + gitlabSpecs.join(', ')
          + ' —— 用 watch_start 看 GitLab 的 issue，或换 GitHub/Gitee 的 PR 守')
      }
      // HikLink 是会话消息源，没有 PR 这个概念。不拒绝的话会建出一条 `pr:hiklink:…`，
      // 每轮去调 GitHub 的 PR 接口 —— 又一条「建好了但永远 404」的死守。
      const hiklinkSpecs = specs.filter(({ spec }) => spec.provider === 'hiklink').map(({ item }) => item)
      if (hiklinkSpecs.length > 0) {
        return toolError(args, 'HikLink 是会话消息源，没有 PR 可评审：' + hiklinkSpecs.join(', ')
          + ' —— 用 watch_start 看这个会话的新消息')
      }

      // 上限**先判**：逐条判时第 2 个仓库超限，第 1 个已经写进状态并起了定时器 ——
      // 客户看到「报错但守还在跑」。这里把「本轮要新建几条」一次性算清再进循环。
      {
        const snapshot = readState()
        const newCount = specs.filter(({ spec }) => {
          const p = spec.provider === 'gitee' ? 'gitee' : 'github'
          const key = 'pr:' + (p === 'gitee' ? 'gitee:' : '') + `${spec.repo}#${sessionId}`
          return !(snapshot.watchers && snapshot.watchers[key])
        }).length
        // 上限只数**还在跑的**：watch_pr_stop 只是置 enabled=false，数全部会变成死结
        const mine = Object.values(snapshot.watchers || {}).filter((w) => w && w.sessionId === sessionId && w.enabled !== false)
        if (newCount > 0 && mine.length + newCount > MAX_WATCHERS_PER_SESSION) {
          return toolError(args, '一条会话最多同时挂 ' + MAX_WATCHERS_PER_SESSION + ' 条在跑的守（现在 ' + mine.length + ' 条，本次要新建 ' + newCount + ' 条）—— 先 watch_pr_stop 停掉不用的')
        }
        // 与 watch_start 同一个全局上限。
        // 这段以前被**错放在上面那个 if 块内部**（少一个闭合括号），
        // 而上面的分支必然 return —— 于是它是死代码，实测能堆到 401 条。
        const totalPr = Object.keys(snapshot.watchers || {}).length
        if (totalPr >= MAX_WATCHERS_TOTAL) {
          return toolError(args, '全局最多 ' + MAX_WATCHERS_TOTAL + ' 条守（现在 ' + totalPr + ' 条）—— 先停掉不用的再建新的')
        }
      }

      const applied = []
      for (const { spec } of specs) {
        const provider = spec.provider === 'gitee' ? 'gitee' : 'github'
        const id = 'pr:' + (provider === 'gitee' ? 'gitee:' : '') + `${spec.repo}#${sessionId}`
        const state = readState()
        const existing = state.watchers && state.watchers[id]
        // 归属校验（与 issue 路径、HTTP 路径同口径）：非接收方且非建守人 ⇒ 拒绝改。
        if (existing && !canManageWatcher(existing, resolved.owner)) {
          return toolError(args, '这条 PR 守属于 ' + existing.sessionId + '（建守人 ' + (existing.ownerSessionId || existing.sessionId)
            + '），本会话无权修改。')
        }
        const entry = existing || {
          id,
          repo: spec.repo,
          provider,
          sessionId,
          kind: 'pr',
          intervalSec: 300,
          seenComments: {},
          enabled: true,
          audit: false,
          adversarialAudit: false,
          auditMode: 'subagent',
          observe: false,
          goal: null,
          createdAt: new Date().toISOString(),
        }
        // ownerSessionId 只在**真正分派**时写（target !== owner）：sessionId 是接收方，
        // 不记建守人就会出现 Hub 建完改不了/停不了。零配置路径不传 targetSessionId 时
        // owner 恒等于 sessionId，再写一个冗余字段会让"状态文件逐字段不变"变成假承诺。
        if (resolved.routed && !entry.ownerSessionId) entry.ownerSessionId = resolved.owner
        // 老状态文件里可能没有 kind / seenComments（或被人手改成 null）：开始守之前补齐
        entry.kind = 'pr'
        if (!entry.seenComments || typeof entry.seenComments !== 'object' || Array.isArray(entry.seenComments)) entry.seenComments = {}
        entry.intervalSec = typeof args.intervalSec === 'number' && args.intervalSec > 0
          ? Math.max(30, Math.min(3600, Math.round(args.intervalSec)))
          : (Number(entry.intervalSec) || 60)
        if (typeof args.observe === 'boolean') entry.observe = args.observe
        if (typeof args.audit === 'boolean') entry.audit = args.audit
        if (typeof args.adversarialAudit === 'boolean') entry.adversarialAudit = args.adversarialAudit
        // 重跑（同一个 repo 再 watch_pr_start 一次）不传 auditMode 时保留原值：
        // 无条件赋值等于「改个 intervalSec 就把审计方式打回 subagent」，客户看不出为什么。
        if (args.auditMode !== undefined) entry.auditMode = auditMode
        if (typeof args.maxWakesPerHour === 'number' && Number.isFinite(args.maxWakesPerHour)) {
          entry.maxWakesPerHour = Math.max(1, Math.min(60, Math.round(args.maxWakesPerHour)))
        }
        if (typeof args.sessionMaxWakes === 'number' && Number.isFinite(args.sessionMaxWakes)) {
          entry.sessionMaxWakes = Math.max(1, Math.min(60, Math.round(args.sessionMaxWakes)))
        }
        if (typeof args.goal === 'string') entry.goal = args.goal.slice(0, 500)
        if (typeof args.activeHours === 'string') {
          const hoursCheck = validateActiveHours(args.activeHours)
          if (!hoursCheck.ok) return toolError(args, 'activeHours ' + hoursCheck.reason)
          entry.activeHours = hoursCheck.normalized || null
        }
        entry.enabled = true
        state.watchers = state.watchers || {}
        state.watchers[id] = migrateV1Watermark(entry)
        // 与 watch_start 同口径：写盘失败就不能报成功，也不能启动定时器。
        // 双盲 A 组 2026-12-04 实测：同一故障下 watch_start 正确报 ok:false，
        // 而 watch_pr_start 仍回 ok:true —— 两个工具口径相反。
        const savedPrStart = writeState(state, { revive: [id] })
        if (savedPrStart && savedPrStart.writeError) {
          return toolError(args, 'PR 守没有建成：状态写盘失败（'
            + String((savedPrStart.writeError && savedPrStart.writeError.message) || '未知错误')
            + '）—— 这条守**没有**保存，也不会开始轮询。请检查状态目录权限后重试。')
        }
        stopWatcher(id)
        startWatcher(state.watchers[id])
        const flags = []
        if (entry.observe === true) flags.push(OBSERVE_FLAG_TEXT)
        // 两项都要能出现：以前是 else if，两项都开时「审计」那行永远看不到
        //（2026-11-13 真实唤醒实测：客户两个都开了，消息里只剩「对抗性审计」）。
        if (entry.audit === true) flags.push('审计=' + entry.auditMode)
        if (entry.adversarialAudit === true) flags.push('对抗性审计=' + entry.auditMode)
        if (entry.activeHours) flags.push('activeHours=' + entry.activeHours)
        if (entry.goal) flags.push('goal=' + JSON.stringify(entry.goal.slice(0, 40)))
        applied.push({ id, repo: spec.repo, provider, entry, existing, flags })
      }

      if (args && args.format === 'json') {
        const first = applied[0]
        const payload = {
          schemaVersion: 1,
          ok: true,
          repo: first.repo,
          provider: first.provider,
          sessionId,
          id: first.id,
          kind: 'pr',
          intervalSec: first.entry.intervalSec,
          seenComments: first.entry.seenComments,
          updated: Boolean(first.existing),
          audit: first.entry.audit === true,
          adversarialAudit: first.entry.adversarialAudit === true,
          auditMode: first.entry.auditMode,
          observe: first.entry.observe === true,
          activeHours: first.entry.activeHours || null,
          flags: first.flags,
          repos: applied.map((item) => ({ repo: item.repo, provider: item.provider, id: item.id, updated: Boolean(item.existing) })),
        }
        if (revivedNote) payload.sessionNote = revivedNote
        return JSON.stringify(payload, null, 2)
      }
      const prLines = applied.map((item) => `watching PR ${item.repo} → session ${sessionId} every ${item.entry.intervalSec}s`
        + (item.flags.length ? ' [' + item.flags.join(' ') + ']' : '')
        + (item.existing ? ' (updated existing watcher)' : ''))
      if (revivedNote) prLines.push('NOTE ' + revivedNote)
      return prLines.join(String.fromCharCode(10))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'watch_pr_status',
    description: 'Report PR watchers: which pull requests are tracked, how far the **comment** watermark has advanced (`seenComments`), and whether a wake is deferred. Use format=json for machine-readable output. Read-only. Note: review / head-commit cursors are tracked internally but **not exposed** in this receipt — use watch_pr_ack to advance the comment watermark.',
    parameters: {
      format: { type: 'string', description: "'text' (default, human) or 'json' (same data, structured)." },
    },
    async execute(args) {
      const state = readState()
      const wsAgents = agentsService(ctx)
      const wsAgent = wsAgents && typeof wsAgents.currentInitiator === 'function' ? wsAgents.currentInitiator() : undefined
      const wsSessionId = (wsAgent && wsAgent.id) || undefined
      // 探测目标会话状态：能拿到「在跑」就把回执报成 delivered-working，
      // 让面板能区分「它在干活」与「它在等你」。拿不到就返回空，不猜。
      const wsProbe = (sid) => {
        try {
          const a = wsAgents && typeof wsAgents.get === 'function' ? wsAgents.get(sid) : null
          return a && a.status ? String(a.status) : ''
        } catch { return '' }
      }
      const view = prStatusView(state.watchers || {}, wsSessionId, wsProbe)
      if (args && args.format === 'json') return JSON.stringify(view, null, 2)
      if (view.watchers.length === 0) return '(no PR watchers)'
      const lines = view.watchers.map((w) => {
        const parts = [repoSpecOf(w), '→', w.sessionId, '| 每 ' + w.intervalSec + 's', '| 跟 ' + w.tracked + ' 个 PR']
        if (w.observe) parts.push('| 仅观察')
        if (!w.enabled) parts.push('| 已暂停')
        if (w.audit) parts.push('| 审计=' + w.auditMode)
        if (w.adversarialAudit) parts.push('| 对抗性审计=' + w.auditMode)
        return parts.join(' ')
      })
      // 只有需要你注意的才追加原因：十条守各带一行 lastPoll 就是十行长日志
      for (const w of view.watchers) {
        if (w.lastError) lines.push('WARN ' + w.repo + '：' + w.lastError)
        else if (w.deferReason && w.deferReason !== 'unchanged') lines.push('INFO ' + w.repo + '：' + (w.lastDeferred || w.deferReason))
      }
      return lines.join(String.fromCharCode(10))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'watch_pr_stop',
    description: 'Stop watching a repository\'s pull requests for this session. Default pauses it (state kept); delete:true removes it and leaves a tombstone. Does not touch issue watchers.',
    parameters: {
      repo: { type: 'string', required: true, description: 'owner/name (GitHub) or gitee:owner/name (Gitee); GitLab has no PR watcher (use watch_stop for issue watchers).' },
      delete: { type: 'boolean', description: 'Delete the watcher and persist a tombstone instead of only pausing it (default false).' },
      format: { type: 'string', description: "'text' (default) or 'json'." },
    },
    async execute(args) {
      const toolAgents = agentsService(ctx)
      const agent = toolAgents && typeof toolAgents.currentInitiator === 'function' ? toolAgents.currentInitiator() : undefined
      const sessionId = agent && agent.id
      if (!sessionId) return toolError(args, 'no live session — watch_pr_stop must be called from a session turn')
      const state = readState()
      const rawRepo = String(args.repo || '')
      // 与 watch_pr_start 同口径：先过 parseRepoSpec 归一，`gitee:` 前缀带不带、
      // `gitee.com/o/r` 这种 URL 都要能 stop 到 start 建的守 —— 否则 URL 建的守永远停不掉。
      const parsedSpec = parseRepoSpecForUser(rawRepo)
      if (parsedSpec && parsedSpec.ok && parsedSpec.provider === 'gitlab') {
        return toolError(args, 'GitLab 没有 PR 守可停（本轮只有 issue 守）：用 watch_stop 停 GitLab 的 issue 守')
      }
      const repo = parsedSpec && parsedSpec.ok ? parsedSpec.repo : rawRepo
      const provider = parsedSpec && parsedSpec.ok ? parsedSpec.provider : (rawRepo.startsWith('gitee:') ? 'gitee' : 'github')
      const candidates = [
        'pr:' + (provider === 'gitee' ? 'gitee:' : '') + `${repo}#${sessionId}`,
        // 模型常把 watch_pr_status 里的 repo 字段原样回传，带不带 gitee: 前缀都认
        'pr:' + (provider === 'gitee' ? '' : 'gitee:') + `${repo}#${sessionId}`,
      ]
      // 分派建的守：id 里的 sessionId 是接收方，建守人按自己的 id 找不到 ——
      // 按 ownerSessionId 兜一次，否则 Hub 建完就停不掉自己建的守。
      const ownedPr = state.watchers
        ? Object.values(state.watchers).find((w) => w && w.kind === 'pr' && w.repo === repo
            && (w.provider || 'github') === provider && w.ownerSessionId === sessionId)
        : undefined
      // 顺序很重要：**先按 id 直查**（本会话自己的守），只有全落空才用 owner 兜底。
      // 反过来会让「同一 Hub 对同一 repo 既自守又派发」时停错 —— 实测会停掉派给别人的那条，
      // 而自己的还在跑，且工具描述写的是"for the current session"。
      const id = candidates.find((key) => state.watchers && state.watchers[key])
        || (ownedPr && ownedPr.id) || candidates[0]
      if (!state.watchers || !state.watchers[id]) {
        const message = 'no PR watcher for ' + rawRepo + '（试过 ' + candidates.join(' / ') + '）'
        return (args && args.format === 'json') ? JSON.stringify({ schemaVersion: 1, ok: false, id, error: message }) : '[error: ' + message + ']'
      }
      // 先停再抹状态：正在收尾的 tick 可能把刚删的守写回来
      stopWatcher(id)
      if (args.delete === true) {
        delete state.watchers[id]
        state.deleted = { ...(state.deleted || {}), [id]: new Date().toISOString() }
        // 写盘失败不能报「已删除」—— 双盲 A 组 2026-12-04 实测：chmod 444 后回 `deleted`，
        // 而盘上 id 还在、deleted 为 null。用户以为删了，实际守还在跑、还会继续唤醒。
        const savedDel = writeState(state)
        if (savedDel && savedDel.writeError) {
          return toolError(args, '删除没有生效：状态写盘失败（'
            + String((savedDel.writeError && savedDel.writeError.message) || '未知错误')
            + WRITE_FAIL_DELETE_HINT)
        }
        if (args && args.format === 'json') return JSON.stringify({ schemaVersion: 1, ok: true, id, repo: args.repo, deleted: true })
        return `deleted ${id}（deleted:true）`
      }
      state.watchers[id].enabled = false
      // 同理：暂停也要确认真的落盘了，否则「stopped」是假的。
      const savedStop = writeState(state)
      if (savedStop && savedStop.writeError) {
        return toolError(args, '暂停没有生效：状态写盘失败（'
          + String((savedStop.writeError && savedStop.writeError.message) || '未知错误')
          + WRITE_FAIL_PAUSE_HINT)
      }
      if (args && args.format === 'json') return JSON.stringify({ schemaVersion: 1, ok: true, id, repo: args.repo })
      return `stopped ${id}`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'watch_pr_ack',
    description: '把某个 PR 的评论水位推到指定评论 id（不传 commentId 就推到当前最新一条），用于「这条评论我看过了，别再叫我」。只动本会话在该仓库的 PR 守；只前进不回退。',
    parameters: {
      repo: { type: 'string', description: 'owner/name 或 gitee:owner/name；省略时要求本会话只有一条 PR 守，否则报错让你指定。' },
      pr: { type: 'number', required: true, description: 'PR 号。' },
      commentId: { type: 'number', description: '推到这条评论的 id（含）；省略 = 推到当前最新一条（会现查一次 API）。' },
      format: { type: 'string', description: "'text' (default) or 'json'." },
    },
    async execute(args) {
      const toolAgents = agentsService(ctx)
      const agent = toolAgents && typeof toolAgents.currentInitiator === 'function' ? toolAgents.currentInitiator() : undefined
      const sessionId = agent && agent.id
      if (!sessionId) return toolError(args, 'no live session — watch_pr_ack must be called from a session turn')
      const prNumber = Number(args.pr)
      if (!Number.isFinite(prNumber) || prNumber <= 0) return toolError(args, 'pr 必须是正整数')
      const state = readState()
      const watchers = Object.values(state.watchers || {}).filter((w) => w && w.kind === 'pr' && w.sessionId === sessionId)
      if (watchers.length === 0) return toolError(args, '本会话没有 PR 守（先 watch_pr_start 建一条）')
      let entry
      if (args.repo) {
        const rawRepo = String(args.repo)
        const parsedSpec = parseRepoSpecForUser(rawRepo)
        const repo = parsedSpec && parsedSpec.ok ? parsedSpec.repo : rawRepo
        const provider = parsedSpec && parsedSpec.ok ? parsedSpec.provider : (rawRepo.startsWith('gitee:') ? 'gitee' : 'github')
        entry = watchers.find((w) => w.repo === repo && (w.provider || 'github') === provider)
        if (!entry) return toolError(args, '本会话没有监控 ' + rawRepo + ' 的 PR 守')
      } else if (watchers.length === 1) {
        entry = watchers[0]
      } else {
        return toolError(args, '本会话有 ' + watchers.length + ' 条 PR 守，请用 repo 指定：' + watchers.map((w) => w.repo).join(', '))
      }
      const number = String(prNumber)
      let targetId
      if (args.commentId !== undefined && args.commentId !== null && args.commentId !== '') {
        targetId = Number(args.commentId)
        if (!Number.isSafeInteger(targetId) || targetId <= 0) return toolError(args, 'commentId 必须是正整数')
      } else {
        const token = String((readSecrets() && readSecrets().giteeToken) || '')
        const fetched = await fetchLatestPrCommentId(entry.repo, prNumber, entry.provider || 'github', token)
        if (!fetched.ok) return toolError(args, '拿最新评论失败：' + fetched.error)
        if (fetched.id === null) return toolError(args, '这个 PR 还没有评论（没什么可 ack 的）')
        targetId = fetched.id
      }
      // 重新读一次：上面可能 await 过网络，期间守可能被 watch_pr_stop 删掉
      const live = readState()
      const liveEntry = live.watchers && live.watchers[entry.id]
      if (!liveEntry) return toolError(args, '守已经不存在了（可能被 watch_pr_stop 删掉）')
      if (!liveEntry.seenComments || typeof liveEntry.seenComments !== 'object' || Array.isArray(liveEntry.seenComments)) liveEntry.seenComments = {}
      const before = Object.prototype.hasOwnProperty.call(liveEntry.seenComments, number) ? liveEntry.seenComments[number] : null
      if (liveEntry) {
        const key = `pr:${prNumber}/comment`
        const row = liveEntry.obs && liveEntry.obs[key]
        const seen = prSeenState(liveEntry, row, number)
        if (targetId >= seen.commentId) {
          // 只推**评论**通道：review / head sha 保持原值。把整个 cursor 换成一个评论 id
          // 会让「还没看的 review」和「新 commit」被一起吞掉 —— 这个工具说的是
          // 「这条评论我看过了」，不是「这个 PR 我看过了」。
          applyV2(liveEntry, handleV2(liveEntry, key, prCursor({
            commentId: targetId,
            reviewId: seen.reviewId,
            headOid: seen.headOid,
          }), {
            round: liveEntry.round + 1, at: new Date().toISOString(),
          }))
        }
      }
      syncPrCommentsProjection(liveEntry)
      const after = liveEntry.seenComments[number]
      const moved = before === null || Number(after) > Number(before)
      // **必须检查写盘结果**：`moved` 是从内存对象算出来的，写盘失败时它仍会是 true，
      // 用户据此认为评论已结清，而盘上水位没变 —— 下一轮会再叫醒一次。
      // 双盲 A 组 2026-12-04 实测：chmod 444 后回 `ok:true / moved:true`，盘上水位仍是 null。
      const savedAck = writeState(live)
      if (savedAck && savedAck.writeError) {
        return toolError(args, 'PR 评论水位没有推进：状态写盘失败（'
          + String((savedAck.writeError && savedAck.writeError.message) || '未知错误')
          + '）—— 这条 PR 会在下一轮**再叫醒一次**，请检查状态目录权限后重试。')
      }
      if (args.format === 'json') {
        return JSON.stringify({
          schemaVersion: 1,
          ok: true,
          id: liveEntry.id,
          repo: liveEntry.repo,
          provider: liveEntry.provider || 'github',
          pr: prNumber,
          before,
          seenCommentId: after,
          moved,
        })
      }
      return 'PR #' + prNumber + ' 评论水位 → ' + after + (before === null ? '（原为空）' : '（原 ' + before + '）')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'watch_start',
    description: 'Watch a repository and wake THIS session when its issues or pull requests change. Works with GitHub (owner/name), Gitee (prefix with gitee:, e.g. gitee:owner/name; a gitee.com URL also works) and GitLab including self-hosted instances (gitlab:host/group/project, e.g. gitlab:gitlab.example.com/team/app; a GitLab project URL also works). GitLab watches issues only — merge-request review is not supported yet. HikLink chats are watched with `hiklink:<chatNo>` and wake on **new messages in that chat** (no issues/PRs, no labels; an ack with a note sends that note as a message). Pass several repos in one call separated by spaces or commas to create several watchers at once. Idempotent per (repo, session). Default interval 60 s, minimum 30 s (HikLink is rate-limited: 60 s or more recommended).',
    parameters: {
      repo: { type: 'string', description: 'owner/name (GitHub)、gitee:owner/name（Gitee）、gitlab:host/group/project（GitLab，自建实例写自己的 host；只守 issue）、hiklink:123456（HikLink 会话，按新消息唤醒）；多个用空格或逗号分隔。Omit to infer from the current working directory.' },
      targetSessionId: { type: 'string', description: TARGET_SESSION_DESC },
      intervalSec: { type: 'number', description: 'Polling interval in seconds, clamped to 30-3600, default 60. HikLink is rate-limited to a few requests per minute — use 60 or more there.' },
      labels: { type: 'array', items: { type: 'string' }, description: 'Only handle items carrying one of these labels (whitelist).' },
      ignoreLabels: { type: 'array', items: { type: 'string' }, description: 'Skip items carrying any of these labels.' },
      onlyAssigned: { type: 'boolean', description: 'Only handle items assigned to someone (or to `assignee`).' },
      onlyNewComments: { type: 'boolean', description: '只看新评论：push、改标签等非评论更新不唤醒；GitHub/Gitee 的 discussion 与 PR review comments 都计入。priority.comments 仍只影响排序，不改变过滤。' },
      assignee: { type: 'string', description: 'With onlyAssigned: require this login.' },
      allowAuthors: { type: 'array', items: { type: 'string' }, description: '只要这些人提的（GitHub 登录名，可带 @）。空 = 谁都算。用来挡掉别人随手提的 issue。' },
      trustedBots: { type: 'array', items: { type: 'string' }, description: '这些机器人即使 skipBots 开着也放行，比如 dependabot[bot]。空 = 所有机器人都跳过（旧行为）。只解「机器人」这一条，不能绕过草稿/已关闭/标签过滤。' },
      observe: { type: 'boolean', description: 'Observe only: record what WOULD be woken, never wake.' },
      includeSelf: { type: 'boolean', description: 'HikLink only: also wake on messages sent by your own account (default false; file-helper chats already default to true). Leave it off in group chats — your own ack replies would wake you again.' },
      isolated: { type: 'boolean', description: 'Run each wake in a throwaway git worktree.' },
      executionMode: { type: 'string', description: "'inline' wakes this session (default); 'worker' creates one persistent worker session per Ticket." },
      workdir: { type: 'string', description: 'Repository used for isolation worktrees (absolute path).' },
      activeHours: { type: 'string', description: 'Wake only inside these windows, e.g. "09:00-12:00,14:00-23:00" (comma/semicolon-separated; supports overnight).' },
      resume: { type: 'boolean', description: 'Only when the watcher is paused: resume it (default true). Pass false to change config while keeping it paused.' },
      format: { type: 'string', description: "'text' (default) or 'json'." },
      batchLimit: { type: 'number', description: 'Max items listed per wake (1-20, default 5).' },
      maxWakesPerHour: { type: 'number', description: 'Max wakes per hour per watcher (1-60, default 6).' },
      sessionMaxWakes: { type: 'number', description: 'Max wakes per hour for the whole session, summed across watchers (1-60, default 12).' },
      isolateKeepDays: { type: 'number', description: 'With isolated: remove isolation worktrees older than this many days (1-30, default 3).' },
      maxIsolated: { type: 'number', description: 'With isolated: keep at most this many worktrees, oldest removed first (1-50, default 5).' },
      goal: { type: 'string', description: 'Optional per-watcher goal appended to the wake message.' },
      ackLabel: { type: 'string', description: 'Label used as the handled marker (default ' + brand.defaultAckLabels.github + ' on GitHub / ' + brand.defaultAckLabels.gitee + ' on Gitee / ' + brand.defaultAckLabels.gitlab + ' on GitLab). Two sessions watching the same repo share it unless each sets its own.' },
      priority: { type: 'object', description: 'Priority switches; only explicitly supplied keys are changed. Boolean keys: reopened, comments, labels, unassigned, stale. Defaults: reopened/comments/labels=true; unassigned/stale=false. comments 只调整唤醒批内排序，不代表只看评论（过滤请用 onlyNewComments）。additionalProperties are unrestricted.' },
    },
    async execute(args) {
      const toolAgents = agentsService(ctx)
      const agent = toolAgents && typeof toolAgents.currentInitiator === 'function' ? toolAgents.currentInitiator() : undefined
      if (!(agent && agent.id)) return toolError(args, 'no live session — watch_start must be called from a session turn')
      // Hub 分派：不传 targetSessionId 时 target === 自己，行为与旧版逐字段相同。
      const resolved = resolveSessionTarget(ctx, args)
      if (resolved.error) return toolError(args, resolved.error)
      const sessionId = resolved.target
      // 与 watch_pr_start 同口径：#80 的「按磁盘证据放行」必须可见，不许静默。
      const revivedNote = resolved.revived
        ? REVIVED_SESSION_NOTE
        : null

      let repo = args.repo
      if (!repo) {
        const res = await run('gh', ['repo', 'view', '--json', 'nameWithOwner'], { cwd: process.cwd(), env: ghEnv() })
        try { repo = JSON.parse(res.stdout).nameWithOwner } catch { return `[error: cannot infer repo]\n${redact(res.stderr)}` }
      }

      // 一次可以加多个仓库：客户三个仓库不用点三次（逗号/空格/换行都认）
      // 同一个写法解析器给面板和工具共用：`gitee:owner/name` / gitee.com URL 都要能认，
      // 否则工具建出来的守没有 provider，Gitee 仓库会被当 GitHub 轮询，每轮 404。
      const parsedSpecs = String(repo).split(/[,\s]+/).map((item) => item.trim()).filter(Boolean).map((item) => ({ item, spec: parseRepoSpecForUser(item) }))
      const bad = parsedSpecs.filter(({ spec }) => !spec.ok).map(({ item }) => item)
      if (bad.length > 0) {
        // 审核 T33 M4：以前坏值里可能混进 `undefined`（推断失败时），客户看到「这些不对：undefined」。
        const shown = bad.map((v) => (v === undefined || v === null || String(v).trim() === '' ? '（空）' : String(v))).join(', ')
        return toolError(args, REPO_SPEC_ERROR + shown)
      }
      if (parsedSpecs.length === 0) return toolError(args, '至少给一个仓库（owner/name）')
      const repoList = parsedSpecs.map(({ item, spec }) => ({
        repo: spec.repo,
        provider: spec.provider,
        // GitLab 的条目必须带上实例 host：同名 group/project 在两台实例上是两个仓库。
        host: spec.provider === 'gitlab' ? String(spec.host || GITLAB_DEFAULT_HOST) : '',
        label: item,
      }))
      const applyOne = async ({ repo, provider, host }) => {
      const id = watcherIdFor({ provider, host, repo, sessionId, kind: 'issue' })
      const state = readState()
      const existing = state.watchers && state.watchers[id]
      // 归属校验：既不是这条守的接收方、也不是建守人 ⇒ 不许改（与 HTTP 路径同口径）。
      // 缺这一步的后果已实测：第三个会话能把别人守的 intervalSec 从 60 改成 600。
      if (existing && !canManageWatcher(existing, resolved.owner)) {
        return toolError(args, '这条守属于 ' + existing.sessionId + '（建守人 ' + (existing.ownerSessionId || existing.sessionId)
          + '），本会话无权修改。要改请在拥有它的会话里操作，或用另一个 repo。')
      }
      const entry = existing || {
        id, repo, provider, sessionId,
        ...(provider === 'gitlab' ? { host: String(host || GITLAB_DEFAULT_HOST) } : {}),
        executionMode: 'inline',
        intervalSec: 60,
        cooldownMs: DEFAULT_COOLDOWN_MS,
        ackLabel: defaultAckLabel(provider, brand.defaultAckLabels),
        priority: { ...DEFAULT_TOOL_PRIORITY },
        cursor: null,
        seen: {},
        lastReported: {},
        enabled: true,
        createdAt: new Date().toISOString(),
      }
      // 同 PR 守：只在真正分派时写 ownerSessionId，零配置路径不写冗余字段。
      if (resolved.routed && !entry.ownerSessionId) entry.ownerSessionId = resolved.owner
      // 编辑已有守时 host 跟随 repo 写法：先写 `gitlab:a/x` 再写 `gitlab:b/x`
      // 若不清掉旧 host，会留下一条 host 与 repo 对不上的守（网关指到别的实例）。
      if (provider === 'gitlab') entry.host = String(host || GITLAB_DEFAULT_HOST)
      else delete entry.host
      if (typeof args.intervalSec === 'number' && args.intervalSec > 0) {
        // 之前只判断 >0，能把 5 秒存进状态文件（调度时会按 30 秒跑，但状态与实际不一致）
        entry.intervalSec = Math.max(30, Math.min(3600, Math.round(args.intervalSec)))
      }
      const patch = {}
      if (args.labels !== undefined) patch.labels = args.labels
      if (args.ignoreLabels !== undefined) patch.ignoreLabels = args.ignoreLabels
      if (args.onlyAssigned !== undefined) patch.onlyAssigned = args.onlyAssigned
      if (args.onlyNewComments !== undefined) patch.onlyNewComments = args.onlyNewComments
      if (args.assignee !== undefined) patch.assignee = args.assignee
      // 谁提的才算：参考官方原型的 Policy（谁来派活）。空数组 = 谁都算。
      if (args.allowAuthors !== undefined) patch.allowAuthors = args.allowAuthors
      // 可信机器人：**这一行 2.0.65 漏了**。当时补了 mergeFilters、参数表、/state 投影，
      // 唯独没补这里 —— 参数表收下了，patch 里没有，用户传了等于没传。
      // 双盲 A 组端到端实测抓到的：落盘 trustedBots = undefined，dependabot 仍被拦。
      if (args.trustedBots !== undefined) patch.trustedBots = args.trustedBots
      if (Object.keys(patch).length > 0) entry.filters = mergeFilters(entry.filters, patch)
      if (typeof args.goal === 'string') entry.goal = args.goal.slice(0, 500)
      if (typeof args.observe === 'boolean') entry.observe = args.observe
      if (typeof args.includeSelf === 'boolean') entry.includeSelf = args.includeSelf
      if (typeof args.isolated === 'boolean') entry.isolated = args.isolated
      if (args.executionMode !== undefined) {
        if (!['inline', 'worker'].includes(String(args.executionMode))) return toolError(args, 'executionMode must be inline or worker')
        entry.executionMode = String(args.executionMode)
      }
      // 与 HTTP 创建路径同口径：隔离开着但没给目录，就明确兜底到宿主 cwd。
      // 否则面板创建不告警、工具创建却被 doctor 警告，同一个配置两种结果。
      if (entry.isolated && !entry.workdir) entry.workdir = process.cwd()
      if (typeof args.workdir === 'string' && args.workdir.trim()) {
        const workdir = args.workdir.trim()
        if (!isAbsolute(workdir)) return toolError(args, 'workdir must be an absolute path')
        if (!existsSync(workdir)) return toolError(args, 'workdir does not exist: ' + workdir)
        entry.workdir = workdir
      }
      // 审核 T32：以前格式写错（`9-23`）会**静默变成全天有效**，回执照样打 [activeHours=9-23]。
      // 现在先校验，不合法就拒绝并说清正确格式 —— 宁可当场报错，也不要「以为设了其实没设」。
      if (typeof args.activeHours === 'string') {
        const hoursCheck = validateActiveHours(args.activeHours)
        if (!hoursCheck.ok) return toolError(args, 'activeHours ' + hoursCheck.reason)
        entry.activeHours = hoursCheck.normalized || null
      }
      if (typeof args.batchLimit === 'number') entry.batchLimit = Math.max(1, Math.min(20, Math.round(args.batchLimit)))
      if (typeof args.maxWakesPerHour === 'number') entry.maxWakesPerHour = Math.max(1, Math.min(60, Math.round(args.maxWakesPerHour)))
      // 面板能改的三项，工具也要能改 —— 否则被问"把隔离区最多留 3 个"时 agent 无从下手
      if (typeof args.sessionMaxWakes === 'number') entry.sessionMaxWakes = Math.max(1, Math.min(60, Math.round(args.sessionMaxWakes)))
      if (typeof args.isolateKeepDays === 'number') entry.isolateKeepDays = Math.max(1, Math.min(30, Math.round(args.isolateKeepDays)))
      if (typeof args.maxIsolated === 'number') entry.maxIsolated = Math.max(1, Math.min(50, Math.round(args.maxIsolated)))
      if (typeof args.ackLabel === 'string' && args.ackLabel.trim()) entry.ackLabel = args.ackLabel.trim().slice(0, 60)
      // 工具入口与面板一样可以调五个优先级键，但部分更新不能把已有开关重置。
      if (args.priority && typeof args.priority === 'object' && !Array.isArray(args.priority)) {
        const current = entry.priority && typeof entry.priority === 'object' && !Array.isArray(entry.priority) ? entry.priority : {}
        const next = { ...DEFAULT_TOOL_PRIORITY, ...current }
        for (const key of ['reopened', 'comments', 'labels', 'unassigned', 'stale']) {
          if (Object.hasOwn(args.priority, key) && typeof args.priority[key] === 'boolean') next[key] = args.priority[key]
        }
        entry.priority = next
      }
      // 审核 T40 W12：`watch_start` 的语义是「开始看」，但**静默恢复**一条暂停的守是意外行为。
      // 保留恢复语义（幂等），但两件事必须做到：
      // ① 如果调用方显式传了 resume:false，就保持原暂停状态（只改配置）；
      // ② 回执里必须说明「这条之前是暂停的，这次恢复了」—— 不许静默。
      const wasPaused = existing && existing.enabled === false
      const keepPaused = args.resume === false && wasPaused
      entry.enabled = !keepPaused
      state.watchers = state.watchers || {}
      // 双盲 A 组 2026-12-04 Medium：原来是 `if (!existing)`，于是**恢复一条暂停的守**
      // 完全跳过上限检查（实测 20→21 能过）。恢复同样会新起一个定时器。
      if (!existing || wasPaused) {
        // 审核 T32 M3：以前数**全部**守（含已停用的），于是报错让用户「先 watch_stop」，
        // 而 watch_stop 只是置 enabled=false —— 数完还是 20，同一句报错原样再来，成了死结。
        // 上限的本意是「同时轮询的定时器别太多」，所以只数**还在跑的**。
        const mine = Object.values(state.watchers).filter((w) => w && w.sessionId === sessionId && w.enabled !== false)
        if (mine.length >= MAX_WATCHERS_PER_SESSION) {
          return toolError(args, '一条会话最多同时挂 ' + MAX_WATCHERS_PER_SESSION + ' 条在跑的守（现在 ' + mine.length + ' 条）—— 先 watch_stop 停掉不用的，或把多个仓库合成一条规则')
        }
      }
      // 与 HTTP 创建路径同口径：**新建**才做添加前体检，编辑不重复打网络。
      // 只警告不阻止：仓库不存在/只读/归档要在创建时就说，而不是等下一次轮询。
      let warnings = []
      if (!existing) {
        const pre = await precheckRepo(repo, provider, host)
        warnings = pre.warnings || []
        if (pre.access) entry.repoAccess = pre.access
        // HikLink：把「当前最大序号」落成基线（用户要的是「从现在起看」，不是把历史全投一遍）。
        if (pre.hiklinkChatName) entry.chatName = pre.hiklinkChatName
        if (Number.isFinite(Number(pre.hiklinkMaxId)) && entry.hiklinkLastSeq === undefined) {
          entry.hiklinkLastSeq = Number(pre.hiklinkMaxId)
        }
      }
      // ── 共用工作目录告警（只告警，不阻止）────────────────────────────
      //
      // 两条守指向同一个 workdir、但唤醒的目标会话不同时，两个会话会**同时改同一个目录** ——
      // 文件互相覆盖、构建产物打架，而且事后很难看出是这里造成的。
      // 取经自 OpenHands：「conversations using the same host workspace still share those files;
      // choose separate directories or worktrees to avoid conflicting edits」——
      // 官方明说这件事要提醒用户，我们自己也有过嵌套 worktree 的真实事故。
      //
      // 为什么只告警不阻止：同目录复用是合法用法（顺序派活、共享依赖缓存），拦住会挡掉正常场景。
      // 代价核算：只多一行 WARN，且只在真有冲突时出现 —— 没人为此付出任何东西。
      if (entry.workdir) {
        const norm = (p) => String(p).replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
        const mineWd = norm(entry.workdir)
        const clashes = Object.values(state.watchers || {}).filter((w) => {
          if (!w || w.id === id || !w.workdir) return false
          if (w.enabled === false) return false
          if (w.sessionId === sessionId) return false // 同一会话里串行执行，不算冲突
          return norm(w.workdir) === mineWd
        })
        if (clashes.length) {
          const names = clashes.slice(0, 3).map((w) => w.repo + ' → ' + w.sessionId).join('、')
          warnings.push('这个 workdir 已有一条守在用，而且唤醒的是**另一个**会话（' + names
            + '）—— 两个会话会同时改同一个目录，文件可能互相覆盖。'
            + '要并行就各用各的目录，或给其中一条加 isolated:true 让它单独建 worktree')
        }
      }
      state.watchers[id] = migrateV1Watermark(entry)
      // 显式 start 同 repo/session 表示要重建；只解除这个 id 的墓碑，不影响其他已删守。
      //
      // **必须检查写盘结果**。`writeState` 的契约是「写失败静默吞掉，只把失败记进 writeError
      // 并正常返回」，调用方不看就等于假成功。双盲 A 组 2026-12-04 实测：
      // chmod 444 之后本工具回 `ok:true / watching acme/new`，而盘上 watchers 仍是 []。
      // 用户以为守建好了，实际一条都没有，后续 watch_status 只会说「没守」，不会说「你刚才那条没写进去」。
      // 同一次会话里 hub_inbox 是对的（它查了 writeError）—— 同一类缺陷，只是没覆盖到这里。
      // ── 并发下的上限复核（只针对「这次新增」）────────────────────────
      //
      // 上面那次检查读的是**进入本工具时**的快照，属于 check-then-act：
      // N 个调用各自读到「还没满」，然后一起写进去。
      // 双盲 A 组 2026-12-04 实测：同进程 Promise.all 8 次 → 27 条；
      // 100 进程 → 100 条；屏障同步 6 进程 → 25 条。全都突破 20 的上限。
      //
      // 这里在写盘前**重读一次**盘上状态。仍然不是原子的（真正的原子性要靠
      // writeState 的锁内复核），但能把「同一瞬间 N 个调用都看到 19 条」这个
      // 最常见的情形挡住：重读时先写进去的那些已经可见。
      //
      // **只判新增**：如果盘上本来就超了（历史数据、迁移、测试桩塞的 50 条），
      // 不允许通过这里变成「永远无法写回」—— 那会让「删几条」这种修复也失败。
      //
      // **恢复暂停的守也要计入**（双盲 A 组 2026-12-04 Medium）：
      // 原来这里写的是 `if (!wasPaused)`，于是「暂停 5 条 → 再建 20 条 → 恢复」
      // 能突破 20 条上限（实测 20→21）。恢复同样会**新起一个定时器**，
      // 上限的本意「同时轮询的定时器别太多」对恢复一模一样成立。
      //
      // 判断口径改成「这次调用之后，这个会话会不会多出一条在跑的守」：
      //   - 新建            → 一定多一条
      //   - 恢复暂停的守    → 也多一条（直接从 false 变 true）
      //   - 编辑一条本来在跑的守 → 不多（alreadyThere && !wasPaused）
      {
        const willBeRunning = entry.enabled !== false
        const becomesNewlyRunning = willBeRunning && (!existing || existing.enabled === false)
        if (becomesNewlyRunning) {
          const fresh = readState()
          const freshMine = Object.values(fresh.watchers || {})
            .filter((w) => w && w.sessionId === sessionId && w.enabled !== false)
          // 盘上已经有这条且它现在是停用 → 恢复；盘上没有 → 新建。两者都要判。
          const alreadyRunningOnDisk = Boolean(fresh.watchers && fresh.watchers[id] && fresh.watchers[id].enabled !== false)
          if (!alreadyRunningOnDisk && freshMine.length >= MAX_WATCHERS_PER_SESSION) {
            return toolError(args, '一条会话最多同时挂 ' + MAX_WATCHERS_PER_SESSION
              + ' 条在跑的守（并发写入后盘上已有 ' + freshMine.length + ' 条）—— '
              + '这次' + (wasPaused ? '恢复' : '新增') + '已拒绝。'
              + '先 watch_stop 停掉不用的，或把多个仓库合成一条规则。')
          }
        }
      }
      const savedStart = writeState(state, { revive: [id] })
      if (savedStart && savedStart.writeError) {
        const why = String((savedStart.writeError && savedStart.writeError.message) || '未知错误')
        return toolError(args, '守没有建成：状态写盘失败（' + why + '）—— '
          + '这条守**没有**保存，也不会开始轮询。请检查状态目录权限后重试。')
      }
      stopWatcher(id)
      startWatcher(state.watchers[id])
      const flags = []
      if (wasPaused && entry.enabled) flags.push('这条之前是暂停的，这次调用已恢复（只想改配置请传 resume: false）')
      if (wasPaused && !entry.enabled) flags.push('仍保持暂停（resume: false）')
      if (entry.observe === true) flags.push(OBSERVE_FLAG_TEXT)
      if (entry.isolated === true) flags.push('isolated')
      if (entry.activeHours) flags.push('activeHours=' + entry.activeHours)
      if (entry.filters && entry.filters.labels && entry.filters.labels.length) flags.push('labels=' + entry.filters.labels.join(','))
      if (entry.filters && entry.filters.onlyAssigned) flags.push('onlyAssigned' + (entry.filters.assignee ? '(' + entry.filters.assignee + ')' : ''))
      if (entry.filters && entry.filters.onlyNewComments) flags.push('onlyNewComments')
      if (entry.filters && entry.filters.allowAuthors && entry.filters.allowAuthors.length) flags.push('作者=' + entry.filters.allowAuthors.join(','))
      if (entry.batchLimit) flags.push('batch=' + entry.batchLimit)
      if (entry.maxWakesPerHour) flags.push('perHour=' + entry.maxWakesPerHour)
      if (entry.goal) flags.push('goal=' + JSON.stringify(entry.goal.slice(0, 40)))
      return { entry, existing, flags, id, repo, warnings }

      }
      // 批量要整批校验：19 条时一次加 2 条，不能只加进去第一条
      {
        const snapshot = readState()
        // 审核 T32 M3：与 applyOne 同口径 —— 只数**还在跑的**（watch_stop 只是置 enabled=false）
        const mine = Object.values(snapshot.watchers || {}).filter((w) => w && w.sessionId === sessionId && w.enabled !== false)
        // id 必须和 applyOne 里算的一致（Gitee 带 `gitee:` 前缀），否则上限计数会漏掉它们
        const idOf = ({ repo, provider, host }) => watcherIdFor({ provider, host, repo, sessionId, kind: 'issue' })
        const incoming = repoList.filter((item) => !(snapshot.watchers || {})[idOf(item)])
        const room = MAX_WATCHERS_PER_SESSION - mine.length
        if (incoming.length > room) {
          return toolError(args, '一条会话最多同时挂 ' + MAX_WATCHERS_PER_SESSION + ' 条在跑的守（现在 ' + mine.length + ' 条，这次要新增 ' + incoming.length + ' 条）—— 先 watch_stop 停掉不用的，或把多个仓库合成一条规则')
        }
        // 全局上限：每条守一个定时器，无限建等于自造 DoS。
        // 双盲 A 组 2026-12-04 Medium：watch_start 这条路径**完全没有**这个检查
        // （只有 HTTP 路径和 watch_pr_start 有），实测能堆到 401 条。
        {
          const total = Object.keys(snapshot.watchers || {}).length
          if (total + incoming.length > MAX_WATCHERS_TOTAL) {
            return toolError(args, '全局最多 ' + MAX_WATCHERS_TOTAL + ' 条守（现在 ' + total
              + ' 条，这次要新增 ' + incoming.length + ' 条）—— 先停掉不用的再建新的')
          }
        }
      }
      const applied = []
      for (const item of repoList) {
        const result = await applyOne(item)
        // 单条校验失败（比如相对路径的 workdir）要原地返回，不能继续加后面的
        if (typeof result === 'string') return result
        applied.push(result)
      }
      // 与 HTTP 创建回执同形状：warnings 是字符串数组；仓库归属在 repos[] 与文本行里表达。
      const warnings = applied.flatMap((item) => item.warnings || [])
      if (args && args.format === 'json') {
        const first = applied[0]
        const base = JSON.parse(JSON.stringify({ schemaVersion: 1, ok: true, repo: first.repo, sessionId, id: first.id, intervalSec: first.entry.intervalSec,
          flags: first.flags, filters: first.entry.filters || {}, updated: Boolean(first.existing), observe: first.entry.observe === true,
          isolated: first.entry.isolated === true, activeHours: first.entry.activeHours || null }))
        base.repos = applied.map((item) => ({ repo: item.repo, id: item.id, updated: Boolean(item.existing), ...(item.warnings.length ? { warnings: item.warnings } : {}) }))
        // 只在确有警告时增加字段，保持正常创建的 JSON 形状不变。
        if (warnings.length) base.warnings = warnings
        // #80：按磁盘证据放行时把这件事写进回执，避免「静默放行」。
        if (revivedNote) base.sessionNote = revivedNote
        return JSON.stringify(base, null, 2)
      }
      const lines = applied.map((item) => `watching ${item.repo} → session ${sessionId} every ${item.entry.intervalSec}s`
        + (item.flags.length ? ' [' + item.flags.join(' ') + ']' : '')
        + (item.existing ? ' (updated existing watcher)' : ''))
      for (const item of applied) {
        for (const warning of item.warnings || []) lines.push('WARN ' + item.repo + '：' + warning)
      }
      if (revivedNote) lines.push('NOTE ' + revivedNote)
      return lines.join(String.fromCharCode(10))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'watch_status',
    description: 'Report active watchers: schedule, why one is paused, how many wakes went unanswered (`silentWakes` — a count, not a list), and how much of the session wake budget is used. PR watchers are NOT listed here — use watch_pr_status for those. Use format=json for machine-readable output. Read-only.',
    parameters: {
      format: { type: 'string', description: "'text' (default, human) or 'json' (same data, structured)." },
    },
    async execute(args) {
      const state = readState()
      const allWatchers = Object.values(state.watchers || {})
      if (!allWatchers.length) return args && args.format === 'json' ? JSON.stringify({ schemaVersion: 1, session: null, watchers: [] }) : '(no watchers)'
      // 审核 T32：`session` 段以前取 `list[0].sessionId` —— 多个会话的守混在一起时，
      // `used / cap` 报的是**别人**的额度。现在优先用当前会话；拿不到才退回 list[0]。
      const wsAgents = agentsService(ctx)
      const wsAgent = wsAgents && typeof wsAgents.currentInitiator === 'function' ? wsAgents.currentInitiator() : undefined
      const wsSessionId = (wsAgent && wsAgent.id) || undefined
      // 可见性：以前把**所有**会话的守都列出来，等于把别人的 repo / goal 一起抖出来；
      // 分派建立的守又要让接收方与建守人都能看见 —— 统一用 canManageWatcher（不是全放开）。
      const list = wsSessionId ? allWatchers.filter((w) => w && canManageWatcher(w, wsSessionId)) : allWatchers
      // 只有 PR 守时的提示：本工具**有意**不列 PR 守（它们在 watch_pr_status 里，
      // 水位与唤醒语义都不同）。但原来这里直接回 `(no watchers)`，与「一条守都没有」
      // 完全无法区分 —— 用户看到「没有守」会以为插件坏了或守丢了，实际守好好跑着。
      // 双盲 B 组 2026-12-04 指出：这不是「设计分家」的问题，而是「分家没告诉任何人」。
      const prOnly = list.filter((w) => w && (w.kind === 'pr' || String(w.id || '').startsWith('pr:')))
      const nonPr = list.filter((w) => !(w && (w.kind === 'pr' || String(w.id || '').startsWith('pr:'))))
      if (!nonPr.length && prOnly.length) {
        const names = prOnly.slice(0, 3).map((w) => w.repo).join('、')
        const hint = '你还有 ' + prOnly.length + ' 条 **PR 守**（' + names
          + (prOnly.length > 3 ? ' 等' : '') + '），它们不在这里列出 —— 用 watch_pr_status 看 PR 守，'
          + 'watch_pr_ack 推评论水位。'
        return args && args.format === 'json'
          ? JSON.stringify({ schemaVersion: 1, session: null, watchers: [], prWatchersOnly: prOnly.length, hint })
          : '(no issue watchers) ' + hint
      }
      if (!list.length) return args && args.format === 'json' ? JSON.stringify({ schemaVersion: 1, session: null, watchers: [] }) : '(no watchers)'
      // 同一份数据：结构化视图 -> 文本只是它的一种渲染，两边永远对得上
      const view = statusView(list, {
        ...(wsSessionId ? { sessionId: wsSessionId } : {}),
        bootAt: bootPollBootAt(),
        // 状态视图里的默认 ack 与 /state 同源（issue #11）
        defaultAckLabels: brand.defaultAckLabels,
      })
      if (args && args.format === 'json') return JSON.stringify(view, null, 2)
      // 默认只写「这条守是什么」；只有当它需要你注意时才追加原因。
      // 以前每行都带 lastPoll/lastWake/err=-，十条守就是十行长日志。
      const body = view.watchers.map((w) => {
        // 两家仓库同名时（owner/name 在 GitHub 与 Gitee 都可能存在）只有 provider 能区分
        const parts = [repoSpecOf(w), '→', w.sessionId, '| 每 ' + w.intervalSec + 's']
        if (w.observe) parts.push('| 仅观察')
        if (w.isolated) parts.push('| 隔离')
        if (!w.enabled) parts.push('| 已暂停')
        if (w.activeHours) parts.push('| 时段 ' + w.activeHours)
        if (w.labels.length) parts.push('| 标签 ' + w.labels.join(','))
        if (w.onlyAssigned) parts.push('| 只看已指派')
        if (w.onlyNewComments) parts.push('| 只看新评论')
        const problems = []
        if (w.deferReason) problems.push('暂停：' + w.deferReason)
        if (w.silentWakes >= 2) problems.push('叫醒 ' + w.silentWakes + ' 次没回音')
        // 审核 T33 M2：`split('（')[0]` 不是截断，是把**括号及其后的下一步全部丢掉** ——
        // 而按项目的约定，下一步恒在末尾括号里。模型于是「有现象、没动作」。
        if (w.lastError) {
          const full = String(w.lastError)
          const cut = full.indexOf('（')
          const main = (cut >= 0 ? full.slice(0, cut) : full).slice(0, 60)
          const hint = cut >= 0 ? full.slice(cut) : ''
          problems.push('上次失败：' + main + hint)
        }
        if (w.enabled && w.lastPoll) {
          const age = Date.now() - Date.parse(w.lastPoll)
          if (Number.isFinite(age) && age > Math.max(w.intervalSec * 3000, 300000)) {
            problems.push('已 ' + Math.round(age / 60000) + ' 分钟没轮询')
          }
        }
        if (!w.lastPoll) problems.push('还没轮询过')
        if (problems.length) parts.push('| ' + problems.join('；'))
        return parts.join(' ')
      }).join(String.fromCharCode(10))
      const s2 = view.session
      const summary = 'session: ' + s2.used + '/' + s2.cap + ' wakes last hour'
        + (s2.capped > 0 ? '，' + s2.capped + ' 条守正因上限暂停' : '')
        + (s2.suggest ? '，建议把会话上限调到 ' + s2.suggest : '')
      return body + String.fromCharCode(10) + summary
    },
  }))

  ctx.tools.register(defineTool({
    name: 'watch_stop',
    description: 'Stop watching a repository for the current session. By default this pauses it and keeps its state; pass delete:true to remove it and leave a tombstone.',
    parameters: {
      repo: { type: 'string', required: true, description: 'owner/name、gitee:owner/name、gitlab:host/group/project 或 hiklink:会话编号' },
      delete: { type: 'boolean', description: 'Delete the watcher and persist a tombstone instead of only pausing it (default false).' },
      format: { type: 'string', description: "'text' (default) or 'json'." },
    },
    async execute(args) {
      const toolAgents = agentsService(ctx)
      const agent = toolAgents && typeof toolAgents.currentInitiator === 'function' ? toolAgents.currentInitiator() : undefined
      const sessionId = agent && agent.id
      // 审核 T32 M1：id 里带 provider 前缀（`gitee:` / `gitlab:host/`）。
      // 模型照 watch_status 的 JSON 里那个 `repo`（不带前缀）来调，就永远停不掉 ——
      // 而且失败文案是 `(...)` 不是 `[error: ...]`，读起来像「已经停了」。
      // 现在三种写法都认：仓库名、带前缀的 spec、粘贴的 URL（统一过 parseRepoSpec）。
      const state = readState()
      const rawRepo = String(args.repo || '')
      const parsedStop = parseRepoSpecForUser(rawRepo)
      const matchesRaw = (w) => {
        if (!w) return false
        if (w.repo === rawRepo || repoSpecOf(w) === rawRepo) return true
        if (!parsedStop.ok || parsedStop.provider !== providerKind(w.provider)) return false
        if (parsedStop.repo !== w.repo) return false
        return parsedStop.provider !== 'gitlab' || String(parsedStop.host || GITLAB_DEFAULT_HOST) === gitlabHostOf(w)
      }
      // 只许停**本会话可管理**的守：matchesRaw 会把同仓库的别人守也匹配进来，
      // 不设这道闸，第二个会话就能用 repo 名停掉第一个会话的守（安全回归，实测可复现）。
      const stoppableBySession = (w) => w && (w.sessionId === sessionId || (w.ownerSessionId && w.ownerSessionId === sessionId))
      const issueWatcherIds = state.watchers
        ? Object.values(state.watchers).filter((w) => w && w.kind !== 'pr' && matchesRaw(w) && stoppableBySession(w)).map((w) => w.id)
        : []
      const candidates = [
        `${rawRepo}#${sessionId}`,
        // 保留旧的两写法兜底（`gitee:` 前缀带不带都认）：没有 spec 时也能停掉老状态里的守。
        rawRepo.startsWith('gitee:') ? `${rawRepo.slice(6)}#${sessionId}` : `gitee:${rawRepo}#${sessionId}`,
        ...issueWatcherIds,
      ]
      // 同上：分派建立的守要能被建守人停掉。
      const ownedIssue = state.watchers
        ? Object.values(state.watchers).find((w) => w && w.kind !== 'pr' && matchesRaw(w) && w.ownerSessionId === sessionId)
        : undefined
      // 同 PR stop：先 id 直查，全落空才 owner 兜底。
      const id = candidates.find((key) => state.watchers && state.watchers[key])
        || (ownedIssue && ownedIssue.id) || candidates[0]
      if (!state.watchers || !state.watchers[id]) {
        const message = 'no watcher for ' + rawRepo + '（试过 ' + candidates.join(' / ') + '）'
        return (args && args.format === 'json') ? JSON.stringify({ schemaVersion: 1, ok: false, id, error: message }) : '[error: ' + message + ']'
      }
      // 审核 T36 W2：`stopWatcher()` 同时清 timers 与 bootTimers；删除时必须先停再抹状态，
      // 否则正在收尾的 tick 可能把刚删的守写回来。
      stopWatcher(id)
      if (args.delete === true) {
        delete state.watchers[id]
        state.deleted = { ...(state.deleted || {}), [id]: new Date().toISOString() }
        // 写盘失败不能报「已删除」—— 双盲 A 组 2026-12-04 实测：chmod 444 后回 `deleted`，
        // 而盘上 id 还在、deleted 为 null。用户以为删了，实际守还在跑、还会继续唤醒。
        const savedDel = writeState(state)
        if (savedDel && savedDel.writeError) {
          return toolError(args, '删除没有生效：状态写盘失败（'
            + String((savedDel.writeError && savedDel.writeError.message) || '未知错误')
            + WRITE_FAIL_DELETE_HINT)
        }
        if (args && args.format === 'json') return JSON.stringify({ schemaVersion: 1, ok: true, id, repo: args.repo, deleted: true })
        return `deleted ${id}（deleted:true）`
      }
      state.watchers[id].enabled = false
      // 同理：暂停也要确认真的落盘了，否则「stopped」是假的。
      const savedStop = writeState(state)
      if (savedStop && savedStop.writeError) {
        return toolError(args, '暂停没有生效：状态写盘失败（'
          + String((savedStop.writeError && savedStop.writeError.message) || '未知错误')
          + WRITE_FAIL_PAUSE_HINT)
      }
      // 默认 JSON / 文本保持旧形状：只是暂停，不新增 deleted/stopped 字段。
      if (args && args.format === 'json') return JSON.stringify({ schemaVersion: 1, ok: true, id, repo: args.repo })
      return `stopped ${id}`
    },
  }))
}
