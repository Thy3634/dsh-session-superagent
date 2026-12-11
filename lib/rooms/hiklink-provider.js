/**
 * HikLink 数据源（第 4 家）：把「某个会话里的消息」当成条目交给水位/房间层。
 *
 * 与三家代码托管源的区别：这里没有 issue / PR，条目就是**一条 IM 消息**，
 * 编号用会话内单调的 `seqId`。所以：
 *   - `cursorOf` 就是 seqId（字符串），水位天然单调，不需要再哈希正文；
 *   - `since` 是 ISO 时间，按消息的 `gmtSend` 过滤；
 *   - 没有「评论」针脚：一条消息本身就是最小的可读单元；
 *   - ack 的语义是「回一句话」，不是打标签；不传 note 就只算记一笔，不发任何请求
 *     （HikLink 没有已读回执接口，硬造一个只会多烧一次限流额度）。
 *
 * token 由 `tokenSource` 提供（内存缓存 + 过期自动换一张），provider 自己不读口令、不落盘。
 */
import { defineProvider } from './data-provider.js'
import { getChatDetail, listMessages, sendText } from '../hiklink.js'

function normalizeChatNo(value) {
  const chatNo = String(value || '').trim()
  return /^\d{1,32}$/.test(chatNo) ? chatNo : ''
}

function firstLine(text) {
  const line = String(text || '').split('\n').map((part) => part.trim()).find(Boolean) || ''
  return line.length > 80 ? `${line.slice(0, 80)}…` : line
}

/**
 * 消息 → 条目。保持 issue 的字段名（number/title/body/state/user/labels），
 * 让房间层不用为第四家再分叉；消息原始字段同时带上，展示与去重都能用。
 */
export function mapMessageToItem(message = {}) {
  const seqId = Number(message.seqId)
  const sentAt = Number.isSafeInteger(message.sentAt) ? message.sentAt : null
  const type = String(message.type || 'text')
  const content = String(message.content || '')
  return {
    number: Number.isSafeInteger(seqId) ? seqId : Number(String(message.seqId || '').replace(/\D/g, '')) || 0,
    title: firstLine(content) || `[${type}]`,
    body: content,
    state: 'open',
    user: { login: String(message.senderUsername || ''), name: String(message.senderName || '') },
    labels: [],
    assignees: [],
    comments: null,
    pull_request: false,
    draft: false,
    updated_at: sentAt ? new Date(sentAt).toISOString() : null,
    // 原始消息字段
    chatNo: String(message.chatNo || ''),
    seqId: String(message.seqId || ''),
    messageId: message.messageId,
    type,
    removed: message.removed === true,
    ...(message.atWho ? { atWho: message.atWho } : {}),
    ...(sentAt ? { sentAt } : {}),
  }
}

export function hiklinkItemKey(item = {}) {
  return `hiklink:${String(item.chatNo || '')}#${String(item.seqId || item.number || '')}`
}

export function hiklinkItemCursor(item = {}) {
  const seqId = item.seqId !== undefined ? item.seqId : item.number
  return String(seqId === undefined || seqId === null ? '' : seqId)
}

function failureOf(result) {
  return {
    ok: false, code: result.code, error: result.error,
    ...(result.retryAfterMs ? { retryAfterMs: result.retryAfterMs } : {}),
  }
}

function chatNoOf(args = {}) {
  return normalizeChatNo(args.chatNo) || normalizeChatNo(args.repo)
}

/**
 * 建 provider。deps：
 *   tokenSource  { getToken({force}), refresh?, invalidate? }  — 见 lib/hiklink.js
 *   chatNo       固定会话（给了就让 list 不带参数也能用）
 *   fetchImpl / origin / pageSize  可注入，测试用
 */
export function createHiklinkProvider(options = {}) {
  const tokenSource = options.tokenSource
  if (!tokenSource || typeof tokenSource.getToken !== 'function') {
    throw new TypeError('createHiklinkProvider requires tokenSource.getToken')
  }
  const fetchImpl = options.fetchImpl
  const origin = options.origin
  const defaultChatNo = normalizeChatNo(options.chatNo)
  const defaultPageSize = Number(options.pageSize) > 0 ? Number(options.pageSize) : 20

  /** 一次带 token 的调用；40030 / 401 只换票重试一次，避免死循环把额度打光。 */
  async function withToken(task) {
    const minted = await tokenSource.getToken({})
    if (!minted || minted.ok !== true) return failureOf(minted || { code: 'hiklink_no_credentials' })
    const first = await task(minted.token)
    if (!first || first.ok !== false) return first
    if (first.code !== 'hiklink_token_expired' && first.code !== 'hiklink_auth_required') return first
    const renewed = typeof tokenSource.refresh === 'function'
      ? await tokenSource.refresh()
      : await tokenSource.getToken({ force: true })
    if (!renewed || renewed.ok !== true) return failureOf(renewed || { code: 'hiklink_no_credentials' })
    return task(renewed.token)
  }

  return defineProvider({
    name: 'hiklink',
    capabilities: ['messages'],
    keyOf: hiklinkItemKey,
    cursorOf: hiklinkItemCursor,
    compareCursor: (left, right) => String(left) === String(right),
    list: async ({ chatNo, repo, page = 1, perPage = defaultPageSize, since = '', maxId } = {}) => {
      const id = normalizeChatNo(chatNo) || normalizeChatNo(repo) || defaultChatNo
      const size = Math.max(1, Math.min(50, Number(perPage) || defaultPageSize))
      const listed = await withToken((token) => listMessages(
        token, id, { page, pageSize: size, maxId }, { fetchImpl, origin },
      ))
      if (!listed.ok) return failureOf(listed)
      const sinceMs = since ? Date.parse(since) : Number.NaN
      const items = listed.items
        .map(mapMessageToItem)
        .filter((item) => !Number.isFinite(sinceMs) || (item.sentAt && item.sentAt >= sinceMs))
      return {
        ok: true,
        items,
        chatNo: id,
        truncated: Boolean(listed.hasMore),
        maxId: listed.maxId,
      }
    },
    acknowledge: async ({ chatNo, repo, number, seqId, note = '' } = {}) => {
      const id = normalizeChatNo(chatNo) || normalizeChatNo(repo) || defaultChatNo
      const picked = seqId !== undefined && seqId !== null ? seqId : number
      const cursor = String(picked === undefined || picked === null ? '' : picked)
      const text = String(note || '').trim()
      // 不发 note 就只是「记一笔已处理」：HikLink 没有已读回执，别为了 ack 白打一次接口。
      if (!text) return { ok: true, cursor, sent: false }
      const sent = await withToken((token) => sendText(token, id, text, { fetchImpl, origin }))
      if (!sent.ok) return failureOf(sent)
      return { ok: true, cursor, sent: true }
    },
  })
}

/** 便于面板/测试：读一次会话详情（不占水位，只是确认会话可见）。 */
export async function hiklinkChatInfo(tokenSource, chatNo, options = {}) {
  const minted = await tokenSource.getToken({})
  if (!minted || minted.ok !== true) return failureOf(minted || { code: 'hiklink_no_credentials' })
  return getChatDetail(minted.token, chatNo, options)
}
