/**
 * Pure watcher logic — no I/O, no timers, no Cordis.
 *
 * Kept separate so the behaviour that matters (what counts as news, when a wake
 * is allowed, what the wake text says) is unit-testable without a DSH host.
 */
import vm from 'node:vm'
import { repoBadges, classifyGhError } from './gh-format.js'
import { DEFAULT_ACK_LABEL_GITEE } from './gitee.js'
import { DEFAULT_ACK_LABEL_GITLAB } from './gitlab.js'
import { parsePrCursor, PR_CURSOR_PREFIX } from './pr-watch.js'
import { mergeWatermarkStates, migrateV1Watermark } from './rooms/watermark-state.js'
import { projectWatcher } from './rooms/projection.js'

export const DEFAULT_BRAND_NAME = '主理鱼'

export function normalizeBrandName(value, fallback = DEFAULT_BRAND_NAME) {
  const text = String(value ?? '').trim()
  if (!text) return fallback
  return text.replace(/[\r\n]+/g, ' ')
}

export function decideWake(status, subagents) {
  // 查子任务超时：**顺延这一轮**，不要放行。
  //
  // known:false 的默认语义是「不懂子任务，只看会话状态」—— 如果会话恰好 idle，
  // 就会在子任务还在跑的时候把消息插进去，打扰正在干活的人。
  // 顺延的代价只是晚一轮；插错的代价是打断正在进行的推理。
  if (subagents && subagents.timedOut) {
    return { ok: false, busy: true, reason: '查子任务超时（宿主没在预算内回应）—— 这一轮先不让，下一轮再试' }
  }
  if (subagents && subagents.known !== false && Number(subagents.running) > 0) {
    return { ok: false, busy: true, reason: '还有 ' + Number(subagents.running) + ' 个子任务在跑 —— 等它们结束，这轮会自动顺延' }
  }
  if (!status) return { ok: true }
  if (status !== 'idle') return { ok: false, busy: true, reason: '会话正忙（agent busy: ' + status + '）—— 等它空闲，这轮会自动顺延' }
  return { ok: true }
}

export function wakeCriteria({ isolation } = {}) {
  const iso = isolation || {}
  const where = iso.dir
    ? '回写到哪：推分支并开 PR，然后在 issue 里留言 + watch_ack 打标签'
    : '回写到哪：在 issue 里留言 + watch_ack 打标签'
  return [
    '改了什么：文件清单 + 一句话为什么（别只写"已修复"）',
    '怎么验证的：跑过的测试/命令 + 结果；跑不了就写清为什么跑不了',
    where,
  ]
}

// KB: actionable-suggestion.md —— 每个提示都要能回答「我现在该做什么」
// KB: actionable-does-not-mean-repeated.md —— 可执行 ≠ 把同一份指令印 N 遍（见 mergeWakeTexts）
// KB: error-must-have-next-step.md —— 每个错误都要带下一步
export function buildWakeSections(repo, items, options = {}) {
  const list = items ?? []
  const brandName = normalizeBrandName(options.brandName)
  const more = Number(options.more) || 0
  const lines = list.map((item) => {
    const isPr = Boolean(item.pull_request)
    const draft = item.draft ? ' 草稿' : ''
    const who = (item.user && item.user.login) || '?'
    const labels = labelNames(item)
    const tail = [
      // 2026-12-08 真机：PR 的 kind 现在写在**行首**（`PR #191`），这里不再重复，
      // 免得出现 `PR #191 … (PR)`；草稿仍要标明。issue 保持 `(issue)` 不变。
      isPr ? (draft ? '(PR 草稿)' : null) : `(issue${draft})`,
      labels.length > 0 ? `标签: ${labels.join(', ')}` : null,
      (item.assignees ?? []).length > 0 ? `指派: ${item.assignees.map((a) => '@' + a.login).join(' ')}` : null,
      item.html_url,
      (stateReasonNote(item) && String(item.state_reason || '') === 'reopened') ? '⚠ ' + stateReasonNote(item) : null,
      assignmentNote(item) || null,
      (item.state === 'open' ? stalenessNote(item, { now: options.now }) : '') || null,
      linkedPrNote(item.linkedPr) || null,
      (options.seenBefore && options.seenBefore[String(item.number)])
        ? '⏰ 之前叫醒过（' + String(options.seenBefore[String(item.number)]).slice(0, 10) + '）'
        : null,
      (item.retryOf ? '↻ 上一轮提过，还没回执（第 ' + (Number(item.retryOf.tries) + 1) + ' 次）' : null),
      (options.acked && options.acked[String(item.number)])
        ? '↩ 上次处理（' + String(options.acked[String(item.number)].at).slice(0, 10) + '）：'
          + String(options.acked[String(item.number)].note)
        : null,
      item.lastComment
        ? '最后评论: ' + commentSummaryLine({
          login: item.lastComment.self ? '' : item.lastComment.login,
          at: item.lastComment.at,
        }, null) + (item.lastComment.self ? ' 我（上一轮留的）' : '')
        : null,
    ].filter(Boolean).join(' ')
    const safeTitle = String(item.title || '')
      .split(String.fromCharCode(13)).join(' ')
      .split(String.fromCharCode(10)).join(' ')
      .split('【').join('[')
      .split('】').join(']')
      .slice(0, 200)
    const MAX_LINE = 120
    // PR 必须在**行首**标明是 PR。真机（2026-12-08，Gitee PR #191）：唤醒文本以
    // `#191 [open]` 开头，模型据此去查 `GET /issues/191` —— 而 Gitee 的 PR 编号与
    // issue 编号**不共用**，直接 404，于是模型困惑「这条到底是 issue 还是 PR」，
    // 还向人确认了一遍。放在行中间的 `(PR)` 没能拦住这个误判。
    const prefix = isPr
      ? `PR #${item.number} [${item.state}] `
      : `#${item.number} [${item.state}] `
    const suffix = ` — @${who}`
    const room = Math.max(20, MAX_LINE - [...prefix].length - [...suffix].length)
    const chars = [...safeTitle]
    const shown = chars.length <= room ? safeTitle : chars.slice(0, room - 1).join('') + '…'
    const head = `${prefix}${shown}${suffix}`
    const oneLine = tail ? `${head} ${tail}` : head
    if ([...oneLine].length <= MAX_LINE) return oneLine
    const tailChars = [...tail]
    const tailFit = tailChars.length <= MAX_LINE ? tail : tailChars.slice(0, MAX_LINE - 1).join('') + '…'
    return `${head}\n  ${tailFit}`
  })
  // 溢出行的编号同样要标类型：`（另有 1 条：PR #192）`。
  // 与上面条目行同一个根因（Gitee 的 PR 编号与 issue 编号不共用，只写 `#n` 时模型会去查
  // `GET /issues/n` 得 404）。保持向后兼容：调用方仍可传 `number[]`，纯数字按 issue 渲染。
  const rest = (options.restNumbers ?? []).map((n) => {
    if (n && typeof n === 'object') return (n.isPr ? 'PR #' : '#') + n.number
    return '#' + n
  }).join(' ')
  const iso = options.isolation
  const isoLine = iso && iso.dir
    ? `【隔离工作区】${iso.dir}（分支 ${iso.branch}）—— 只在这里改，推这个分支开 PR，别碰主工作区；用完 git worktree remove 掉。`
    : iso && iso.error
      ? `【隔离失败】${iso.error}；这次请谨慎，改完别留下未提交内容。`
      : ''
  const goalLine = options.goal
    ? `本条目主理目标：${String(options.goal).split(String.fromCharCode(13)).join(' ').split(String.fromCharCode(10)).join(' ').slice(0, 200)}`
    : ''
  const identityLine = options.identityBound
    ? '【提交身份】本插件的 gh 已绑定单独的智能体账号。你在会话里执行 git / git push 时如需一致身份，'
      + '请向用户索取该账号的 gh 配置目录并设 GH_CONFIG_DIR；否则提交会落到操作者账号上。'
    : ''
  const moreLine = more > 0
    ? `（另有 ${more} 条：${rest}，处理完这批再看）`
    : ''
  const whyLine = (() => {
    const parts = []
    const changed = Number(options.changedTotal)
    const count = list.length
    const onlyOne = count <= 1 && (!Number.isFinite(changed) || changed <= 1)
    if (!onlyOne) {
      if (Number.isFinite(changed) && changed > 0) parts.push('本轮共 ' + changed + ' 条变化')
      if (options.batchLimit) {
        const priorityOn = Boolean(options.priority && (options.priority.reopened !== false || options.priority.comments !== false || options.priority.labels !== false))
        parts.push(priorityOn
          ? '按优先级取前 ' + options.batchLimit + ' 条（重开的排最前）'
          : '按优先级取前 ' + options.batchLimit + ' 条')
      }
    }
    const skipped = options.skippedReasons && typeof options.skippedReasons === 'object'
      ? Object.entries(options.skippedReasons).filter(([, n]) => Number(n) > 0).slice(0, 3)
      : []
    if (skipped.length > 0) {
      const total = Object.values(options.skippedReasons).reduce((sum, n) => sum + (Number(n) || 0), 0)
      const more = Object.keys(options.skippedReasons).length > skipped.length ? ' 等' : ''
      parts.push('本轮跳过 ' + total + ' 条（' + skipped.map(([reason, n]) => reason + ' × ' + n).join('、') + more + '）')
    }
    return parts.length > 0 ? '【为什么是这几条】' + parts.join('；') : ''
  })()
  const accessLine = options.access ? '【权限提示】' + options.access : ''
  const criteria = Array.isArray(options.criteria) ? options.criteria.filter(Boolean).slice(0, 4) : []
  const criteriaLines = criteria.length > 0
    ? ['【完成标准】', ...criteria.map((line, i) => (i + 1) + '. ' + line)]
    : []
  const headerLine = options.firstSync
    ? `【${brandName}】${repo} 首次同步：仓库里现有 ${lines.length} 条待处理（接上之前就在的，不是刚刚发生）：`
    : `【${brandName}】${repo} 有 ${lines.length} 条新动态：`
  const nextLine = '接下来：先读仓库 AGENTS.md 定「修 / 回 / 待定」；没有测试结果不算完成；'
    + (options.provider === 'gitee'
      ? '做完一条就写回 Gitee（网页或 API 都行）+ watch_ack 打标签，不要扩大范围。'
      : (options.provider === 'gitlab'
        ? '做完一条就写回 GitLab（网页或 API 都行）+ watch_ack 打标签，不要扩大范围。'
        : '做完一条就写回 GitHub + watch_ack 打标签，不要扩大范围。'))

  const sections = [
    { id: 'header', lines: [headerLine] },
    { id: 'facts', lines },
  ]
  if (whyLine) sections.push({ id: 'selection', lines: [whyLine] })
  if (moreLine) sections.push({ id: 'overflow', lines: [moreLine] })
  if (isoLine) sections.push({ id: 'isolation', lines: [isoLine] })
  if (goalLine) sections.push({ id: 'goal', lines: [goalLine] })
  if (identityLine) sections.push({ id: 'identity', lines: [identityLine] })
  if (accessLine) sections.push({ id: 'access', lines: [accessLine] })
  if (criteriaLines.length > 0) sections.push({ id: 'criteria', lines: criteriaLines })
  sections.push({ id: 'next', lines: ['', nextLine] })
  return sections
}

export function formatWatchText(repo, fresh, options = {}) {
  return buildWakeSections(repo, fresh, options)
    .map((section) => section.lines.join('\n'))
    .join('\n')
}

/**
 * HikLink 唤醒文案。
 *
 * 不复用 `buildWakeSections`：那套是「仓库 + issue 编号 + 标签 + PR」的形状，
 * 套到 IM 消息上会多出一堆不存在的字段（标签为空、`(issue)`、仓库链接），
 * 模型会照着去查仓库 —— 而这里根本没有仓库可查。
 *
 * 行格式刻意压实成「序号 + 时间 + 谁 + 内容」：会话要用 `watch_ack({number})`
 * 回写，编号必须在行首一眼可见；内容里的换行压成空格，避免一条长消息把整批挤散。
 */
export function formatHiklinkText(entry, items, options = {}) {
  const list = Array.isArray(items) ? items : []
  const brandName = normalizeBrandName(options.brandName)
  const chatName = String(options.chatName || entry && entry.chatName || entry && entry.repo || '')
  const more = Number(options.more) || 0
  const lines = list.map((item) => {
    const who = (item.user && (item.user.name || item.user.login)) || item.senderName || '?'
    const at = item.updated_at ? String(item.updated_at).slice(0, 16).replace('T', ' ') + 'Z' : ''
    const body = hiklinkContentText(item)
    return `#${item.number}${at ? ' ' + at : ''} ${who}: ${body}`
  })
  const rest = (options.restNumbers || []).map((n) => '#' + (n && typeof n === 'object' ? n.number : n)).join(' ')
  const goalLine = options.goal
    ? '本条主理目标：' + String(options.goal).split(String.fromCharCode(13)).join(' ').split(String.fromCharCode(10)).join(' ').slice(0, 200)
    : ''
  const criteria = Array.isArray(options.criteria) ? options.criteria.filter(Boolean).slice(0, 4) : []
  const headerLine = options.firstSync
    ? `【${brandName}】HikLink 会话「${chatName}」首次同步：现有 ${lines.length} 条待处理（接上之前就在的，不是刚刚发生）：`
    : `【${brandName}】HikLink 会话「${chatName}」有 ${lines.length} 条新消息：`
  const moreLine = more > 0 ? `（另有 ${more} 条：${rest}，处理完这批再看）` : ''
  const ackHint = '要回话就用 watch_ack({ number: <序号>, note: "回复内容", comment: true }) —— note 会作为一条消息发到这个会话；'
    + '不打算回话就 watch_ack({ number: <序号> }) 记一笔，别再叫醒。'
  const sections = [
    { id: 'header', lines: [headerLine] },
    { id: 'facts', lines },
  ]
  if (moreLine) sections.push({ id: 'overflow', lines: [moreLine] })
  if (goalLine) sections.push({ id: 'goal', lines: [goalLine] })
  if (criteria.length > 0) sections.push({ id: 'criteria', lines: ['【完成标准】', ...criteria.map((line, i) => (i + 1) + '. ' + line)] })
  sections.push({ id: 'next', lines: ['', ackHint] })
  return sections.map((section) => section.lines.join('\n')).join('\n')
}

/** 消息正文 → 一行可读文本。文件消息是 JSON（`{"name":…,"size":…}`），别把整段 JSON 摊给模型。 */
function hiklinkContentText(item) {
  const raw = String(item && item.body !== undefined ? item.body : item && item.title || '')
  const trimmed = raw.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed.name === 'string') {
        const size = Number(parsed.size)
        return '[文件] ' + parsed.name + (Number.isFinite(size) && size > 0 ? '（' + Math.round(size / 1024) + ' KB）' : '')
      }
    } catch { /* 不是 JSON，按原文 */ }
  }
  const flat = trimmed.split(String.fromCharCode(13)).join(' ').split(String.fromCharCode(10)).join(' ').replace(/\s+/g, ' ')
  const chars = [...flat]
  return chars.length <= 200 ? flat : chars.slice(0, 199).join('') + '…'
}

export const DEFAULT_FILTERS = {
  labels: [],
  ignoreLabels: [],
  skipBots: true,
  // 这些机器人不受 skipBots 影响（如 dependabot[bot]）。空数组 = 一刀切，与旧行为一致。
  trustedBots: [],
  skipDrafts: true,
  skipClosed: true,
  onlyAssigned: false,
  assignee: null,
  allowAuthors: [],
}

export function normalizeFilters(raw) {
  const f = raw && typeof raw === 'object' ? raw : {}
  // 只认数组会把 `labels: 'bug'` 静默丢成空数组 —— 用户以为过滤生效了，
  // 实际在收**全部** issue，而且回执和面板都不会提（双盲 B 组 2026-12-04 Major）。
  // 容错方式与同仓 `filterReason` 一致：字符串按逗号切，单值也接受。
  const list = (v) => {
    if (Array.isArray(v)) return v.map(String).map((s) => s.trim()).filter(Boolean)
    if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean)
    return []
  }
  // `trustedBots` 用严格版：它决定「哪些机器人可以绕过 skipBots 放行」，
  // 是个**放宽**开关。传个字符串进来就猜用户想放行哪些，可能放行错的对象。
  // 拿不准时不放行（空数组 = 一刀切，与旧行为一致）。
  const strictList = (v) => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : [])
  return {
    labels: list(f.labels),
    ignoreLabels: list(f.ignoreLabels),
    skipBots: f.skipBots !== false,
    skipDrafts: f.skipDrafts !== false,
    skipClosed: f.skipClosed !== false,
    onlyAssigned: f.onlyAssigned === true,
    onlyNewComments: f.onlyNewComments === true,
    assignee: typeof f.assignee === 'string' && f.assignee.trim() ? f.assignee.trim() : null,
    allowAuthors: list(f.allowAuthors).map((n) => n.replace(/^@/, '')),
    // 可信机器人：这些即使 skipBots=true 也放行（取经官方 bot list）。
    // 留空数组 = 一刀切，与旧行为一致。
    trustedBots: strictList(f.trustedBots).map((n) => n.replace(/^@/, '')),
  }
}

// labels 也要容错：外部 API/手改都可能给出字符串而不是数组，
// 直接 `.map` 会抛 TypeError 把整轮轮询打断（双盲 C 组实测）。
const labelNames = (item) => {
  const raw = item && item.labels
  const arr = Array.isArray(raw) ? raw : (typeof raw === 'string' && raw.trim() ? raw.split(',') : [])
  return arr.map((l) => (typeof l === 'string' ? l.trim() : (l && l.name))).filter(Boolean)
}
const isBot = (item) => {
  const user = item.user || {}
  return user.type === 'Bot' || /\[bot\]$/i.test(String(user.login || ''))
}
/** 这个 item 的作者是否在可信机器人名单里（大小写不敏感，去掉 @）。 */
const isTrustedBot = (item, list) => {
  if (!Array.isArray(list) || list.length === 0) return false
  const login = String((item.user && item.user.login) || '').replace(/^@/, '').toLowerCase()
  if (!login) return false
  return list.some((n) => String(n).replace(/^@/, '').toLowerCase() === login)
}

// KB: filter-explainability.md —— 让「为什么没叫醒」有答案（每条被过滤的都要留原因）
export function filterReason(item, filters = DEFAULT_FILTERS) {
  const f = { ...DEFAULT_FILTERS, ...(filters || {}) }
  if (f.skipClosed && item.state && item.state !== 'open') return '已关闭'
  if (f.skipDrafts && item.draft) return '草稿 PR'
  // 可信机器人白名单（取经官方 002-authorization 的 bot list）。
  //
  // 官方原话："A Source can list bots such as dependabot[bot] whose messages may become
  // inferred candidates." —— 即「哪些机器人说的话值得当线索」是一个**显式名单**，
  // 不是「所有机器人一律不看」。
  //
  // 我们原来只有 skipBots 一刀切，代价是真实的：开着它，dependabot 的安全更新 PR 一起被跳过；
  // 关掉它，所有机器人噪音全进来。没有中间档，用户只能二选一。
  // 现在：先在白名单里的机器人**不受 skipBots 影响**，其余照旧。
  if (f.skipBots && isBot(item) && !isTrustedBot(item, f.trustedBots)) return '机器人'

  const names = labelNames(item).map((n) => String(n).toLowerCase())
  // M3 修复（双盲 A 组实测）：`filters` 是**人会手改**的文件内容（lib/index.js 的注释自己就这么写），
  // 而这里直接对 `f.labels` 取 `.length`、对 `f.ignoreLabels` 做 `.map` ——
  // 一旦有人把它写成字符串（`labels: p1` 而不是 `labels: [p1]`），
  // 整轮轮询抛 TypeError，面板显示「异常：(arr || []).map is not a function」。
  // `normalizeFilters` 对任何输入都返回 `[]` 不抛错，但**读盘路径不经过它**，所以这里补一道。
  const asList = (v) => (Array.isArray(v) ? v : (typeof v === 'string' && v.trim() ? v.split(',') : []))
  const lower = (arr) => asList(arr).map((n) => String(n).trim().toLowerCase()).filter(Boolean)
  const ignored = lower(f.ignoreLabels).find((n) => names.includes(n))
  if (ignored) return '排除标签: ' + ignored
  const wanted = lower(f.labels)
  if (wanted.length > 0 && !wanted.some((n) => names.includes(n))) {
    return '不在标签白名单: ' + wanted.join(',')
  }

  const authors = asList(f.allowAuthors)
  if (authors.length > 0) {
    const login = String((item.user && item.user.login) || '').toLowerCase()
    const allowed = authors.map((n) => String(n).replace(/^@/, '').trim().toLowerCase())
    if (!allowed.includes(login)) return '作者不在名单: @' + (login || '?')
  }

  if (f.onlyAssigned) {
    const assignees = (Array.isArray(item.assignees) ? item.assignees : []).map((a) => String((a && a.login) || a).toLowerCase())
    if (f.assignee) {
      // assignee 也要容错：手改成数字时 `.toLowerCase` 会抛，整轮轮询中断
      // （双盲 C 组实测 assignee: 42 → TypeError）。同一轮的 asList 已兜住其它字段，这里不能漏。
      const who = typeof f.assignee === 'string' ? f.assignee.trim().toLowerCase() : ''
      if (!who) return null
      return assignees.includes(who) ? null : '未指派给 @' + f.assignee
    }
    return assignees.length > 0 ? null : '没有指派给人'
  }
  return null
}

export function passesFilters(item, filters = DEFAULT_FILTERS) {
  return filterReason(item, filters) === null
}

export function pushFiltered(log, record, max = 5) {
  const list = Array.isArray(log) ? log.slice() : []
  list.push(record)
  return list.slice(-Math.max(1, max))
}

export const DEFAULT_PRIORITY = { reopened: true, comments: true, labels: true, unassigned: false }

// KB: priority-configurable.md —— 优先级权重是产品配置，不写死在排序器里。
export function priorityScore(item, options) {
  if (!item || typeof item !== 'object') return 0
  const on = { ...DEFAULT_PRIORITY, ...(options || {}) }
  let score = 0
  if (on.reopened !== false && String(item.state_reason || '') === 'reopened') score += 100
  if (on.comments !== false && Number(item.comments) > 0) score += 10
  if (on.labels !== false && Array.isArray(item.labels) && item.labels.length > 0) score += 5
  if (on.unassigned === true && assignmentNote(item) !== '') score += 3
  if (on.stale === true && stalenessNote(item, { now: options && options.now }) !== '') score += 2
  return score
}

export function batchFresh(fresh, limit = 3, priority) {
  const list = Array.isArray(fresh) ? fresh.slice() : []
  const n = Math.max(1, Number(limit) || 3)
  const ranked = list
    .map((item, index) => ({ item, index, score: priorityScore(item, priority) }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .map((entry) => entry.item)
  return ranked.slice(0, n)
}

export function recordOtherError(entry, detail) {
  const text = String(detail || '').trim().slice(0, 120)
  if (!text) return entry
  entry.events = pushEvent(entry.events, { kind: 'other', text })
  return entry
}
export function clearBackoff(entry) {
  if (!entry || typeof entry !== 'object') return entry
  entry.nextAt = null
  entry.deferReason = null
  entry.consecutiveFailures = 0
  return entry
}

export function enterActiveHoursDefer(entry, waitMs, hours, at = new Date()) {
  entry.nextAt = new Date(at.getTime() + Number(waitMs || 0)).toISOString()
  entry.lastDeferred = `不在活跃时段（${hours}），${Math.round(Number(waitMs || 0) / 60000)} 分钟后开始`
  entry.deferReason = 'active-hours'
  entry.lastError = null
  entry.lastErrorAt = null
  entry.consecutiveFailures = 0
  return entry
}
export function permanentBackoffMs(kind, baseMs = 60000) {
  const PERMANENT = new Set(['notfound', 'moved', 'auth'])
  if (!PERMANENT.has(kind)) return 0
  return Math.max(30 * 60 * 1000, Number(baseMs) || 0)
}
export const RETRY_BUDGET_ATTEMPTS = 6
export const RETRY_SLOW_CAP_MINUTES = 120
export function nextDelayMs(entry, baseMs) {
  const failures = Number((entry && entry.consecutiveFailures) || 0)
  if (failures <= 0) return baseMs
  const overBudget = failures >= RETRY_BUDGET_ATTEMPTS
  const factor = Math.min(2 ** failures, overBudget ? 120 : 60)
  const cap = overBudget ? RETRY_SLOW_CAP_MINUTES * 60 * 1000 : 30 * 60 * 1000
  return Math.min(Math.max(baseMs * factor, baseMs), cap)
}

export function pruneWakeTimes(times, now = Date.now()) {
  const floor = now - 60 * 60 * 1000
  const list = Array.isArray(times) ? times : []
  return list.map(Number).filter((t) => Number.isFinite(t) && t >= floor)
}

export function applyWatcherAction(state, { action, id } = {}) {
  const watchers = (state && state.watchers) || {}
  if (typeof id !== 'string' || !id || !Object.prototype.hasOwnProperty.call(watchers, id)) {
    return { ok: false, error: `unknown watcher: ${id || '(missing id)'}` }
  }
  const entry = watchers[id]
  if (action === 'delete') {
    delete watchers[id]
    return { ok: true, action, id, deleted: true }
  }
  if (action === 'pause') {
    entry.enabled = false
    return { ok: true, action, id, enabled: false }
  }
  if (action === 'resume') {
    entry.enabled = true
    entry.lastError = null
    clearBackoff(entry)
    return { ok: true, action, id, enabled: true }
  }
  return { ok: false, error: 'action must be pause | resume | delete' }
}

export const DEFAULT_ACK_LABEL = '主理鱼:已处理'

export function hasAckLabel(item, label = DEFAULT_ACK_LABEL) {
  const want = String(label).toLowerCase()
  return labelNames(item).some((n) => String(n).toLowerCase() === want)
}

export function worktreePlan({ workdir, repo, sessionTag, stamp = Date.now() } = {}) {
  const safeRepo = String(repo || 'repo').replace(/[^A-Za-z0-9._-]+/g, '-')
  const safeTag = String(sessionTag || 'session').replace(/^session-/, '').replace(/[^A-Za-z0-9._-]+/g, '').slice(0, 8) || 'session'
  const id = `${safeRepo}-${safeTag}-${Number(stamp).toString(36)}`
  const root = String(workdir || '.').replace(/[\\/]+$/, '')
  return {
    id,
    dir: `${root}/.dsh-zhuli/${id}`,
    branch: `zhuli/${id}`,
  }
}

export function staleWorktrees(entries, options = {}) {
  const { now = Date.now(), keepMs = 3 * 24 * 3600 * 1000, keepCount = 5 } = options
  const list = (entries ?? []).filter((entry) => entry && entry.name && Number.isFinite(Number(entry.mtimeMs)))
  const byAge = list.filter((entry) => now - Number(entry.mtimeMs) > keepMs)
  const cap = Math.max(0, Number(keepCount) || 0)
  const newest = list.slice().sort((a, b) => Number(b.mtimeMs) - Number(a.mtimeMs)).slice(0, cap)
  const keep = new Set(newest.map((entry) => entry.name))
  const byCount = list.filter((entry) => !keep.has(entry.name))
  const out = []
  const seen = new Set()
  for (const entry of [...byAge, ...byCount]) {
    if (seen.has(entry.name)) continue
    seen.add(entry.name)
    out.push(entry)
  }
  return out
}

const ACTIVE_HOURS_SEGMENT_RE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/

function parseActiveHours(spec) {
  if (!spec || typeof spec !== 'string') return []
  const segments = spec.split(/[,;]/).map((segment) => segment.trim())
  if (segments.some((segment) => !segment)) return null
  const parsed = []
  for (const segment of segments) {
    const match = segment.match(ACTIVE_HOURS_SEGMENT_RE)
    if (!match) return null
    const toMin = (h, mi) => (Number(h) * 60 + Number(mi)) % (24 * 60)
    parsed.push({ start: toMin(match[1], match[2]), end: toMin(match[3], match[4]) })
  }
  return parsed
}

function insideActiveSegment(segment, current) {
  if (segment.start === segment.end) return true
  return segment.start < segment.end
    ? current >= segment.start && current < segment.end
    : current >= segment.start || current < segment.end
}

export function inActiveHours(spec, now = new Date()) {
  const segments = parseActiveHours(spec)
  if (!segments || segments.length === 0) return true
  const current = now.getHours() * 60 + now.getMinutes()
  return segments.some((segment) => insideActiveSegment(segment, current))
}

export function pushHistory(history, record, max = 20) {
  const list = Array.isArray(history) ? history.slice() : []
  list.push(record)
  return list.slice(-Math.max(1, max))
}

/**
 * 这条守「投递出去之后，接收方有没有真的处理」——即等待回执。
 *
 * 设计文档 3.3 的分支结论：插件拿不到宿主 team API（实测 apply 与工具执行期
 * `ctx.get` 只请求过 `agents`，从不请求 `agentTeams`），所以走「用 `/state` 的
 * history 展示『已投递、等待中』」那条分支，不做实时期待。
 *
 * 判据只有三个字段，全部已在状态里，零新增请求：
 *   - `lastWake`：最近一次投递成功的时间；
 *   - `lastAcked`：接收方最近一次调用 `watch_ack` 的时间；
 *   - `lastError`：投递失败时不算「等待中」，算「未送达」。
 *
 * 返回 `{ state, since, ageMs }`，state ∈ delivered-waiting / acked / not-delivered / idle。
 * 纯函数，不改入参。
 */
/**
 * 回执状态（取经文档 A3 项：把「处理中」与「等输入」拆开）。
 *
 * 档位：
 *   idle              没有投递过
 *   not-delivered     上次投递失败
 *   acked             投递过、对方也回过执（且回执晚于投递）
 *   delivered-working 投递过、还没回执，**目标会话当前在跑** → 它正在干活，别催
 *   delivered-waiting 投递过、还没回执，**目标会话当前空闲** → 它在等人，该催的是人
 *
 * 为什么值得拆：以前这两种都叫 delivered-waiting。面板上「正在跑」和「卡着等你」长得一样，
 * 用户不知道该等还是该动。拆开之后一句话就能说清。
 *
 * @param {object} entry           watcher 记录
 * @param {number} [now]           当前时间戳，便于测试
 * @param {string} [sessionStatus] 目标会话当前状态（idle / running / busy / paused …）。
 *                                 拿不到就传空 —— **不猜**，退回旧的 delivered-waiting。
 */
export function receiptState(entry, now = Date.now(), sessionStatus = '') {
  const wake = entry && typeof entry.lastWake === 'string' ? entry.lastWake : ''
  if (!wake) return { state: 'idle', since: null, ageMs: null }
  if (wake.indexOf('failed') === 0) {
    return { state: 'not-delivered', since: null, ageMs: null }
  }
  const wakeAt = Date.parse(wake)
  if (!Number.isFinite(wakeAt)) return { state: 'idle', since: null, ageMs: null }
  const acked = entry && entry.lastAcked && typeof entry.lastAcked.at === 'string' ? entry.lastAcked.at : ''
  const ackedAt = acked ? Date.parse(acked) : NaN
  // ack 在投递之后 ⇒ 已处理；否则说明发出去了但对方还没回执。
  if (Number.isFinite(ackedAt) && ackedAt >= wakeAt) {
    return { state: 'acked', since: acked, ageMs: Math.max(0, now - ackedAt) }
  }
  const ageMs = Math.max(0, now - wakeAt)
  // 只有明确知道会话在跑时才说「处理中」。拿不到状态就不猜 —— 保持旧档位。
  const st = String(sessionStatus || '').toLowerCase()
  if (st === 'running' || st === 'busy') {
    return { state: 'delivered-working', since: wake, ageMs }
  }
  return { state: 'delivered-waiting', since: wake, ageMs }
}

export const POLL_RESULT_FIELDS = [
  'lastPoll', 'lastError', 'nextAt', 'consecutiveFailures', 'seen', 'cursor', 'lastReported',
  'lastWake', 'lastWakeCount', 'lastBatch', 'lastWakeItem', 'lastAbsorbed', 'wakeTimes', 'lastDeferred',
  'history', 'lastWorktree', 'lastAcked', 'lastTrigger',
  'filteredLog',
  'lastReopened', 'lastStates',
  'etag', 'lastFreshAt', 'needsReauth', 'lastErrorAt', 'deferReason', 'silentWakes', 'prevWakeAt',
  'dailyWakes', 'absorbedLog', 'filterCounts', 'repoAccess', 'sessionMissingSince',
  'minIntervalSec', 'lastCleanupAt',
  'acked', 'pending',
  'seenComments',
  'watermarkVersion', 'round', 'obs', 'v1Migrated',
  // 自动停用会话已消失的守。
  //
  // 2026-12-05 真机实测：这三项不在白名单里，于是 autoStopMissingSession 把
  // entry.enabled 改成 false 并写下 autoStopReason，**写回时被 mergePollResult 整个丢掉**。
  // 结果 12 条守连续报了 60+ 分钟「会话已不在」，一条都没真的停下来，
  // 而错误文案却写着「已自动停用（enabled=false）」—— 面板说停了，实际还在按退避周期空转。
  'autoStoppedAt', 'autoStopReason',
]

export function mergePollResult(stored, polled) {
  const merged = { ...(stored || {}) }
  for (const key of POLL_RESULT_FIELDS) {
    if (polled && polled[key] !== undefined) merged[key] = polled[key]
  }
  // 自动停用要能落盘，但**只允许单向**：运行中 → 停用。
  //
  // 为什么不能把 'enabled' 直接加进白名单：那条路是双向的，tick 的收尾写回会把
  // 用户刚暂停的守改回 enabled:true（既有用例「暂停不能被 tick 收尾写回成运行中」守的就是这个）。
  // 而 2026-12-05 真机暴露的是相反方向的缺口 —— autoStopMissingSession 把 enabled 改成 false，
  // 却因为 enabled 不在白名单里被整个丢掉，12 条守报了 60+ 分钟「已自动停用」而实际还在空转。
  //
  // 两个方向合起来看，正确的语义是：**停用可以自己发生，恢复只能由人来做。**
  if (polled && polled.enabled === false && merged.enabled !== false) {
    merged.enabled = false
    if (polled.autoStoppedAt !== undefined) merged.autoStoppedAt = polled.autoStoppedAt
    if (polled.autoStopReason !== undefined) merged.autoStopReason = polled.autoStopReason
  }
  if (stored && polled) {
    const storedAcked = stored.acked && typeof stored.acked === 'object' ? stored.acked : null
    if (storedAcked) {
      const acked = { ...(polled.acked && typeof polled.acked === 'object' ? polled.acked : {}) }
      for (const [key, record] of Object.entries(storedAcked)) {
        const prev = acked[key]
        const at = Date.parse(String(record && record.at))
        const prevAt = Date.parse(String(prev && prev.at))
        if (!prev || (Number.isFinite(at) && (!Number.isFinite(prevAt) || at > prevAt))) {
          acked[key] = record
        }
      }
      merged.acked = acked
    }

    const storedLastAcked = stored.lastAcked && typeof stored.lastAcked === 'object' ? stored.lastAcked : null
    const mergedLastAcked = merged.lastAcked && typeof merged.lastAcked === 'object' ? merged.lastAcked : null
    if (storedLastAcked && (!mergedLastAcked
      || Date.parse(String(storedLastAcked.at)) > Date.parse(String(mergedLastAcked.at)))) {
      merged.lastAcked = storedLastAcked
    }

  }
  if (stored || polled) {
    const v2 = mergeWatermarkStates(migrateV1Watermark(stored || {}), migrateV1Watermark(polled || {}))
    merged.watermarkVersion = v2.watermarkVersion
    merged.round = v2.round
    merged.obs = v2.obs
  }
  return merged
}

export function mergeFilters(base, patch) {
  const current = normalizeFilters(base)
  if (!patch || typeof patch !== 'object') return current
  const next = { ...current }
  if ('labels' in patch) next.labels = normalizeFilters({ labels: patch.labels }).labels
  if ('ignoreLabels' in patch) next.ignoreLabels = normalizeFilters({ ignoreLabels: patch.ignoreLabels }).ignoreLabels
  if ('skipBots' in patch) next.skipBots = patch.skipBots !== false
  if ('skipDrafts' in patch) next.skipDrafts = patch.skipDrafts !== false
  if ('skipClosed' in patch) next.skipClosed = patch.skipClosed !== false
  if ('onlyAssigned' in patch) next.onlyAssigned = patch.onlyAssigned === true
  if ('onlyNewComments' in patch) next.onlyNewComments = patch.onlyNewComments === true
  if ('assignee' in patch) next.assignee = normalizeFilters({ assignee: patch.assignee }).assignee
  if ('allowAuthors' in patch) next.allowAuthors = normalizeFilters({ allowAuthors: patch.allowAuthors }).allowAuthors
  // 可信机器人：**必须在这里登记**，否则用户传了会被静默丢弃。
  // 2026-12-04 双盲 B 组实测：加进 normalizeFilters 但漏了 mergeFilters，
  // 传 filters.trustedBots 后写进去是 []，用户以为放行了 dependabot，
  // 实际仍被 skipBots 拦掉 —— 漏掉安全更新而不自知。
  if ('trustedBots' in patch) next.trustedBots = normalizeFilters({ trustedBots: patch.trustedBots }).trustedBots
  return next
}

import {
  assignmentNote, commentSummaryLine, linkedPrNote, stalenessNote, stateReasonNote,
} from './gh-format.js'
export {
  TRIAGE_SIGNALS,
  accessNote,
  assignmentNote,
  buildCommentBatchQuery,
  classifyGhError,
  commentSummaryLine,
  countReasons,
  isAuthBroken,
  diagnoseEmptyBody,
  diagnoseBadBody,
  formatGhCall,
  jitterMs,
  linkedPrNote,
  parseCommentBatch,
  parseGhInclude,
  pickLinkedPullRequests,
  pickSuggestion,
  repoBadges,
  repoStructureNote,
  retryAfterMs,
  stalenessNote,
  stateReasonNote,
  throttleDelayMs,
} from './gh-format.js'

export function msUntilActiveWindow(spec, now = new Date()) {
  const segments = parseActiveHours(spec)
  if (!segments || segments.length === 0) return 0
  const curMin = now.getHours() * 60 + now.getMinutes()
  if (segments.some((segment) => insideActiveSegment(segment, curMin))) return 0
  const curSec = now.getSeconds()
  const waits = segments.map((segment) => {
    let diffMin = segment.start - curMin
    if (diffMin <= 0) diffMin += 24 * 60
    return Math.max(1000, diffMin * 60 * 1000 - curSec * 1000)
  })
  return Math.min(...waits)
}

export function nextWaketimeAt(wakeTimes, cap, now = Date.now()) {
  const times = pruneWakeTimes(wakeTimes, now).sort((a, b) => a - b)
  const n = Math.max(1, Number(cap) || 6)
  if (times.length < n) return now
  const freeing = times[times.length - n]
  return freeing + 60 * 60 * 1000
}

export function sessionWakesLastHour(entries, sessionId, now = Date.now()) {
  if (!sessionId) return 0
  const list = Array.isArray(entries) ? entries : Object.values(entries || {})
  let total = 0
  for (const entry of list) {
    if (!entry || entry.sessionId !== sessionId) continue
    total += pruneWakeTimes(entry.wakeTimes, now).length
  }
  return total
}

export function mergeWakeTexts(parts, options = {}) {
  const list = (Array.isArray(parts) ? parts : []).filter((t) => typeof t === 'string' && t.trim())
  if (list.length === 0) return ''
  if (list.length === 1) return list[0]
  const seenCriteria = new Set()
  const seenGoal = new Set()
  const trimmed = list.map((text) => {
    let out = text
    const criteriaAt = out.indexOf('【完成标准】')
    if (criteriaAt >= 0) {
      const block = out.slice(criteriaAt)
      if (seenCriteria.has(block)) out = out.slice(0, criteriaAt).replace(/[\s]+$/, '')
      else seenCriteria.add(block)
    }
    out = out
      .split(String.fromCharCode(10))
      .filter((line) => {
        if (!line.startsWith('本条目主理目标：')) return true
        if (seenGoal.has(line)) return false
        seenGoal.add(line)
        return true
      })
      .join(String.fromCharCode(10))
    return out
  })
  // 尾巴必须是**行首**的「接下来：」。旧写法用 indexOf，把标题/引文正文里出现的
  // 「接下来：」也当成收尾块 —— 合并时那之后的图片路径会被截掉（审计复现：两条唤醒
  // 合并后 one.png 还在、two.png 静默消失），陌生人可控的 issue 标题就能触发。
  const tailIndex = (text) => {
    const match = /^接下来：/m.exec(text)
    return match ? match.index : -1
  }
  const tailBlock = (() => {
    for (const text of trimmed) {
      const at = tailIndex(text)
      if (at >= 0) return text.slice(at).replace(/[\s]+$/, '')
    }
    return ''
  })()
  const stripped = trimmed.map((text) => {
    const at = tailIndex(text)
    return at < 0 ? text : text.slice(0, at).replace(/[\s]+$/, '')
  })

  const brandName = normalizeBrandName(options && options.brandName)
  const head = '【' + brandName + '】这一小段时间内有 ' + list.length + ' 处变化，合并成一条：'
  const body = stripped.map((text, i) => String.fromCharCode(10, 10) + '—— 第 ' + (i + 1) + ' 处 ——' + String.fromCharCode(10) + text).join('')
  return head + body + (tailBlock ? String.fromCharCode(10, 10) + tailBlock : '')
}

export function shouldRunCleanup({ count = 0, keepCount = 5, lastRunAt = 0, now = Date.now(), intervalMs = 10 * 60 * 1000 } = {}) {
  const total = Number(count) || 0
  const cap = Math.max(1, Number(keepCount) || 5)
  if (total > cap) return { run: true, reason: 'over-cap' }
  const last = Number(lastRunAt) || 0
  if (last > 0 && now - last < Number(intervalMs)) return { run: false, reason: 'throttled' }
  return { run: true, reason: 'interval' }
}

export function pushEvent(events, event, max = 20) {
  const list = Array.isArray(events) ? events.slice() : []
  const limit = Math.max(1, Number(max) || 20)
  if (!event || typeof event !== 'object' || !event.kind) return list.slice(-limit)
  const at = event.at || new Date().toISOString()
  const next = {
    at,
    since: at,
    kind: String(event.kind).slice(0, 24),
    text: String(event.text || '').slice(0, 160),
  }
  const last = list[list.length - 1]
  if (last && last.kind === next.kind && last.text === next.text) {
    last.at = next.at
    last.count = (Number(last.count) || 1) + 1
    if (!last.since) last.since = last.at // 老数据补一个，免得显示成"持续 0 分钟"
    return list.slice(-limit)
  }
  list.push(next)
  return list.slice(-limit)
}

export function durationText(sinceIso, untilIso) {
  const from = Date.parse(String(sinceIso || ''))
  const to = Date.parse(String(untilIso || ''))
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return ''
  const minutes = Math.floor((to - from) / 60000)
  if (minutes < 1) return '不到 1 分钟'
  if (minutes < 60) return minutes + ' 分钟'
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? hours + ' 小时 ' + rest + ' 分' : hours + ' 小时'
}

export function silentStreak({ previousWakeAt, lastAckedAt, previousStreak = 0 } = {}) {
  const streak = Math.max(0, Number(previousStreak) || 0)
  const wakeAt = Date.parse(String(previousWakeAt || ''))
  if (!Number.isFinite(wakeAt)) return streak // 还没唤醒过：保持原状
  const ackAt = Date.parse(String(lastAckedAt || ''))
  if (Number.isFinite(ackAt) && ackAt >= wakeAt) return 0
  return streak + 1
}

export function summarizeByRepo(watchers) {
  const list = Array.isArray(watchers) ? watchers.filter((w) => w && w.repo) : []
  const groups = new Map()
  for (const watcher of list) {
    const repo = String(watcher.repo)
    const group = groups.get(repo) || { repo, count: 0, lastWake: null, lastPoll: null, silentWakes: 0, errors: 0, enabled: 0, badges: [] }
    group.count += 1
    if (watcher.enabled !== false) group.enabled += 1
    if (watcher.lastWake && (!group.lastWake || String(watcher.lastWake) > String(group.lastWake))) group.lastWake = watcher.lastWake
    if (watcher.lastPoll && (!group.lastPoll || String(watcher.lastPoll) > String(group.lastPoll))) group.lastPoll = watcher.lastPoll
    group.silentWakes = Math.max(group.silentWakes, Number(watcher.silentWakes) || 0)
    if (watcher.lastError || watcher.poll === 'boot-miss' || watcher.poll === 'stalled') group.errors += 1
    for (const badge of repoBadges(watcher.repoAccess) || []) {
      if (!group.badges.some((b) => b.text === badge.text)) group.badges.push(badge)
    }
    groups.set(repo, group)
  }
  const weight = (g) => (g.errors > 0 ? 0 : g.silentWakes >= 2 ? 1 : 2)
  return [...groups.values()].sort((a, b) => (weight(a) - weight(b)) || a.repo.localeCompare(b.repo))
}

/**
 * 寻址：给定一个事件与一组规则，决定该唤醒哪个会话。
 *
 * 为什么放在 watch.js 而不是新开一个 `session-routing.js`：这个函数回答的问题
 * 「一条守该不该叫醒、叫醒谁」与 `decideWake` / `filterReason` / `splitBatch` 是**同一个变化原因**
 * —— 唤醒判定。按变化原因切房，不是按技术分层切。
 *
 * 纯函数：不读 env、不联网、不碰状态。规则是**有序数组**，首个命中即返回
 * （不枚举「四级」—— 有序数组 + 首个命中已经表达了优先级，枚举不产生新能力）。
 *
 * 三级规则（按顺序匹配）：
 * 1. `explicit`：人工显式绑定，`{ kind:'explicit', sessionId }`，无 pattern，永远命中；
 * 2. `pattern` ：`{ kind:'pattern', match:'<正则源码>', sessionId }`，对着 `subject` 匹配；
 * 3. `llm`    ：`{ kind:'llm', candidates:[...] }` —— **房只把候选透出**，选哪个由预设做。
 *    房不调模型：纯函数不能联网，这是本仓「纯函数房不得读 env、不得联网」的公理。
 *
 * 未命中时返回 `{ targetSessionId:null, candidates }`，由调用方写入「未路由收件箱」——
 * 绝不静默丢弃（`filteredLog` 只有 5 条滑动窗口，塞进去三轮就被挤没了）。
 *
 * @param {{subject?:string, rules?:Array, candidates?:Array<string>}} input
 * @returns {{targetSessionId:string|null, ruleId:string|null, reason:string, candidates:string[]}}
 */
export function resolveTarget(input = {}) {
  const subject = typeof input.subject === 'string' ? input.subject : ''
  let regexSpentMs = 0
  const rulesRaw = Array.isArray(input.rules) ? input.rules : []
  const candidates = Array.isArray(input.candidates)
    ? input.candidates.filter((id) => typeof id === 'string' && id.trim() !== '')
    : []
  const rules = rulesRaw
  // 规则条数也要卡上限。
  //
  // 每条规则的正则执行有 250ms 熔断，但**熔断本身不是免费的**：
  // 一条会被熔断的规则固定烧满 250ms。双盲 A 组 2026-12-04 实测：
  //   150 条规则（payload 仅 8.5KB）→ 冻结 38.3 秒；**913 字节就能冻结 4.1 秒**。
  // 也就是说「给每条规则设上限」不足以防冻死 —— 得给整次调用设上限。
  //
  // 正常分派规则表是个位数到几十条。超出一律拒绝，并在回执里说清楚，
  // 而不是默默只跑前 N 条（那样用户会以为后面那些「检查过但没命中」）。
  if (rulesRaw.length > RULES_MAX) {
    return {
      targetSessionId: null,
      ruleId: null,
      reason: 'too-many-rules',
      candidates,
      skipped: [],
      why: 'too-many-rules',
      whyText: '这次传了 ' + rulesRaw.length + ' 条规则，超过上限 ' + RULES_MAX
        + ' 条。逐条执行正则的最坏耗时是按条数乘出来的，所以整批拒绝。'
        + '把规则收敛到 ' + RULES_MAX + ' 条以内再调一次。',
    }
  }
  let llmFallback = null
  let defaultFallback = null
  // 被跳过的规则要留原因，否则用户看到「没有任何规则命中」会去改一条本来正确的规则。
  // 典型静默失效（双盲 A 组实测）：规则被 ReDoS 防护拒了、subject 超长不喂正则、
  // 漏写 match 变成全匹配 —— 三种都不吭声。
  const skipped = []

  // ── 第一趟：只找 explicit ──────────────────────────────────────
  //
  // **必须单独一趟。** 原来 explicit 和其它规则混在同一个 for 里「首个命中即 return」，
  // 于是 pattern 排在 explicit 前面时，pattern 先命中就返回了，explicit 永远不会被求值
  // —— 「explicit 优先级最高」这句是假的，谁赢只取决于数组顺序（双盲 B 组 2026-12-04 实测）。
  //
  // 后果不是文案问题：Hub 预设按描述把「人工指定的会话」排在规则表后面时，
  // A 项目的事件会被送进 B 会话，而 A 侧没有任何留痕。
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    if (!rule || typeof rule !== 'object' || rule.kind !== 'explicit') continue
    const ruleId = typeof rule.id === 'string' && rule.id ? rule.id : 'rule-' + index
    const target = typeof rule.sessionId === 'string' ? rule.sessionId.trim() : ''
    if (!target) continue
    return { targetSessionId: target, ruleId, reason: 'explicit', candidates, skipped }
  }

  // ── 第二趟：pattern / default / llm，按数组顺序「首个命中即返回」 ──
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    if (!rule || typeof rule !== 'object') continue
    const ruleId = typeof rule.id === 'string' && rule.id ? rule.id : 'rule-' + index
    // explicit 已在第一趟处理过，这里跳过
    if (rule.kind === 'explicit') continue
    // 2) 正则：坏正则**跳过而不是抛错** —— 一条写错的规则不该让整个轮询停摆
    if (rule.kind === 'pattern') {
      if (!subject) continue
      const pattern = String(rule.match || '')
      // H3 修复（双盲 A 组实测）：原来缺 match / match 为 null / 为 0 / 为空串时，
      // `new RegExp('')` 是**空正则，匹配一切** —— 一条漏写字段的规则会把所有事件
      // 都路由到它身上，而且 targetSessionId 非空所以不进收件箱，用户看到「一切正常」。
      // 规则没有匹配式就是没有规则，必须显式跳过并留下原因。
      if (!pattern.trim()) { skipped.push({ ruleId, reason: 'missing-match' }); continue }
      // 形态检查放在编译之前：不安全形态直接不编译也不执行。
      const unsafe = isUnsafePattern(pattern)
      if (unsafe) { skipped.push({ ruleId, reason: unsafe.reason }); continue }
      // 超长 subject 不喂给正则（防 ReDoS），但**要说出来**，否则用户只会觉得「正则不好使」。
      if (subject.length > PATTERN_SUBJECT_MAX) { skipped.push({ ruleId, reason: 'subject-too-long' }); continue }
      let re
      try {
        re = new RegExp(pattern)
      } catch {
        skipped.push({ ruleId, reason: 'bad-regex' })
        continue
      }
      // ReDoS 防护：subject 是外部输入（仓库名/issue 标题/群消息），规则是用户写并持久化的。
      //
      // **这里用运行时熔断，不再靠形态判据。** 理由见 isUnsafePattern 上方的长注释：
      // 静态形态判据被独立双盲打穿七次，最后一轮实测证明「锚点数」这类静态指标
      // 无法区分 `(?:#\d+)+`（0ms）与 `(.*a){12}b`（>3000ms）——它们锚点数相同。
      // 既然静态判断在原理上做不到，就让它**真的跑一次，但有时间上限**。
      //
      // vm.Script 的 timeout 能中断同步的 C++ 正则回溯（实测：8 个攻击形态全部在
      // 250ms 被掐断，正常规则 0–1ms 跑完）。超时按不安全处理，绝不放行。
      //
      // **但熔断不是免费的**：一条会被熔断的规则固定烧满 250ms。
      // 所以除了每条的上限，还要有**整次调用的总预算** —— 否则 N 条坏规则
      // 就是 N × 250ms 的串行冻结（双盲 A 组实测：150 条规则 8.5KB payload → 38.3 秒；
      // 913 字节就能冻结 4.1 秒）。超预算后剩下的规则一律标 `budget-exhausted`，
      // 不静默跳过 —— 用户要知道「后面那些没检查」。
      const budgetLeft = REGEX_BUDGET_MS - regexSpentMs
      if (budgetLeft <= 0) {
        skipped.push({ ruleId, reason: 'budget-exhausted' })
        continue
      }
      const t0Rule = Date.now()
      const verdict = safePatternTest(pattern, subject, Math.min(250, budgetLeft))
      regexSpentMs += Date.now() - t0Rule
      if (!verdict.ok) { skipped.push({ ruleId, reason: verdict.reason }); continue }
      if (!verdict.hit) {
        // **评估过但不命中** 也要留痕（取经 A4：分派结果带「命中/落选规则」）。
        //
        // 以前只记「无法评估」的规则（正则危险、subject 超长、缺 match），
        // 「跑过了、没匹配上」直接 continue —— 于是用户看到 skipped=[] 而没派出去，
        // 会以为「没有任何规则被检查过」，实际是全部检查过、全都没中。
        // 这两件事的补救动作完全不同：前者去补规则，后者去改正则。
        //
        // 只记 ruleId 与一条固定原因，不把 pattern 原文回显（可能很长，也可能含敏感片段）。
        skipped.push({ ruleId, reason: 'pattern-missed' })
        continue
      }
      const target = typeof rule.sessionId === 'string' ? rule.sessionId.trim() : ''
      if (!target) continue
      return { targetSessionId: target, ruleId, reason: 'pattern', candidates, skipped }
    }
    // 3) 默认执行者：前两类都没命中就交给它（取经 codeg 的 delegation-agent-defaults）。
    // 与 llm 的区别：llm 是「候选池，让模型挑」，default 是「人已经挑好了，别再问」。
    // 所以 default 必须**排在 llm 前面** —— 人明确指定过的目标，不该再让模型去猜。
    // 但同一个数组里出现多条 default 时只认第一条（幂等，不追后者）。
    if (rule.kind === 'default') {
      const target = typeof rule.sessionId === 'string' ? rule.sessionId.trim() : ''
      if (!target) continue
      if (defaultFallback) continue
      defaultFallback = { ruleId, sessionId: target }
      continue
    }
    // 4) LLM：房只透出候选，不做选择。
    // **不能 return**：以前这里直接返回，导致 `[llm, explicit]` 里的 explicit 永不被求值
    // （LLM 吞掉其后所有规则，实测确认）。语义应是「前面都没命中，才轮到 LLM」，
    // 所以只记住这个候选池，继续看后面有没有更明确的规则。
    if (rule.kind === 'llm') {
      const pool = Array.isArray(rule.candidates) && rule.candidates.length ? rule.candidates : candidates
      if (!pool.length) continue
      if (!llmFallback) llmFallback = { ruleId, candidates: pool }
      continue
    }
  }
  // 规则都没给出明确目标：先落到人设的默认执行者，再落到 LLM 候选池。
  // 顺序不能反：default 是**人已经决定过的**，llm 是**还没决定**。
  if (defaultFallback) {
    return { targetSessionId: defaultFallback.sessionId, ruleId: defaultFallback.ruleId, reason: 'default', candidates, skipped }
  }
  if (llmFallback) {
    return { targetSessionId: null, ruleId: llmFallback.ruleId, reason: 'llm', candidates: llmFallback.candidates, skipped }
  }
  return { targetSessionId: null, ruleId: null, reason: 'unrouted', candidates, skipped }
}

/** 喂给用户正则的 subject 长度上限：超过按不命中处理（外部输入不能无限长）。 */
export const PATTERN_SUBJECT_MAX = 512
// 分派规则 pattern 的长度上限。
//
// 为什么要有：isUnsafePattern 是 O(n²)（每个 ')' 都切一次分组体），128KB 输入 38 秒。
// 规则是人工写的一行匹配式，正常几十到几百字节。超长一律拒绝，不给它进 O(n²) 的机会。
// 与 PATTERN_SUBJECT_MAX（subject 上限 512）是两道独立的闸：一个限规则，一个限输入。
export const PATTERN_MAX = 2000

// 一次 hub_route 调用里允许的规则条数上限。
//
// 为什么：每条规则的正则执行有 250ms 熔断，但熔断不是免费的——一条会被熔断的规则
// 固定烧满 250ms。实测 150 条规则（payload 仅 8.5KB）冻结 38.3 秒，913 字节就能冻结 4.1 秒。
// 所以「给每条规则设上限」不足以防冻死，得给整次调用的规模设上限。
// 正常分派规则表是个位数到几十条，200 是很宽松的上界。
export const RULES_MAX = 200

// 一次 hub_route 调用里，所有正则执行加起来的**总时间预算**（毫秒）。
//
// 光给「每条规则 250ms」不够：N 条坏规则就是 N × 250ms 的串行冻结。
// 实测 150 条规则（payload 仅 8.5KB）冻结 38.3 秒；**913 字节就能冻结 4.1 秒**。
// 一个正常的分派调用里，所有规则加起来应该在几十毫秒内跑完；
// 500ms 是很宽松的上界，同时也把最坏冻结时间钉在 0.5 秒而不是几十秒。
export const REGEX_BUDGET_MS = 500
/**
/**
 * 一个正则是不是有灾难性回溯风险。返回 null（安全）或 { reason }（不安全）。
 *
 * 为什么不再用「正则套正则」（2026-12-04 双盲 A 组实证）：
 * 原来两条判据是 `\([^)]*[+*][^)]*\)[+*]` 与 `\([^)]*\|[^)]*\)[+*{]`，
 * 而 `[^)]*` **不能跨越右括号** —— 只要多包一层括号，两条判据整体失效：
 *
 *   `((a+))+b`   原生正则实测 90655ms，期间宿主事件循环 0 次触发
 *   `(?:(a+))+b` 98614ms
 *
 * 规则是用户写并持久化的，subject 是外部输入（仓库名/issue 标题/群消息）。
 * 一条写歪的规则能让整个宿主所有会话同步冻结两分钟。所以改成
 * **按括号层级逐字符扫描**，不靠正则套正则。
 *
 * 同时修掉另一头的误伤：`(feat|fix)+` 这类迭代分支互不相同、都不为空，
 * 原生正则 1ms 跑完，却被原来"组内有 | 就拒绝"一刀切掉。现在只在交替**真有风险**时拒绝：
 * 存在空分支（`(a|)+`）或分支重复（`(a|a)+`）。
 */
/**
 * 组内容在匹配失败时，有没有「定长锚点」可以快速止损。
 *
 * 为什么需要它：`(x+)+y` 里组内容是 `x+` —— 能吃掉任意数量的 x，失败时引擎要穷举
 * 「从哪里断开」，n 个字符就是 2^n 条路径。实测 40 个字符阻塞 79.8 秒。
 * 而 `(ab+)+y` 里的 `a` 是**定长字面量**，失败时能立刻定位，实测 0ms。
 *
 * 判据：把变长原子全部剥掉后**剩下为空**，就说明完全没有锚点。
 *   变长原子 = 字符类 [...] | 转义类 \w \d \s \W \D \S | 点号 .
 *   定长锚点 = 普通字母数字（字面量）
 *
 * 抽成独立导出函数的理由：这个判据我改错三次、一次比一次绕，埋在闭包里既没法单测
 * 也没法一眼看清。独立之后可以直接对着它写用例。
 *
 * @param {string} body 分组内容（不含外层括号），如 "x+" / "ab+" / "[a-z]+" / ".+"
 * @returns {boolean} true = 没有任何定长锚点（危险）
 */
export function groupHasNoLiteralAnchor(body) {
  const text = String(body || '')
  // 反复剥离，直到不再变化 —— 因为剥掉外层结构后会露出新的量词与括号。
  //   `((a+))` → 剥括号 → `(a+)` → 剥括号 → `a+` → 剥量词 → `a`
  // 单趟剥离会停在 `a+`，`+` 不是字母数字，于是被误判成「有锚点」。
  let rest = text
  for (let round = 0; round < 8; round += 1) {
    const before = rest
    rest = rest.replace(/[+*](?:\?|\+)?$/, '')
    rest = rest.replace(/\[[^\]]*\]/g, '')
    rest = rest.replace(/\\[wdsWDS]/g, '')
    rest = rest.replace(/\./g, '')
    // 括号不是锚点：`(a+)` 的括号只是分组，内层 `a+` 依然能吃任意长度。
    // `((a+)){4}q` 就是这么漏掉的 —— 外层 body 是 `(a+)`，光看字符以为「有括号所以有结构」。
    rest = rest.replace(/\(\?:/g, '').replace(/\(\?<[^>]*>/g, '').replace(/[()]/g, '')
    if (rest === before) break
  }
  // 剥干净了 → 完全没有锚点
  if (rest === '') return true
  // 只剩单个字母数字 → 它自己就能吃掉任意长度（`x+` 的 x），仍算无锚点。
  // 真正的锚点需要两个及以上定长字符（`ab+` 的 ab、`issue-\d+` 的 issue-），
  // 或者一个符号（`(?:#\d+)+` 的 #，只匹配一个字面字符，实测 0ms）。
  return /^[A-Za-z0-9]+$/.test(rest) && rest.length <= 1
}

/**
 * 在**有执行时间上限**的沙箱里跑一次正则匹配。
 *
 * 这是 ReDoS 防护的**最后一道、也是唯一可靠的一道**。
 *
 * ## 为什么不能靠形态判据
 *
 * 从 2.0.69 到 2.0.85，那个形态判据被独立双盲打穿**七次**。前六次我都在补枚举
 * （多包一层括号 / `{n}` 有界重复 / `?` 也是量词 / 点号原子 …），每次都说「这次全拦住了」。
 *
 * 第七次的实测给出了决定性证据：**静态指标根本无法区分**
 *
 * | pattern | 「锚点数」 | 实测耗时 |
 * |---|---|---|
 * | `(?:#\d+)+` | 1 | 0ms |
 * | `(.*a){12}b` | 1 | **>3000ms** |
 *
 * 两者锚点数相同，一个安全一个能冻死宿主。这不是「第 N 个漏掉的形态」，
 * 而是**「用静态形态预测回溯耗时」这件事本身不成立**。
 *
 * ## 所以改成运行时熔断
 *
 * `vm.Script` 的 `timeout` 能中断同步的 C++ 正则回溯。实测（250ms 上限）：
 *   - 8 种攻击形态（含 7 轮双盲发现的所有族）**全部在 250ms 被掐断**
 *   - 正常规则（`repo:acme/.*`、`issue-\d+`、`(p1|p2)+`、`(?:#\d+)+` 等）**0–1ms 跑完**
 *
 * 判据从「猜这个形态危不危险」变成「真的跑一次，超时就算危险」——
 * 不再依赖我是否想到了某个绕过。
 *
 * ## 代价（铁律 13 核算）
 *
 * 每次正则匹配多一次 vm 上下文创建，正常规则实测 0–1ms（远低于一次 gh API 调用）。
 * 超时上限 250ms：即使规则真的有病，最多损失 250ms 而不是 105 秒。
 *
 * 被拒绝的形态：无法在 250ms 内判定的规则。用户会收到 `pattern-timeout` 原因 ——
 * 这比「宿主冻结两分钟、所有会话停摆」好得多。
 *
 * @param {string} pattern 用户写并持久化的规则正则
 * @param {string} subject 外部输入（仓库名 / issue 标题 / 群消息）
 * @param {number} [timeoutMs] 熔断阈值
 * @returns {{ok: true, hit: boolean} | {ok: false, reason: string}}
 */
export function safePatternTest(pattern, subject, timeoutMs = 250) {
  try {
    const script = new vm.Script(
      'new RegExp(' + JSON.stringify(String(pattern)) + ').test(' + JSON.stringify(String(subject)) + ')',
      { filename: 'superagent-pattern-guard' },
    )
    const hit = script.runInNewContext(Object.create(null), { timeout: timeoutMs })
    return { ok: true, hit: hit === true }
  } catch (error) {
    const message = String((error && error.message) || error)
    // 超时 = 这条正则会吃掉超过预算的时间，按不安全处理，绝不放行
    if (/timed?\s*out|Script execution/i.test(message)) return { ok: false, reason: 'pattern-timeout' }
    return { ok: false, reason: 'bad-regex' }
  }
}

export function isUnsafePattern(pattern) {
  const s = String(pattern || '')
  if (!s) return null
  // **先卡长度，再谈形态。**
  //
  // 这个函数是 O(n²)：每遇到一个 ')' 都要 `s.slice(group.start + 1, i)` 切一次分组体。
  // 双盲 A 组 2026-12-04 实测（全是同步 JS，不经过 vm，所以熔断拦不住）：
  //   2 001 字节 → 9ms；8 001 → 124ms；32 001 → 2 002ms；**128 001 → 38 438ms**
  // 期间 10ms 心跳 0 次 —— 宿主所有会话停摆 38 秒。
  //
  // 上一轮我把正则执行改成 vm 熔断，但**忘了这道静态检查在熔断之前跑**，
  // 于是「防冻死的护栏自己成了冻死的原因」。这类「防护本身成为新的攻击面」
  // 是同一个函数里第二次发生（第一次是 2.0.87 的枚举法）。
  //
  // 分派规则的 pattern 是人工写的一行匹配式，几百字节就顶天了。
  // 超长一律拒绝 —— 这不是「限制用户」，是「拒绝一个不可能是正常规则的输入」。
  if (s.length > PATTERN_MAX) return { reason: 'pattern-too-long' }
  // 栈里每层记录：组内容起始位置、组内是否出现过量词、组内是否出现过顶层交替
  // **`?` 也是量词**（双盲 C 组实测的打穿点）：
  // 原来只认 `+ * {`，于是 `(a|a?)+b`、`(?:a|a?)+b`、`(a?|a)+b` 全部放行 ——
  // 走真实 hub_route 实测阻塞 17775ms、期间 10ms 心跳 0 次。
  // 这和上一轮「多包一层括号就绕过」是**同一个失败模式**：判据只枚举了一部分形态。
  //
  // 另外 `{n}` 不能一刀切（C 组实测）：`(\d+){2}`、`([a-z]+){2}` 对 400 字符输入是 0ms，
  // 属线性切分不是指数回溯。`(x+){4}` 才会爆。所以按次数分档：n<=2 放行，n>=3 拒绝。
  const quantAt = (str, i) => {
    const c = str[i]
    // 三种语义要分清 —— 混在一起会让判据既漏拦又误伤：
    //   unbounded：重复**次数无上界**（+ * {n,}），叠加才会指数爆炸
    //   optional ：最多一次（?），单独不会爆，但它会让「分支可空」，是 (a|a?)+ 的成因
    //   bounded  ：固定/有很小上界（{2} {1,3}），线性切分，安全
    if (c === '+' || c === '*') return { kind: 'unbounded' }
    if (c === '?') return { kind: 'optional' }
    if (c === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(str.slice(i))
      if (!m) return null
      const lo = Number(m[1])
      const hi = m[2] === undefined ? lo : (m[2] === '' ? Infinity : Number(m[2]))
      // {n,} 是真正无界；{2} / {1,3} 这类上界有限的按 bounded 处理（C 组实测 0ms）。
      // `{2}` 是线性切分（C 组实测 0ms），但 `{4}` 叠加组内量词会爆（实测 >15s）。
      // 所以 n<=2 记 bounded，n>=3 与无界同档。
      // **{n} 固定次数一律安全** —— 实测：
      //   (ab+){3} / (x+){4}y / (x+){10}y / (a+){5} 对 2000 字符输入全部 0ms
      //   对照 (a+)+b 同样输入 786ms
      // 固定次数没有「回溯路径数指数增长」的机制。只有 {n,}（上界无穷）才无界。
      // **{n} 不是无条件的「安全」** —— 我 2.0.71 判断错了，2.0.76 被双盲核心组打穿。
      //
      // 当时的证据是「(x+){4}y 对 2000 字符输入 0ms」。但那用的是**命中**输入。
      // ReDoS 的判据是**不命中**的输入 —— 回溯要穷举所有切分方式才能确认失败，
      // 乘数效应全在这条路径上。实测：
      //
      //   (x+){4}y   不命中 100 字符 1379ms / 200 字符 7149ms / 201+ 字符 >40 秒
      //   (x+){4}y   命中   2000 字符 0ms      ← 我当初测的就是这一行
      //
      // **我的测量方式本身把缺陷测没了。** 这是本轮最该记住的教训：
      // 测 ReDoS 必须用不命中的输入，用命中输入测等于没测。
      const kind = hi === Infinity ? 'unbounded' : 'bounded'
      // 记下上界次数，供外层区分 {2}（多项式）与 {4}（乘数爆炸）。
      const repeatAtMost = hi
      return { kind, end: i + m[0].length - 1, repeatAtMost }
      return { kind, end: i + m[0].length - 1 }
    }
    return null
  }
  const stack = []
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === '\\') { i += 1; continue }            // 转义：跳过下一个字符
    if (ch === '[') {                                 // 字符类整体跳过，里面的 + * | 不算量词
      i += 1
      while (i < s.length && s[i] !== ']') { if (s[i] === '\\') i += 1; i += 1 }
      continue
    }
    if (ch === '(') { stack.push({ start: i, innerQuant: false, innerUnbounded: false, innerBareQuant: false, innerOptional: false, innerAlt: false, altRisky: false }); continue }
    if (ch === ')') {
      const group = stack.pop()
      if (!group) continue
      // 量词可能不止一个字符（`{2}` / `{1,3}`），也可能叠 `a?` 这种，
      // 所以用 quantAt 解析并跳过整个量词串。
      let q = quantAt(s, i + 1)
      let qEnd = i
      let quantified = false
      // 外层是 {n} 时记下 n —— 单独看它「有界」不等于安全：
      // 组内若有无限量词，n 就是回溯路径的乘法器。
      let outerRepeatAtMost = null
      // 外层是否**真正无界**（+ * {n,}）—— 与「被 {n} 凑出来的 quantified」要分开，
      // 否则 {2} 会被当成 + 一样处理，误伤 (d+){2} 这类正常写法。
      let outerUnbounded = false
      while (q) {
        if (q.kind === 'unbounded' || q.kind === 'optional') quantified = true
        if (q.kind === 'unbounded') outerUnbounded = true
        // {n} 的 kind 是 bounded，但它**确实量化了这个组** ——
        // 只把 unbounded/optional 当「被量化」会让 (x+){4}y 连判据都进不去。
        if (q.repeatAtMost !== undefined && q.repeatAtMost > 1) quantified = true
        if (q.repeatAtMost !== undefined && q.repeatAtMost !== Infinity) {
          outerRepeatAtMost = outerRepeatAtMost === null
            ? q.repeatAtMost
            : outerRepeatAtMost * q.repeatAtMost
        }
        qEnd = q.end === undefined ? qEnd + 1 : q.end
        q = quantAt(s, qEnd + 1)
      }
      // 本组自己的顶层交替有没有风险（空分支 / 分支重复）
      let altRisky = false
      let altReason = null
      if (group.innerAlt) {
        // 非捕获组前缀 `?:`、命名组 `?<name>`、断言 `?=`/`?!` 都不是分支内容，
        // 不去掉的话 `(?:a|a?)+` 的第一支会被当成 `?:a`，前缀重叠判定就失效了（C 组实测）。
        let bodyRaw = s.slice(group.start + 1, i)
        bodyRaw = bodyRaw.replace(/^\?(?:[:=!]|<[^>]*>)/, '')
        const branches = bodyRaw.split('|')
        if (branches.some((b) => b === '')) { altRisky = true; altReason = 'empty-branch-repeat' }
        else if (new Set(branches).size !== branches.length) { altRisky = true; altReason = 'duplicate-branch-repeat' }
        else if (branches.some((a, ai) => branches.some((b, bi) => ai !== bi && b.length > a.length && b.startsWith(a)))) {
          // 一个分支是另一个的**前缀**（(a|aa)+）同样会指数回溯 ——
          // 双盲 C 组实测：subject 64 字符时 (a|aa)+b 阻塞 24893ms。
          altRisky = true; altReason = 'overlapping-branch-repeat'
        }
      }
      // 整个组内（含嵌套子组）是否存在风险交替
      const riskyInside = altRisky || group.altRisky
      // 只有**无界**量词叠加才是嵌套爆炸；`{3}` 这种固定次数是线性的。
      // 双盲 C 组实测：`(ab+){3}` 对 400 字符输入 0ms，属误杀。
        // === 组形态标定（所有判据共用）===
        //
        // 实测（全部用**不命中**的大输入 —— 这是 ReDoS 的正确测法）：
        //   (x+){2}y        22ms     安全
        //   (x+){3}y      1123ms     危险
        //   (x+){0,30}b  87218ms     极危险
        //   ([a-z]+){4}! 62053ms     危险
        //   (ab+){3}         0ms     安全（a 锚定）
        //   (?:#\d+)+        0ms     安全（量词后跟 #）
        //   ^(?:[A-Z]+-\d+ )+  0ms   安全（量词后跟 - 和空格）
        //   (?:[^\s]+ ){2,}     0ms  安全（量词后跟空格）
        //   (\d+){2,6}z         0ms  安全（量词后跟 z）
        //
        // 分界交给 groupHasNoLiteralAnchor：剥掉变长原子后剩不下两个定长字符，
        // 就说明这组内容完全没有锚点，失败时必须穷举切分点。
        //
        // 前三次我在这里堆内联正则，一次比一次绕，而且每次都只在「我已想到的形态」上对。
        // 抽成独立纯函数之后，判定本身可以单测，主流程只负责喂 body。
        const body = s.slice(group.start + 1, i).replace(/^\?(?:[:=!]|<[^>]*>)/, '')
        // 不要在这里再判「body 是否以量词结尾」——
        // `((a+)){4}q` 的外层 body 是 `(a+)`，它以 `)` 结尾而非量词，
        // 于是这条多余的检查把它挡在门外（双盲 A 组实测的漏拦）。
        // 结尾形态与变长能力都由 groupHasNoLiteralAnchor 内部统一处理。
        const bareQuantOnly = groupHasNoLiteralAnchor(body)
      if (quantified) {
        // ① 组内已有无界量词，组外再套一个 —— 嵌套量词，回溯指数增长
        // ① 只在**外层无界**时才算嵌套爆炸。外层是 {2}/{2,6} 这类有界重复时，
        //    回看 ①b 的实测标定 —— 它们可能是安全的（\d+){2,6}z 实测 0ms）。
        // ① 外层无界 + 组内无界量词 + 组是裸量词结构 → 嵌套爆炸。
        //    加 bareQuantOnly 是实测标定：没有它，(?:#\d+)+ 这类安全写法会被误杀。
        if (outerUnbounded && (group.innerUnbounded || group.innerBareQuant) && (bareQuantOnly || group.innerBareQuant)) {
          return { reason: 'nested-quantifier' }
        }
        // ①b 外层是有界重复 {n}（n>=3）、组内又有无限量词 —— 同样是乘法器。
        //
        // 但**不能只看 n 和 innerUnbounded**，实测标定（不命中大输入）：
        //   (x+){2}y      22ms      ← 安全（n<3）
        //   (x+){3}y    1123ms      ← 危险
        //   (x+){0,30}b 87218ms     ← 极危险（上界 30）
        //   (ab+){3}       0ms      ← 安全：组内 a 锚定了起点
        //   (\d+){2,6}z    0ms      ← 安全：量词后有 z 锚定
        //
        // 分界：组内容**整个**就是一个「原子+量词」——既以裸量词开头、又以量词收尾。
        // 此时每次外层重复都要重新枚举该原子的所有切分点 → 幂次级回溯。
        // 组内只要还有别的字符（ab+ 的 a、[A-Z]+-\d+ 的连字符）就有锚点，能快速失败。
        if (outerRepeatAtMost !== null && outerRepeatAtMost >= 3
          && (group.innerUnbounded || group.innerBareQuant) && bareQuantOnly) {
          return { reason: 'nested-quantifier' }
        }
        // ② 组内有风险交替（含从子组继承来的）—— 量化后同样指数回溯。
        //    只判本组顶层是不够的：`((a|a))+b` 的外层组自己没写 |，
        //    风险在里层，但它被量化后一样会爆（双盲 A 组实测 >8 秒）。
        if (riskyInside) return { reason: altReason || 'nested-alt-repeat' }
      }
      // 被量化过的组，对更外层等价于「内含量词 / 内藏风险交替」——
      // 这正是「多包一层括号就能绕过旧判据」的根因，现在向父层冒泡。
      const parent = stack[stack.length - 1]
      if (parent) {
        if (quantified) parent.innerQuant = true
        if (group.innerQuant) parent.innerQuant = true
        if (group.innerUnbounded) parent.innerUnbounded = true
        // ((a+))+b 这类「多包一层」：内层 (a+) 是裸量词且被量化，
        // 外层再套量词时同样爆炸。把「内藏裸量词」也向父层冒泡。
        if (group.innerBareQuant) parent.innerBareQuant = true
        // 注意：**不看 quantified**。((a+))+b 里内层 (a+) 自己没被量化，
        // 但外层量化它时一样爆炸 —— 「内藏裸量词」要在组关闭时无条件冒泡，
        // 由外层自己决定「我有没有被量化、要不要因此判险」。
        if (bareQuantOnly) parent.innerBareQuant = true
        if (group.innerOptional) parent.innerOptional = true
        if (group.innerAlt) parent.innerAlt = true
        if (riskyInside) parent.altRisky = true
      }
      continue
    }
    const top = stack[stack.length - 1]
    if (!top) continue
    if (ch === '+' || ch === '*' || ch === '?' || ch === '{') {
      const one = quantAt(s, i)
      if (one) {
        top.innerQuant = true
        // 只有真正无界的才让「外层量化」变危险；(ab+){3} 里的 + 作用在 b 上，
        // 整个组只重复 3 次，是线性的 —— 不能算成嵌套（C 组实测误伤）。
        if (one.kind === 'unbounded') top.innerUnbounded = true
        if (one.kind === 'optional') top.innerOptional = true
      }
      continue
    }
    if (ch === '|') { top.innerAlt = true; continue }
  }
  return null
}

/**
 * 收件箱里的同一条事件算不算「重复」：同一个 subject + 同一个 reason。
 *
 * 为什么要去重：一个持续变化的源（同一 repo 连续 push）会产出大量 subject 相同的事件，
 * 50 条上限被同类噪音挤满之后，真正需要人看的条目就进不来了 ——
 * 那等于「收件箱还在，但有用的东西进不来」，比直接丢弃更难发现。
 */
export function unroutedKey(record) {
  if (!record || typeof record !== 'object') return ''
  const SEP = String.fromCharCode(0)
  // 用 ?? 而不是 || —— 双盲核心组 2026-12-04 指出：`subject: 0` 是 falsy，
  // 会被 `||` 折成空串，于是与 `subject: ''` 得到同一个去重 key。
  // subject 正常都是字符串，属理论边界；但这个函数被三处依赖，用 ?? 更稳。
  const subject = String(record.subject ?? '')
  const reason = String(record.reason ?? '')
  // 去重身份只有两段：subject + reason。**不能带时间**。
  // 带时间（哪怕只到分钟）会让同一条事件的每次出现都变成新条目 ——
  // 去重就完全失效了，实测同一 subject 隔一分钟就是 2 条。
  //
  // 那「同仓库不同 issue 会被合并」怎么办？那要靠 subject 自己带编号：
  // subject 是调用方给的**事件标识**，`repo:acme/x#42` 与 `repo:acme/x#43` 天然不同。
  // 如果调用方只给到仓库级，那它们本来就是「同一来源的连续动静」，合并是对的。
  return subject + SEP + reason
}

/**
 * 给收件箱条目补一句「为什么没派出去」，以及当时的候选池快照。
 *
 * 为什么需要（2026-12-03 取经外部产品）：
 *   Intercom 给未分派会话一个**封闭枚举的原因** + live pool state（总人数 / away 数 /
 *   满容量数 / 当前合格数），分派成功后原因自动清除，保留 30 天供「为什么卡了 4 小时」。
 *   我们原来只有一个机器码 `reason: 'unrouted'`，用户看到条目也判断不出是
 *   「规则没配」「配了但会话不在」还是「会话都在忙」—— 三种下一步动作完全不同。
 *
 * 纯函数：只根据 decision 与候选池算出可读原因，不读状态、不写任何东西。
 *
 * @param {{reason?: string, ruleId?: string|null, candidates?: string[], rejectedTarget?: string}} decision
 * @param {{knownSessions?: number, liveSessions?: number, inFlight?: number}} [pool]
 */
export function unroutedExplain(decision, pool) {
  const d = decision && typeof decision === 'object' ? decision : {}
  const reason = String(d.reason || '')
  const candidates = Array.isArray(d.candidates) ? d.candidates : []
  const p = pool && typeof pool === 'object' ? pool : {}
  const live = Number.isFinite(Number(p.liveSessions)) ? Number(p.liveSessions) : null
  const known = Number.isFinite(Number(p.knownSessions)) ? Number(p.knownSessions) : null

  let code = 'no-rule'
  let text = ''
  if (reason === 'llm') {
    // llm 走到收件箱只有一种情况：预设拿了候选却挑不出来（或显式 record:true）。
    code = 'llm-undecided'
    text = '交给了 LLM 从候选里挑，但没有挑出目标 —— 要么补一条更明确的规则，要么人工指定'
  } else if (d.rejectedTarget) {
    // 规则算出了目标、那个会话不可达。
    code = 'target-unreachable'
    // rejectedTarget 是 { sessionId, reason } 对象 —— 直接 String() 会输出 [object Object]，
    // 用户看到的是一句没有信息量的废话。取它真正有用的两个字段。
    // 兼容两种形态：对象 {sessionId, reason}，或早期版本直接给的字符串。
    const rtRaw = d.rejectedTarget
    const rt = rtRaw && typeof rtRaw === 'object' ? rtRaw : { sessionId: rtRaw }
    const rtId = String(rt.sessionId || '(未知)')
    const rtWhy = String(rt.reason || '').trim()
    text = '规则命中了，但目标会话 ' + rtId + ' 不可达'
      + (rtWhy ? '（' + rtWhy + '）' : '')
      + ' —— 重建那个会话，或改规则指向活着的会话'
  } else if (candidates.length === 0) {
    code = 'no-candidate'
    text = known === 0
      ? '还没有任何会话配过守 —— 先在一个会话里 watch_start，它才会成为候选'
      : '没有可派的目标（候选池为空）—— 补候选会话，或补一条显式绑定规则'
  } else {
    code = 'rule-missed'
    text = '有 ' + candidates.length + ' 个候选，但没有任何规则命中这条事件 —— 补规则，或人工指定'
  }

  const snapshot = {
    candidates: candidates.length,
    ...(known === null ? {} : { knownSessions: known }),
    ...(live === null ? {} : { liveSessions: live }),
  }
  return { code, text, pool: snapshot }
}

/**
 * 推一条进收件箱并去重（纯函数）：同 key 只保留**最新那条**（更新它的 at 与次数）。
 *
 * 与 `pushUnrouted` 的区别：那个只做「追加 + 截断」，用于合并磁盘与内存两份；
 * 这个是「写入一个新事件」，要承担去重与计数，避免同一 subject 刷屏。
 */
export function pushUnroutedDedup(list, record, max = UNROUTED_MAX) {
  const out = Array.isArray(list) ? list.slice() : []
  const key = unroutedKey(record)
  if (!key) return pushUnrouted(out, record, max)
  const at = out.findIndex((row) => unroutedKey(row) === key)
  if (at >= 0) {
    const prev = out[at]
    // 重复出现：更新内容与计数，并**移到末尾** —— 末尾代表「最近还在动」。
    // 以前保留原位置，配上「超限丢头部」的截断规则，就会出现：
    // 一个仍在活跃的事件因为位置靠前而被丢掉，反而留下更旧的条目（实测确认）。
    const next = { ...prev, ...record, seenCount: (Number(prev.seenCount) || 1) + 1 }
    out.splice(at, 1)
    out.push(next)
    // 去重分支也要按**时间**丢最旧，不能按位置切头部 ——
    // 双盲核心组 2026-12-04 指出这条与我 2.0.73 改的 pushUnrouted 不一致：
    // 位置顺序 != 时间顺序（合并写、并发写、手改都会让两者错位），
    // 实测这条路径会把**最新**的条目丢掉，正好与「绝不静默丢弃」相反。
    if (out.length <= max) return out
    const kept = out.slice().sort((a, b) => {
      const ta = Date.parse(String((a && a.at) || ''))
      const tb = Date.parse(String((b && b.at) || ''))
      return (Number.isFinite(ta) ? ta : -Infinity) - (Number.isFinite(tb) ? tb : -Infinity)
    })
    return kept.slice(kept.length - max)
  }
  return pushUnrouted(out, { ...record, seenCount: 1 }, max)
}

/**
 * 从收件箱里移除若干条（纯函数）：按 `unroutedKey` 匹配，不改入参。
 *
 * 为什么需要「移除」：收件箱只进不出的话，一次误配规则刷进来的几十条噪音
 * 会永久占着位置，用户既处理不掉也看不全 —— 那不是「绝不静默丢弃」，
 * 而是「永不清理」。清理必须由人触发（不自动删），因为只有人知道那条还需不需要看。
 */
export function dropUnrouted(list, subjects) {
  // 按 **subject** 匹配，不是按 unroutedKey。人看到的是 subject（「哪个仓库/哪个来源」），
  // 让他去拼 `subject\u0000reason` 这种内部编码是不合理的；同一 subject 的不同 reason 一起清掉也符合直觉。
  const wanted = new Set((Array.isArray(subjects) ? subjects : [subjects]).map((k) => String(k || '')).filter(Boolean))
  if (wanted.size === 0) return Array.isArray(list) ? list.slice() : []
  return (Array.isArray(list) ? list : []).filter((row) => !wanted.has(String((row && row.subject) || '')))
}

/** 未路由收件箱上限：不能无限长，但必须**明显大于** filteredLog 的 5 条。 */
/**
 * 陈旧 Ticket 扫描（取经客服工单的 SLA 机制，本文档 A2 项）。
 *
 * **纯函数**：不读盘、不写盘、不设定时器。由现有轮询顺带调用一次即可 ——
 * 这就是它「零代价」的全部理由：不新增任何 I/O 与后台任务。
 *
 * 为什么需要它：Ticket 会卡在 in-flight 状态再也不动（执行者崩了、会话删了、
 * 投递失败没人管）。没有这个扫描，用户只能靠「怎么还没动静」的直觉去翻面板；
 * 而面板上那些条目看起来和「正在跑」完全一样。
 *
 * 判据按**状态 × 龄期**，而不是一刀切「超过 N 分钟就报警」：
 *   - 终态（ended / failed / done）永远不算陈旧，它们本来就该停在那
 *   - 其余状态按各自的阈值判，没配就落到默认
 * 阈值留成参数，是为了让调用方按场景调；纯函数本身不猜业务节奏。
 */
export const STALE_DEFAULTS = Object.freeze({
  // 还没开始的，容忍久一点（排队可能正常）
  planned: 30 * 60 * 1000,
  // 在跑的，超过这个时间基本可以认为卡住了
  running: 60 * 60 * 1000,
  // 等输入/被挡住的，等人本来就慢，给更宽
  blocked: 4 * 60 * 60 * 1000,
  waiting: 4 * 60 * 60 * 1000,
})

// 终态：出现在这里的状态一律不报陈旧
export const TERMINAL_TICKET_STATES = Object.freeze(['ended', 'failed', 'done', 'closed', 'cancelled'])

/**
 * @param {Array|Object} tickets  ticket 数组，或 { id: ticket } 映射（两种形态都见过）
 * @param {number} now           当前时间戳（毫秒）—— 由调用方给，保证纯函数可测
 * @param {Object} [thresholds]  覆盖 STALE_DEFAULTS 的部分键
 * @returns {Array<{ticketId:string,status:string,kind:string,sinceMs:number,reason:string}>}
 *          按 sinceMs 降序（最陈旧的在最前）；空数组表示没有陈旧项
 */
export function scanStaleTickets(tickets, now, thresholds = {}) {
  const list = Array.isArray(tickets)
    ? tickets
    : (tickets && typeof tickets === 'object' ? Object.values(tickets) : [])
  const nowMs = Number(now)
  if (!Number.isFinite(nowMs)) return []
  const cfg = { ...STALE_DEFAULTS, ...(thresholds && typeof thresholds === 'object' ? thresholds : {}) }
  const out = []
  for (const t of list) {
    if (!t || typeof t !== 'object') continue
    const status = String(t.status || '').toLowerCase()
    if (!status) continue
    if (TERMINAL_TICKET_STATES.includes(status)) continue
    // 龄期取「最后一次有动静」的时间：updatedAt 优先，退到 createdAt
    // 时间取「最后一次有动静」：updatedAt 优先，**解析不出来**才回退 createdAt。
    //
    // 不能用 `t.updatedAt || t.createdAt` —— 那只挡住空值。`updatedAt: 'not-a-date'`
    // 是非空真值，会被判成「有值」，随后 Date.parse 得 NaN，整条被跳过。
    // 后果是**陈旧项漏报**：目论上它卡了 5 小时，面板上却什么也不显示（双盲 A 组 2026-12-04）。
    // 坏字段不该让整条记录消失，只该让它退回到下一个可用来源。
    const parseStamp = (v) => {
      if (typeof v !== 'string' || !v) return NaN
      const n = Date.parse(v)
      return Number.isFinite(n) ? n : NaN
    }
    const stamp = Number.isFinite(parseStamp(t.updatedAt)) ? parseStamp(t.updatedAt) : parseStamp(t.createdAt)
    if (!Number.isFinite(stamp)) continue
    const sinceMs = nowMs - stamp
    if (!Number.isFinite(sinceMs) || sinceMs <= 0) continue
    const limit = Number.isFinite(Number(cfg[status])) ? Number(cfg[status]) : Number(cfg.running)
    if (!Number.isFinite(limit) || sinceMs <= limit) continue
    out.push({
      ticketId: String(t.id || t.ticketId || ''),
      status,
      kind: 'stale-ticket',
      sinceMs,
      // 说清「多久没动 + 该找谁」，不是只丢一个数字
      reason: '在「' + status + '」状态停了 ' + Math.round(sinceMs / 60000) + ' 分钟'
        + (status === 'running' ? ' —— 执行者可能已中断' : ' —— 可能需要人工推进'),
    })
  }
  out.sort((a, b) => b.sinceMs - a.sinceMs)
  return out
}

export const UNROUTED_MAX = 50

/**
 * 把一条未路由事件推进收件箱（纯函数：返回新数组，不改入参）。
 *
 * 保留策略：最新的在末尾，超出 `max` 丢**最旧**的。
 * 与 `pushFiltered` 的区别：那个是 5 条的调试窗口，这个是给人处理的队列，
 * 所以上限大得多，且记录 `candidates`（当时有哪些会话可选）便于事后判断是不是路由规则缺了。
 */
export function pushUnrouted(list, record, max = UNROUTED_MAX) {
  const out = Array.isArray(list) ? list.slice() : []
  out.push(record)
  const limit = Math.max(1, Number(max) || UNROUTED_MAX)
  if (out.length <= limit) return out
  // 超限按 `at` **丢最旧**，而不是「切掉数组头部」：
  // 插入顺序 ≠ 时间顺序（合并写、并发写、重复事件移动位置都会让两者不一致），
  // 靠位置切会丢掉「其实是最近的」条目。at 缺失的按最旧处理。
  // 排序判据必须和 mergeUnrouted 一致 —— 都用时间戳，不能用字符串比较。
  //
  // 双盲 C 组指出的 Low：全仓 `at` 都是 toISOString() 生成，字符串序恰好等于时间序，
  // 所以平时不出事。但只要出现带偏移的时间（如 `2026-12-02T23:00:00-05:00`），
  // 它比 `2026-12-03T00:00:00Z` 更**新**，字符串比较却更**小** —— 排序反了，会丢错条目。
  // 解析不出来的按「更旧」处理，与 mergeUnrouted 同一策略。
  const atOf = (row) => {
    const t = Date.parse(String((row && row.at) || ''))
    return Number.isFinite(t) ? t : -Infinity
  }
  const sorted = out.slice().sort((a, b) => atOf(a) - atOf(b))
  const drop = new Set(sorted.slice(0, out.length - limit))
  return out.filter((row) => !drop.has(row))
}

export const CAP_REASONS = ['cap-session', 'cap-watcher']

export function countCapped(watchers) {
  const list = Array.isArray(watchers) ? watchers : Object.values(watchers || {})
  return list.filter((w) => w && CAP_REASONS.includes(w.deferReason)).length
}

export function splitBatch(fresh, limit = 3, priority) {
  const listed = batchFresh(fresh, limit, priority)
  const picked = new Set(listed.map((item) => item.number))
  const rest = (Array.isArray(fresh) ? fresh : []).filter((item) => !picked.has(item.number))
  return { listed, rest }
}

export function itemTrace(watcher, number) {
  if (!watcher || number === null || number === undefined || number === '') return null
  const target = String(number).trim()
  if (!target) return null
  const row = watcher.obs && (watcher.obs[`issue:${target}`] || watcher.obs[`pr:${target}/comment`])
  const prRow = watcher.obs && watcher.obs[`pr:${target}/comment`]
  const rawCursor = row && (row.handled && row.handled.cursor || row.delivered && row.delivered.cursor || row.cursor)
  // PR 水位是 `p1:<评论 id>:<review id>:<sha>` 的复合值；对外只暴露**评论 id**。
  // 面板把 `seen` 当「首次看到的评论 id / 时间」展示（`client.js` 的时间线），
  // 复合串是内部编码，漏到这里就是客户可见的乱码。
  const scopedCursor = prRow && typeof rawCursor === 'string' && rawCursor.startsWith(PR_CURSOR_PREFIX)
    ? (parsePrCursor(rawCursor).commentId || null)
    : rawCursor
  const rawSeen = scopedCursor || (watcher.seen && watcher.seen[target]) || null
  const seen = typeof rawSeen === 'string' && rawSeen.startsWith('v1:') ? rawSeen.slice(3) : rawSeen
  const reported = (row && row.delivered && row.delivered.at) || (watcher.lastReported && watcher.lastReported[target]) || null
  const filtered = (Array.isArray(watcher.filteredLog) ? watcher.filteredLog : [])
    .filter((entry) => String(entry.number) === target)
    .map((entry) => ({ at: entry.at, reason: entry.reason, title: entry.title }))
  const absorbed = (Array.isArray(watcher.absorbedLog) ? watcher.absorbedLog : [])
    .filter((entry) => String(entry.number) === target)
    .map((entry) => ({ at: entry.at, title: entry.title }))
  const wakes = (Array.isArray(watcher.history) ? watcher.history : [])
    .filter((entry) => Array.isArray(entry.numbers) && entry.numbers.map(String).includes(target))
    .map((entry) => ({ at: entry.at, ok: Boolean(entry.ok), reason: entry.reason || null }))

  let verdict
  if (filtered.length > 0 && !seen && !reported) verdict = '被过滤掉了：' + (filtered[filtered.length - 1].reason || '未知原因')
  else if (wakes.some((w) => w.ok)) verdict = '已经唤醒过 ' + wakes.filter((w) => w.ok).length + ' 次'
  else if (absorbed.length > 0) verdict = '被冷却期吸收了（' + (absorbed[absorbed.length - 1].at || '未知时间') + '）—— 那一批刚唤醒过，等下一轮'
  else if (seen) verdict = '已记入水位但没唤醒（仅观察，或上报前就已存在）'
  else if (wakes.length > 0) verdict = '尝试唤醒过 ' + wakes.length + ' 次但都没成功'
  else verdict = '还没轮到它（可能还没被轮询到，或在批外）'

  return { number: target, repo: watcher.repo || null, seen, reported, filtered, absorbed, wakes, verdict }
}

export function suggestSessionCap({ used = 0, cap = 12, capped = 0, max = 60 } = {}) {
  const u = Math.max(0, Number(used) || 0)
  const c = Math.max(1, Number(cap) || 12)
  const blocked = Math.max(0, Number(capped) || 0)
  if (u < c) return null // 还没用满，不需要建议
  const doubled = c * 2
  const wanted = blocked > 0 ? doubled : c + Math.ceil(c / 2)
  return Math.min(Math.max(1, Number(max) || 60), wanted)
}

export function bumpDailyWakes(daily, atIso = new Date().toISOString(), keepDays = 7) {
  const day = String(atIso).slice(0, 10)
  const map = (daily && typeof daily === 'object' && !Array.isArray(daily)) ? { ...daily } : {}
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return map
  map[day] = (Number(map[day]) || 0) + 1
  const days = Object.keys(map).sort().slice(-Math.max(1, Number(keepDays) || 7))
  const out = {}
  for (const key of days) out[key] = map[key]
  return out
}

export function dailySummary(daily, todayIso = new Date().toISOString()) {
  const map = (daily && typeof daily === 'object' && !Array.isArray(daily)) ? daily : {}
  const values = Object.values(map).map(Number).filter((n) => Number.isFinite(n) && n >= 0)
  if (values.length === 0) return null
  const total = values.reduce((a, b) => a + b, 0)
  const day = String(todayIso).slice(0, 10)
  return {
    days: values.length,
    total,
    avg: Math.round((total / values.length) * 10) / 10,
    today: Number(map[day]) || 0,
  }
}

export function busierThanUsual(summary, { factor = 2, minDays = 3 } = {}) {
  if (!summary || !Number.isFinite(Number(summary.days)) || summary.days < minDays) return false
  const avg = Number(summary.avg) || 0
  const today = Number(summary.today) || 0
  if (avg <= 0) return false // 历史为 0 时没有可比基线
  return today >= avg * Math.max(1.5, Number(factor) || 2)
}

export function defaultAckLabelFor(provider, labels) {
  const map = labels && typeof labels === 'object' ? labels : null
  if (provider === 'gitee') return (map && map.gitee) || DEFAULT_ACK_LABEL_GITEE
  // GitLab 的标签名允许半角冒号（Gitee 不允许），所以用与 GitHub 同名的默认标签。
  if (provider === 'gitlab') return (map && map.gitlab) || DEFAULT_ACK_LABEL_GITLAB
  return (map && map.github) || DEFAULT_ACK_LABEL
}

// KB: tool-panel-parity.md —— 工具与面板共享同一投影，不各自解释水位。
export function statusView(entries, options = {}) {
  const list = (Array.isArray(entries) ? entries : Object.values(entries || {}))
    .filter((w) => w && w.kind !== 'pr' && !String(w.id || '').startsWith('pr:'))
  const sessionId = options.sessionId || (list[0] && list[0].sessionId) || null
  const capped = countCapped(list)
  const used = sessionId ? sessionWakesLastHour(list, sessionId) : 0
  const cap = Number((list[0] && list[0].sessionMaxWakes)) || 12
  return {
    schemaVersion: 1,
    session: {
      id: sessionId,
      used,
      cap,
      capped,
      suggest: list.length === 0 ? null : suggestSessionCap({ used, cap, capped }),
    },
    watchers: list.map((w) => {
      const projected = projectWatcher(w)
      const healthNow = pollHealth(w, { now: options.now, bootAt: options.bootAt })
      const stopped = STOPPED_STATES.has(healthNow.state) ? healthNow.state : null
      return {
      repo: w.repo || null,
      // provider 原样投影（老状态文件可能没有该字段 → 仍按 github），否则 GitLab 会被当成 GitHub。
      provider: w.provider === 'gitee' ? 'gitee' : (w.provider === 'gitlab' ? 'gitlab' : 'github'),
      // host 只对 GitLab（自建实例）有意义；github/gitee 不输出该键，保证既有 JSON 逐字节不变。
      ...(w.provider === 'gitlab' && w.host ? { host: String(w.host) } : {}),
      executionMode: w.executionMode === 'worker' ? 'worker' : 'inline',
      sessionId: w.sessionId || null,
      enabled: projected.enabled,
      intervalSec: Number(w.intervalSec) || 60,
      observe: w.observe === true,
      isolated: w.isolated === true,
      activeHours: w.activeHours || null,
      labels: (w.filters && Array.isArray(w.filters.labels)) ? w.filters.labels.slice() : [],
      onlyAssigned: Boolean(w.filters && w.filters.onlyAssigned),
      onlyNewComments: Boolean(w.filters && w.filters.onlyNewComments),
      batchLimit: w.batchLimit ?? 5,
      maxWakesPerHour: w.maxWakesPerHour ?? 6,
      sessionMaxWakes: w.sessionMaxWakes ?? 12,
      isolateKeepDays: w.isolateKeepDays ?? 3,
      maxIsolated: w.maxIsolated ?? 5,
      ackLabel: w.ackLabel ?? defaultAckLabelFor(w.provider, options.defaultAckLabels),
      workdir: w.workdir ?? null,
      priority: { ...DEFAULT_PRIORITY, ...((w.priority && typeof w.priority === 'object' && !Array.isArray(w.priority)) ? w.priority : {}) },
      ignoreLabels: (w.filters && Array.isArray(w.filters.ignoreLabels)) ? w.filters.ignoreLabels.slice() : [],
      assignee: (w.filters && w.filters.assignee) || null,
      allowAuthors: (w.filters && Array.isArray(w.filters.allowAuthors)) ? w.filters.allowAuthors.slice() : [],
      deferReason: projected.deferReason,
      lastDeferred: w.lastDeferred || null,
      silentWakes: Number(w.silentWakes) || 0,
      cursor: projected.lastDeliveryAt || w.cursor || null,
      lastPoll: w.lastPoll || null,
      // 只在停摆时输出；缺省即健康，避免 20 条守的 /state 超出 50KB 预算。
      ...(stopped ? { poll: stopped } : {}),
      lastWake: w.lastWake || null,
      lastError: projected.lastError,
      lastErrorKind: w.lastError ? classifyGhError(String(w.lastError)).kind : null,
      }
    }),
  }
}

/** 需要人处理的轮询停摆状态。 */
export const STOPPED_STATES = new Set(['boot-miss', 'stalled'])

export const SESSION_MISSING_GRACE_MS = 10 * 60 * 1000

/**
 * 目标会话已经不在了，这条守自己停掉。
 *
 * 为什么（用户 2026-12-04 指令）：「会话已经被归档，证明是 user 主动操作归档了，
 * 主理鱼自然应该同步停掉」。原先是报错 + 提示用户手动 `watch_stop` ——
 * 那是**把插件该做的事推给人**：会话没了是既定事实，守已经没有意义，
 * 继续按 interval 空转只是白耗轮询，还要用户自己发现并清理。
 *
 * 与 `pause` action 的区别：这是**系统自动**停的，所以要留下痕迹说明是谁停的、
 * 什么时候停的、怎么恢复；`watch_stop`/面板暂停是用户主动的，不需要这套。
 *
 * 保留 `enabled: false` 而不是直接删除：用户可能只是暂时归档、之后会恢复。
 * 删了就找不回来了，而停用只需一次 resume。
 *
 * @param {object} entry 守条目（原地修改）
 * @param {number} goneMin 已经找不到多少分钟
 * @param {string} [nowIso]
 */
export function autoStopMissingSession(entry, goneMin, nowIso = new Date().toISOString()) {
  if (!entry || typeof entry !== 'object') return { changed: false }
  entry.enabled = false
  entry.autoStoppedAt = nowIso
  entry.autoStopReason = 'session-missing'
  entry.autoStopGoneMin = Math.max(1, Number(goneMin) || 1)
  return { changed: true, reason: 'session-missing', goneMin: entry.autoStopGoneMin }
}

/** 调度器与健康判据共用启用语义，兼容手工写入的 false/0/no/off。 */
export function isWatcherEnabled(entry) {
  if (!entry) return false
  const value = entry.enabled
  if (value === undefined || value === null) return true
  if (value === false || value === 0) return false
  const text = String(value).trim().toLowerCase()
  return !(text === 'false' || text === '0' || text === 'no' || text === 'off')
}

/**
 * 面板、/state 与 doctor 共用的轮询健康判据。
 * paused/never/deferred/grace/ok 都不是故障；boot-miss 与 stalled 才需要处理。
 */
export function pollHealth(entry, options = {}) {
  const src = entry && typeof entry === 'object' ? entry : {}
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const intervalSec = Math.max(30, Number(src.intervalSec) || 60)
  const staleMs = Math.max(intervalSec * 3000, 5 * 60 * 1000)
  const bootAtRaw = Number(options.bootAt)
  const bootAt = Number.isFinite(bootAtRaw) && bootAtRaw > 0 ? bootAtRaw : null
  const uptimeMs = bootAt === null ? Infinity : now - bootAt
  if (!isWatcherEnabled(src)) return { state: 'paused' }
  const nextAt = typeof src.nextAt === 'string' ? Date.parse(src.nextAt) : NaN
  if ((Number.isFinite(nextAt) && nextAt > now) || src.deferReason) return { state: 'deferred' }
  if (src.activeHours && !inActiveHours(src.activeHours, new Date(now))) return { state: 'deferred' }
  const lastPollAt = typeof src.lastPoll === 'string' ? Date.parse(src.lastPoll) : NaN
  if (!Number.isFinite(lastPollAt)) {
    const createdAt = typeof src.createdAt === 'string' ? Date.parse(src.createdAt) : NaN
    // 新守的首轮有豁免；创建已久且进程也跑过停滞周期仍无首轮，不能永远显示健康。
    if (Number.isFinite(createdAt) && now - createdAt > staleMs && uptimeMs > staleMs) return { state: 'boot-miss' }
    return { state: 'never' }
  }
  const ageMs = Math.max(0, now - lastPollAt)
  const beforeBoot = bootAt !== null && lastPollAt < bootAt
  if (beforeBoot && uptimeMs > staleMs) return { state: 'boot-miss' }
  if (ageMs > staleMs && uptimeMs > staleMs) return { state: 'stalled' }
  if (ageMs > staleMs) return { state: 'grace' }
  return { state: 'ok' }
}

export function sessionMissingVerdict({ missingSince, now = Date.now(), graceMs = SESSION_MISSING_GRACE_MS } = {}) {
  const since = Date.parse(String(missingSince || ''))
  if (!Number.isFinite(since)) {
    return { grace: true, startedAt: new Date(now).toISOString(), waitMin: Math.ceil(graceMs / 60000), justNow: true }
  }
  const left = graceMs - (now - since)
  if (left > 0) return { grace: true, startedAt: new Date(since).toISOString(), waitMin: Math.max(1, Math.ceil(left / 60000)) }
  return { grace: false, waitedMin: Math.max(1, Math.round((now - since) / 60000)) }
}

// GitLab 允许自建实例与嵌套组，解析规则比 github/gitee 宽一档：
// host 小写、可带端口；组/项目 2..10 段，每段允许 `.`、`_`、`-`（与既有 owner/name 同字符类）。
const GITLAB_HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/
const GITLAB_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/
const GITLAB_MAX_SEGMENTS = 10

/**
 * 切掉 GitLab 网页地址的尾巴：`/-/issues/3`、`/issues/3`、`/merge_requests/3`、查询串与锚点。
 *
 * 只对 URL 形态生效 —— `gitlab:group/issues/proj` 里的 `issues` 可能真的是组名，
 * 无协议写法不做这种猜测。
 */
function stripGitlabWebTail(rest) {
  const clean = String(rest || '').split(/[?#]/)[0]
  const at = clean.search(/\/(?:-|issues|merge_requests)\//)
  return at > 0 ? clean.slice(0, at) : clean
}

/**
 * URL 路径里有没有 GitLab 的网页尾巴（`/-/issues/3`、`/-/tree/main` 等）。
 *
 * 这是「这台 host 到底是不是 GitLab」唯一可靠的证据：自建实例的域名常常完全不含
 * `gitlab`（内网 `code.corp.example`、`iris.hikvision.com.cn` 都是真实例子），
 * 只看域名要么拒掉合法的、要么把普通网页当成仓库。而 `/-/` 是 GitLab 独有的路径段，
 * 粘贴来的 issue / MR / 文件页链接必然带它，误判风险为零。
 */
function hasGitlabWebMarker(rest) {
  return /\/-\//.test(String(rest || ''))
}

export function parseRepoSpec(input, options = {}) {
  const raw = String(input || '').trim()
  if (!raw) return { ok: false, error: 'repo 不能为空' }
  // 已经配过凭证的实例 host 列表（index.js 从 secrets 传进来）：这些 host 的裸项目地址
  // 也能直接粘，不必手写 `gitlab:` 前缀 —— 用户刚在面板里配过实例，再让他记写法是多余的。
  const knownHosts = new Set(
    (Array.isArray(options && options.gitlabHosts) ? options.gitlabHosts : [])
      .map((item) => String(item || '').trim().toLowerCase())
      .filter(Boolean),
  )
  // HikLink 的消息源没有 owner/name：会话编号就是一整条定位键。
  // 只认显式前缀（`hiklink:123`）—— 裸数字或裸名字会被当成 owner/name 的两个段之外的东西，
  // 猜错的代价是「守建好了但每轮 404」，所以宁可要求写清楚。
  const hiklinkSpec = raw.match(/^hiklink\s*[:：]\s*(.+)$/i)
  if (hiklinkSpec) {
    const chatNo = hiklinkSpec[1].trim()
    if (!/^\d{1,32}$/.test(chatNo)) return { ok: false, error: 'HikLink 会话编号要是 1~32 位数字（写法 hiklink:123456）' }
    return { ok: true, provider: 'hiklink', repo: chatNo, host: '', spec: 'hiklink:' + chatNo }
  }
  let provider = 'github'
  let rest = raw
  let host = ''
  let fromUrl = false
  // 通用网页 URL 解析只做一次：`url` 还要在下面「多段裸路径」判据里区分「带尾巴的 URL」。
  const url = raw.match(/^https?:\/\/([^/]+)\/(.+)$/i)

  // `gitlab://host/group/proj`：自建实例的显式协议写法。必须先于通用 URL 判断，
  // 否则会被前缀正则把 host 当成组名、repo 整体错位。
  const gitlabUrl = raw.match(/^gitlab\s*:\/\/(.+)$/i)
  if (gitlabUrl) {
    const tail = gitlabUrl[1]
    const slash = tail.indexOf('/')
    if (slash <= 0) return { ok: false, error: 'gitlab:// 要写成 gitlab://host/group/proj' }
    provider = 'gitlab'
    host = tail.slice(0, slash).toLowerCase()
    rest = tail.slice(slash + 1)
    fromUrl = true
  } else {
    if (url) {
      const urlHost = url[1].toLowerCase()
      rest = url[2]
      fromUrl = true
      if (urlHost === 'gitee.com' || urlHost.endsWith('.gitee.com')) provider = 'gitee'
      else if (urlHost === 'github.com' || urlHost.endsWith('.github.com')) provider = 'github'
      else if (urlHost.split(':')[0].split('.')[0] === 'gitlab' || hasGitlabWebMarker(rest) || knownHosts.has(urlHost)) {
        // 三种证据按强弱排：host 首标签是 gitlab（最稳）→ 路径带 GitLab 独有尾巴
        // （`/-/issues/3`，粘贴链接必带）→ host 就是用户配过凭证的那台实例。
        // 都没有则拒：光凭「是个 URL」无法判断它是不是 GitLab，猜错就是静默建一条每轮 404 的守。
        provider = 'gitlab'
        host = urlHost
      } else {
        return { ok: false, error: '只支持 github.com、gitee.com 与 GitLab 地址（自建 GitLab 用 gitlab:host/group/proj，或先配好该实例凭证再粘项目地址）' }
      }
    } else {
      const prefixed = raw.match(/^(github|gitee|gitlab)\s*[:：]\s*(.+)$/i)
      if (prefixed) {
        provider = prefixed[1].toLowerCase()
        rest = prefixed[2]
        if (provider === 'gitlab') {
          // 没有协议可依：首段含 `.` 或 `:端口` 才当 host，否则是组名、host 默认 gitlab.com。
          const first = rest.match(/^([^/]+)/)
          if (first && (first[1].includes('.') || /:\d+$/.test(first[1]))) {
            host = first[1].toLowerCase()
            rest = rest.slice(first[1].length).replace(/^\/+/, '')
          } else {
            host = 'gitlab.com'
          }
        }
      }
    }
  }

  // 先切网页尾巴，再走统一的 `.git`/尾斜杠清理 —— 顺序反了会把 `proj.git/-/issues/3` 留成 `proj.git`。
  if (provider === 'gitlab' && fromUrl) rest = stripGitlabWebTail(rest)

  rest = rest.replace(/\.git$/i, '').replace(/\/+$/, '')
  const parts = rest.split('/').filter(Boolean)
  if (parts.length < 2) {
    return { ok: false, error: provider === 'gitlab' ? 'GitLab 仓库要写成 group/proj（可嵌套组）' : '要写成 owner/name' }
  }

  if (provider === 'gitlab') {
    if (!GITLAB_HOST_RE.test(host)) {
      return { ok: false, error: 'GitLab 主机名不合法（小写主机名，可带 :端口，不要协议或斜杠）' }
    }
    if (parts.length > GITLAB_MAX_SEGMENTS) {
      return { ok: false, error: 'GitLab 仓库路径最多 10 段（收到 ' + parts.length + ' 段）' }
    }
    for (const part of parts) {
      if (part === '.' || part === '..') return { ok: false, error: 'GitLab 仓库路径不能含 . 或 ..' }
      if (!GITLAB_SEGMENT_RE.test(part)) {
        return { ok: false, error: 'GitLab 仓库路径只能包含字母、数字、下划线、点、短横线' }
      }
    }
    const repo = parts.join('/')
    return { ok: true, provider: 'gitlab', repo, host, spec: 'gitlab:' + host + '/' + repo }
  }

  // 裸写/前缀写法里多出来的段以前被**静默丢掉**：`mygroup/subteam/project`
  // 会解析成 github:mygroup/subteam，于是守建在另一个仓库上、还看不出错。
  // URL 写法本来就可能带 `/issues/3` 这类尾巴，那里继续只取前两段（gitee.test.mjs 钉着）。
  if (!url && parts.length > 2) {
    return { ok: false, error: '只支持 owner/name 两段；GitLab 嵌套组请用 gitlab:host/group/sub/proj' }
  }
  const [owner, name] = parts
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name)) {
    return { ok: false, error: 'owner/name 只能包含字母、数字、下划线、点、短横线' }
  }
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    return { ok: false, error: 'owner/name 不能是 . 或 ..' }
  }
  return { ok: true, provider, repo: owner + '/' + name, spec: provider === 'github' ? owner + '/' + name : 'gitee:' + owner + '/' + name }
}

export function markGiteeReopened(items, lastStates = {}) {
  const list = items || []
  for (const item of list) {
    const prev = lastStates[String(item.number)]
    if (!item.state_reason && prev === 'closed' && item.state === 'open') item.state_reason = 'reopened'
  }
  const next = { ...lastStates }
  for (const item of list) next[String(item.number)] = item.state
  const alive = new Set(list.map((item) => String(item.number)))
  for (const key of Object.keys(next)) if (!alive.has(key)) delete next[key]
  return next
}

export function planWakeSettlement(entry, { ok, reason, busy: busyFlag = false, fresh = [], listed = fresh, firstSync = false, baseMs = 60000, now = Date.now() } = {}) {
  const at = new Date(now).toISOString()
  const numbers = (fresh || []).map((item) => item && item.number).filter(Boolean)
  const oldest = (fresh || [])
    .map((item) => Date.parse(String((item && (item.updated_at || item.updatedAt)) || '')))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b)[0]
  const history = pushHistory(entry.history, {
    at,
    numbers,
    ok: Boolean(ok),
    reason: ok ? null : String(reason || '').slice(0, 120),
    oldest: Number.isFinite(oldest) ? new Date(oldest).toISOString() : null,
  })
  const lastWake = ok ? at : 'failed: ' + String(reason || '')

  if (!ok) {
    const busy = busyFlag === true || /busy|running|idle/i.test(String(reason || ''))
    return {
      lastWake,
      history,
      lastBatch: numbers,
      lastWakeCount: Number(entry.lastWakeCount) || 0,
      commitEtag: false,
      advanceWatermark: false,
      deferReason: 'busy',
      lastDeferred: busy ? '会话正忙，下一轮重试' : (entry.lastDeferred || null),
      bumpBackoff: !busy,
      baseMs,
      error: busy ? null : 'wake: ' + String(reason || ''),
    }
  }

  return {
    lastWake,
    history,
    lastBatch: numbers,
    lastWakeCount: (fresh || []).length,
    commitEtag: (fresh || []).length > 0,
    advanceWatermark: (fresh || []).length > 0,
    silentWakes: silentStreak({
      previousWakeAt: entry.prevWakeAt,
      lastAckedAt: entry.lastAcked && entry.lastAcked.at,
      previousStreak: entry.silentWakes,
    }),
    prevWakeAt: at,
    wakeTimes: [...(entry.wakeTimes || []), now],
    dailyWakes: bumpDailyWakes(entry.dailyWakes, at),
    lastDeferred: null,
    deferReason: null,
    ackedRecovered: Boolean(entry.prevWakeAt && silentStreak({
      previousWakeAt: entry.prevWakeAt,
      lastAckedAt: entry.lastAcked && entry.lastAcked.at,
      previousStreak: entry.silentWakes,
    }) === 0),
    eventKind: firstSync ? 'baseline' : 'wake',
    eventText: (firstSync ? '首次同步（存量 ' : '唤醒了 ') + numbers.length + ' 条' + (firstSync ? '）' : '') + '：' + numbers.map((n) => '#' + n).join(' '),
    error: null,
  }
}

export function effectiveIntervalMs(entry, baseMs) {
  const floor = (Number(entry && entry.minIntervalSec) || 0) * 1000
  return Math.max(Number(baseMs) || 0, floor)
}

export function validateActiveHours(spec) {
  if (spec === null || spec === undefined || spec === '') return { ok: true, empty: true }
  const text = String(spec).trim()
  const segments = text.split(/[,;]/).map((segment) => segment.trim())
  const formatReason = '格式要写成 HH:MM-HH:MM，多段用逗号或分号分隔（例如 09:00-12:00,14:00-23:00），收到的是「' + text + '」'
  if (segments.some((segment) => !segment)) return { ok: false, reason: formatReason + '（不能有空白段）' }
  for (const segment of segments) {
    const match = segment.match(ACTIVE_HOURS_SEGMENT_RE)
    if (!match) return { ok: false, reason: formatReason }
    const parts = [match[1], match[2], match[3], match[4]].map(Number)
    if (parts[0] > 23 || parts[2] > 23 || parts[1] > 59 || parts[3] > 59) {
      return { ok: false, reason: '时要在 00-23、分要在 00-59（每段格式 HH:MM-HH:MM，多段用逗号或分号分隔），收到的是「' + text + '」' }
    }
  }
  return { ok: true, normalized: segments.join(',') }
}

export function wakeQuality(entry, options = {}) {
  const { now = Date.now() } = options
  const history = Array.isArray(entry && entry.history) ? entry.history : []
  const acked = (entry && entry.acked && typeof entry.acked === 'object') ? entry.acked : {}
  const lastAcked = (entry && entry.lastAcked && Array.isArray(entry.lastAcked.numbers)) ? entry.lastAcked.numbers : []

  const wokenNumbers = new Set()
  const ackedNumbers = new Set()
  const latencies = []

  for (const key of Object.keys(acked)) ackedNumbers.add(String(key))
  for (const n of lastAcked) ackedNumbers.add(String(n))

  let wakeCount = 0
  for (const event of history) {
    if (!event || event.ok !== true) continue
    wakeCount += 1
    for (const n of event.numbers || []) wokenNumbers.add(String(n))
    const at = Date.parse(String(event.at || ''))
    const oldest = Date.parse(String(event.oldest || ''))
    if (Number.isFinite(at) && Number.isFinite(oldest) && at >= oldest) latencies.push(at - oldest)
  }

  let hit = 0
  for (const n of wokenNumbers) if (ackedNumbers.has(n)) hit += 1

  latencies.sort((a, b) => a - b)
  const medianLatencyMs = latencies.length === 0
    ? null
    : latencies[Math.floor(latencies.length / 2)]

  return {
    wakeCount,
    itemsWoken: wokenNumbers.size,
    itemsAcked: hit,
    actionRate: wokenNumbers.size === 0 ? null : Math.round((hit / wokenNumbers.size) * 100) / 100,
    medianLatencyMs,
    silentWakes: Number((entry && entry.silentWakes) || 0),
    verdict: wokenNumbers.size === 0
      ? '还没有叫醒过'
      : (hit / wokenNumbers.size < 0.7
        ? '叫醒后有动作的比例偏低（' + hit + '/' + wokenNumbers.size + '）—— 可能叫醒的是噪音'
        : '正常（' + hit + '/' + wokenNumbers.size + ' 有动作）'),
  }
}
