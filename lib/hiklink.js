/**
 * HikLink 连接层（直连 HTTP，不经过 HiWork 桌面端，也不起 CLI 子进程）。
 *
 * 协议来源：`~/.dsh/integrations/dsh-hiklink` 与本机对 `moa.hikvision.com/hiklinkcliapi`
 * 的实测（见 dsh-hiwork 仓库 `docs/评估-dsh-hik-sso受托换HikLink-token.md`）。要点：
 *   - 登录：`POST /login/cli`，口令用 **RSA_NO_PADDING** 加密成固定 256 字节块（不是常见的
 *     PKCS#1 padding —— 换成 `RSA_PKCS1_PADDING` 服务端只会回 40020「账号或口令错误」，
 *     看起来像密码错了，其实是加密方式错了）；
 *   - token 是 HS256 JWT，TTL ≈ 17 小时，**没有登出接口**（`/logout` 一律 403）→ 泄露只能等过期，
 *     所以这里 token 只在内存、绝不落盘（I5）；
 *   - 收消息没有 WS：只能 `GET /im/messages?beginSeqId=&endSeqId=` 轮询，且限流很紧 ——
 *     15 秒一轮在第 12 次（t+166s）就被 70003 挡住，30 秒一轮跑满 270 秒零触发。
 *     因此本层不自己起定时器，轮询节奏交给上层；
 *   - 信封 `{errcode, errmsg, data}`：errcode!==0 才是失败，401/403 是网关拒绝。
 *
 * 设计原则与 gitee.js / gitlab.js 一致：网络失败**只返回结构化错误，从不抛**；
 * token 与口令只出现在请求头 / 请求体里，错误正文先过 `redact()` 再返回。
 */
import { constants, createDecipheriv, createHash, publicEncrypt, randomBytes, scryptSync } from 'node:crypto'
import { readFileSync, mkdirSync, writeFileSync, renameSync, chmodSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { redact } from './redact.js'

export const HIKLINK_ORIGIN = 'https://moa.hikvision.com/hiklinkcliapi'
export const HIKLINK_TOKEN_ENV = 'HIKLINK_TOKEN'
export const HIKLINK_ORIGIN_ENV = 'HIKLINK_ORIGIN'
export const HIKLINK_ACCOUNT_ENV = 'HIKLINK_ACCOUNT'
export const HIKLINK_DEFAULT_DEVICE_TYPE = 'pc_red'

/** 登录口令加密用 RSA 公钥（RSA_NO_PADDING，256 字节块）。 */
export const HIKLINK_RSA_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwIxSPJ1umAW8Rx4d30QP
OOtC6FlKLFMqCRndQDDI2p73qeAh0tPTR+6Zo2synM8JrLmwzxRFsgOgqzNH5MKc
qXw+7bRchXT+WU1Fh1c7tIx7fDpJn2AyCHh4LdbSS/iiY5KKDn7LnvU4yV1OSLvF
xY3eJs9Hsvw+SPmWChtIfrhn/8rExcPfVDyaPr0f42YSiHzSo/gCrltJj/Jv6wXP
BlWKFHs+e++5GU9/WTv0Oe+hHJfXWf7b0Q/sNUsB2nSYgdVfFDcE8aUDQ8/ACsjI
UQ5ND2N0SMJT2xo+rJrFiG4DUUrolKQqOLvFHOq9IwwejFVoNiCpyFIxBkIoLC6J
qwIDAQAB
-----END PUBLIC KEY-----`

/** 错误码 → 人话。给上层与日志用；`code` 才是判定依据。 */
const ERROR_TEXT = {
  hiklink_unavailable: 'HikLink 服务暂不可用（网络或上游异常）',
  hiklink_invalid_response: 'HikLink 返回了无法识别的数据',
  hiklink_auth_required: 'HikLink 登录态已失效，需要重新登录',
  hiklink_token_expired: 'HikLink 登录已过期（token 失效），需要换一张',
  hiklink_rate_limited: 'HikLink 接口限流，请等 1~2 分钟再试',
  hiklink_login_rejected: 'HikLink 登录被拒绝（账号或口令不对）',
  hiklink_invalid_username: '域账号格式不正确',
  hiklink_password_too_long: '口令过长，无法塞进一个 RSA 块',
  hiklink_self_send_forbidden: '不能给自己发单聊（HikLink 回 90000），请发到文件传输助手',
  hiklink_upstream_rejected: 'HikLink 上游拒绝了该操作',
  hiklink_invalid_input: '参数不合法',
  hiklink_invalid_content: '消息内容需为 1~2000 字符且不超过 8000 字节',
  hiklink_recipient_mismatch: '收件人信息与平台返回不一致',
  hiklink_quote_not_found: '消息不存在（已删除或序号空洞）',
  hiklink_no_credentials: '没有 HikLink 凭据：既没有 token，也读不到本机保存的口令',
  hiklink_kept_password_unreadable: '本机保存的 HikLink 口令解不开（换机/换账户/摘要算法不符）',
}

export function hiklinkErrorMessage(code) {
  return ERROR_TEXT[code] || String(code || 'unknown')
}

function originOf(options = {}) {
  const raw = String(options.origin || process.env[HIKLINK_ORIGIN_ENV] || '').trim().replace(/\/+$/, '')
  return raw || HIKLINK_ORIGIN
}

function hashToken(token) {
  return createHash('sha256').update(String(token || '')).digest('hex').slice(0, 8)
}

/** 带域名的失败结果：`code` 稳定，`error` 是人话（已脱敏）。 */
function failure(code, extra = {}) {
  return { ok: false, code, error: hiklinkErrorMessage(code), ...extra }
}

/* ───────────────────────── 一次性 HTTP ───────────────────────── */

const ERRCODE_CODE = {
  40020: 'hiklink_login_rejected', // 账号/口令错（登录接口）
  40030: 'hiklink_token_expired',
  70002: 'hiklink_rate_limited',
  70003: 'hiklink_rate_limited',
  90000: 'hiklink_self_send_forbidden',
  90001: 'hiklink_upstream_rejected',
}

/**
 * 一次原生请求。成功返回 `{ ok:true, data }`；失败返回 `{ ok:false, code, status, error }`。
 * 注意 `permissionSensitive`：403 在普通接口上代表「登录态失效」，在联系/会话接口上代表
 * 「你无权访问这个目标」—— 两种情况给用户的动作完全不同，不能合并。
 */
export async function hiklinkRequest(path, {
  token = '', method = 'POST', query, form, origin, fetchImpl,
  timeoutMs = 20000, permissionSensitive = false,
} = {}) {
  const url = originOf({ origin }) + path + (query ? `?${new URLSearchParams(query).toString()}` : '')
  const fetchFn = fetchImpl || globalThis.fetch
  let response
  try {
    response = await fetchFn(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 20000)),
      headers: {
        devicetype: 'pc',
        'Accept-Language': 'zh-CN',
        ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(token ? { Authorization: token } : {}),
      },
      ...(method === 'POST' ? { body: new URLSearchParams(form || {}).toString() } : {}),
    })
  } catch {
    return failure('hiklink_unavailable')
  }

  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 403 && permissionSensitive) return failure('hiklink_upstream_rejected', { status: 403 })
    return failure(token ? 'hiklink_auth_required' : 'hiklink_login_rejected', { status: response.status })
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return failure('hiklink_unavailable', { status: response.status })
  }

  const text = await response.text()
  if (text.length > 256 * 1024) return failure('hiklink_invalid_response')
  let result
  try {
    result = JSON.parse(text)
  } catch {
    return failure('hiklink_invalid_response')
  }
  if (!result || !Number.isInteger(result.errcode)) return failure('hiklink_invalid_response')
  if (result.errcode !== 0) {
    const detail = typeof result.errmsg === 'string' ? redact(result.errmsg).slice(0, 200) : ''
    const code = token ? (ERRCODE_CODE[result.errcode] || 'hiklink_upstream_rejected') : 'hiklink_login_rejected'
    return failure(code, {
      status: 409,
      errcode: result.errcode,
      ...(detail ? { detail } : {}),
      ...(code === 'hiklink_rate_limited' ? { retryAfterMs: 120_000 } : {}),
    })
  }
  return { ok: true, data: result.data !== null && typeof result.data === 'object' ? result.data : {} }
}

/* ───────────────────────── 登录 / 换票 ───────────────────────── */

/**
 * RSA_NO_PADDING 加密 `${pcCode}\u200B${password}`：明文字节右对齐塞进 256 字节。
 * 明文超过 256 字节时无法对齐，直接判口令过长 —— 截断会变成「密码错」，更难查。
 */
export function encryptPassword(pcCode, password) {
  const plaintext = Buffer.from(`${String(pcCode || '')}\u200B${String(password || '')}`, 'utf8')
  if (plaintext.length > 256) throw new Error(hiklinkErrorMessage('hiklink_password_too_long'))
  const block = Buffer.alloc(256)
  plaintext.copy(block, 256 - plaintext.length)
  try {
    return publicEncrypt({ key: HIKLINK_RSA_PUBLIC_KEY, padding: constants.RSA_NO_PADDING }, block).toString('base64')
  } finally {
    block.fill(0)
    plaintext.fill(0)
  }
}

/** 用账号口令换 token。口令只进请求体；返回里只有 token（不回显口令）。 */
export async function loginHiklink({
  username, password, pcCode, deviceType = HIKLINK_DEFAULT_DEVICE_TYPE, origin, fetchImpl,
} = {}) {
  const uid = String(username || '').trim()
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(uid)) return failure('hiklink_invalid_username')
  if (!password) return failure('hiklink_login_rejected', { detail: '口令为空' })
  if (!/^[a-f0-9]{16,64}$/i.test(String(pcCode || ''))) {
    return failure('hiklink_invalid_input', { detail: 'pcCode 形态不对' })
  }

  let encrypted
  try {
    encrypted = encryptPassword(pcCode, password)
  } catch (error) {
    return failure('hiklink_password_too_long', { detail: String(error && error.message || error) })
  }

  const res = await hiklinkRequest('/login/cli', {
    form: {
      uid,
      password: encrypted,
      pcCode,
      deviceType,
      needAutoLogin: 'false',
      rsaVer: 'V2209',
    },
    origin,
    fetchImpl,
  })
  if (!res.ok) return res
  const token = res.data && res.data.token
  if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) return failure('hiklink_invalid_response')
  return { ok: true, token: token.trim(), username: uid }
}

/** 解析 JWT 的 exp（毫秒）。解析不出来返回 0 —— 调用方按「早于安全余量即提前换」处理。 */
export function tokenExpiresAt(token) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return 0
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    const exp = Number(payload && payload.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
  } catch {
    return 0
  }
}

/** token 的账号（JWT 的 uid），拿不到返回空串。 */
export function tokenUsername(token) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return ''
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return typeof payload.uid === 'string' ? payload.uid : ''
  } catch {
    return ''
  }
}

/* ───────────────────── 本机保存的口令（dsh-hiklink 的口径） ───────────────────── */

/** dsh-hiklink 的 `cli-kept-password.json`：`{ <account>: { account, cipher, updatedAt, method } }`。 */
export const KEPT_PASSWORD_FILE = join(homedir(), '.dsh', 'integrations', 'dsh-hiklink', 'cli-kept-password.json')
const VAULT_SALT = 'dsh-hiklink-cli-vault'

/**
 * 机器绑定密钥。坑：写这条记录的那一版实现用的「机器标识」不一样 —— 老版本用 hostname，
 * 新版本优先 `/etc/machine-id`。同一台机器上两种都可能存在，**两种都要试**，
 * 否则用户会看到「口令解不开」，而文件其实没坏。
 */
function machineKeys() {
  const marks = []
  try {
    marks.push(readFileSync('/etc/machine-id', 'utf8').trim())
  } catch { /* 容器/发行版可能没有 */ }
  try {
    marks.push(readFileSync('/var/lib/dbus/machine-id', 'utf8').trim())
  } catch { /* 同上 */ }
  marks.push(hostname())
  let user = ''
  try {
    user = userInfo().username
  } catch { /* hostname 仍能构成绑定 */ }
  const seen = new Set()
  const keys = []
  for (const mark of marks) {
    const material = `${mark}|${user}`
    if (!mark || seen.has(material)) continue
    seen.add(material)
    keys.push(scryptSync(material, VAULT_SALT, 32))
  }
  return keys
}

/** `aes256gcm$<iv b64>$<tag b64>$<body b64>`；解不开返回 null（不抛）。 */
function decryptVaultCipher(cipher) {
  const parts = String(cipher || '').split('$')
  if (parts.length !== 4 || parts[0] !== 'aes256gcm') return null
  const iv = Buffer.from(parts[1], 'base64')
  const tag = Buffer.from(parts[2], 'base64')
  const body = Buffer.from(parts[3], 'base64')
  for (const key of machineKeys()) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      const plain = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
      if (plain) return plain
    } catch { /* 换下一个机器标识 */ }
  }
  return null
}

/**
 * 读本机保存的口令。只认 `aes256-machine`（Linux/WSL 的落盘方式）：
 * Windows 的 DPAPI 信封与 macOS 的钥匙串在 Node 里没法还原，遇到就明确报「解不开」，
 * 而不是退回一个空口令去登录（那会白扣一次登录额度）。
 */
export function readKeptPassword({ file = KEPT_PASSWORD_FILE, account = '' } = {}) {
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return failure('hiklink_no_credentials', { detail: '没有找到 dsh-hiklink 的口令文件' })
  }
  if (!raw || typeof raw !== 'object') return failure('hiklink_no_credentials')
  const names = account ? [account] : Object.keys(raw)
  let seen = 0
  for (const name of names) {
    const entry = raw[name]
    if (!entry || typeof entry !== 'object') continue
    seen += 1
    const password = decryptVaultCipher(entry.cipher)
    if (password) {
      return { ok: true, username: String(entry.account || name), password, method: String(entry.method || '') }
    }
  }
  // 「没有这个账号」与「有这个账号但解不开」是两件事：前者要用户去登录，后者要用户重存口令。
  if (seen === 0) return failure('hiklink_no_credentials', { detail: account ? '口令文件里没有这个账号' : '口令文件里没有可用记录' })
  return failure('hiklink_kept_password_unreadable')
}

/* ───────────────────────── 设备号 ───────────────────────── */

/** 设备号必须持久：每换一次都会在服务端多一条设备记录（不踢号，但会膨胀）。 */
export function readOrCreatePcCode(stateDir) {
  const file = join(stateDir, 'hiklink-device.json')
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw && /^[a-f0-9]{16,64}$/i.test(String(raw.pcCode || ''))) return String(raw.pcCode)
  } catch { /* 没写过或写坏了 → 重建 */ }
  const pcCode = randomBytes(16).toString('hex')
  try {
    mkdirSync(stateDir, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ pcCode }, null, 1), { mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* Windows 上无效 */ }
    renameSync(tmp, file)
  } catch { /* 写不进去就用内存里这个，下次再试 */ }
  return pcCode
}

/* ───────────────────────── token 源 ───────────────────────── */

/**
 * token 源：环境变量 / 调用方给的只读 token 优先，其次是本机口令换票。
 * 缓存只在内存（`exp - 5min` 之前有效）；**写盘一律没有** —— 没有撤销接口，落盘就是长期泄露面。
 * 单飞：并发调用共用同一个换票 Promise，避免一次卡顿触发多张 token（每日额度只有 1 次）。
 */
export function createHiklinkTokenSource(options = {}) {
  const stateDir = options.stateDir || join(homedir(), '.dsh', 'state', 'session-superagent')
  const fetchImpl = options.fetchImpl
  const origin = options.origin
  const readToken = typeof options.readToken === 'function' ? options.readToken : () => ''
  const account = typeof options.account === 'function' ? options.account : () => ''
  const keptPasswordFile = options.keptPasswordFile || KEPT_PASSWORD_FILE
  const now = typeof options.now === 'function' ? options.now : Date.now
  const marginMs = Number(options.marginMs) || 5 * 60 * 1000
  let cache = null // { token, expiresAt, username }
  let inflight = null
  let lastFailure = null

  function cachedValid() {
    return Boolean(cache && cache.token && (!cache.expiresAt || cache.expiresAt - marginMs > now()))
  }

  async function mint() {
    const kept = readKeptPassword({ file: keptPasswordFile, account: account() })
    if (!kept.ok) return kept
    const pcCode = readOrCreatePcCode(stateDir)
    const minted = await loginHiklink({ username: kept.username, password: kept.password, pcCode, origin, fetchImpl })
    if (!minted.ok) return minted
    cache = { token: minted.token, expiresAt: tokenExpiresAt(minted.token), username: minted.username }
    return {
      ok: true, token: minted.token, username: minted.username,
      expiresAt: cache.expiresAt, source: 'kept-password',
    }
  }

  return {
    /** 取一张可用 token；`force` 表示「已知它过期了，别再用缓存」。 */
    async getToken({ force = false } = {}) {
      const external = String(readToken() || '').trim()
      if (external) {
        return {
          ok: true, token: external, username: tokenUsername(external),
          expiresAt: tokenExpiresAt(external), source: 'external',
        }
      }
      if (!force && cachedValid()) {
        return { ok: true, token: cache.token, username: cache.username, expiresAt: cache.expiresAt, source: 'cache' }
      }
      if (!inflight) {
        inflight = mint().then((result) => {
          if (!result.ok) lastFailure = { code: result.code, at: now() }
          else lastFailure = null
          return result
        }).finally(() => { inflight = null })
      }
      return inflight
    },
    /** 401 / 40030 之后调用：丢掉缓存并立刻重换一张（失败也不会自动重试第二次）。 */
    async refresh() {
      cache = null
      return this.getToken({ force: true })
    },
    invalidate() {
      cache = null
    },
    status() {
      return {
        cached: cachedValid(),
        expiresAt: cache && cache.expiresAt ? new Date(cache.expiresAt).toISOString() : null,
        username: cache ? cache.username : null,
        lastFailure,
        stateDir,
      }
    },
    /** 只给日志/面板：永不回 token 本身。 */
    tokenHint() {
      return cache && cache.token ? `sha256:${hashToken(cache.token)}` : 'none'
    },
  }
}

/* ───────────────────────── 消息 / 会话 ───────────────────────── */

/** 轻量探活：解析文件传输助手，能通就说明 token 还有效。 */
export async function probeToken(token, options = {}) {
  const res = await hiklinkRequest('/im/chat', { token, form: { chatType: 'FILE_HELPER' }, ...options })
  if (res.ok) return { ok: true, state: 'ok' }
  if (res.code === 'hiklink_token_expired' || res.code === 'hiklink_auth_required') {
    return { ok: false, state: 'expired', code: res.code }
  }
  if (res.code === 'hiklink_rate_limited') {
    return { ok: false, state: 'rate_limited', code: res.code, retryAfterMs: res.retryAfterMs }
  }
  return { ok: false, state: 'unavailable', code: res.code }
}

/** 文件传输助手（自己的会话）→ chatNo。 */
export async function getFileHelperChat(token, options = {}) {
  const res = await hiklinkRequest('/im/chat', { token, form: { chatType: 'FILE_HELPER' }, ...options })
  if (!res.ok) return res
  const chatNo = res.data && res.data.chatNo
  if (typeof chatNo !== 'string' || !/^\d{1,32}$/.test(chatNo)) return failure('hiklink_recipient_mismatch')
  return { ok: true, chatNo, chatName: typeof res.data.chatName === 'string' ? res.data.chatName : '' }
}

function normalizeChatNo(value) {
  const chatNo = String(value || '').trim()
  return /^\d{1,32}$/.test(chatNo) ? chatNo : ''
}

/** 会话详情；`maxId` 就是当前最大 seqId，是轮询的锚点。 */
export async function getChatDetail(token, chatNo, options = {}) {
  const id = normalizeChatNo(chatNo)
  if (!id) return failure('hiklink_invalid_input', { detail: 'chatNo 必须是 1~32 位数字' })
  const res = await hiklinkRequest(`/im/chat/${id}`, { token, method: 'GET', permissionSensitive: true, ...options })
  if (!res.ok) return res
  const row = res.data
  if (!row || String(row.chatNo) !== id || typeof row.chatName !== 'string' || typeof row.chatType !== 'string') {
    return failure('hiklink_invalid_response')
  }
  return {
    ok: true,
    chat: {
      chatNo: id,
      name: row.chatName,
      type: row.chatType,
      ...(Number.isSafeInteger(row.maxId) ? { maxId: row.maxId } : {}),
    },
  }
}

/** 原始行 → 投影：只留判定与展示需要的字段；seqId 统一成字符串（对齐原生语义）。 */
export function projectMessage(row = {}) {
  const seqId = Number(row.seqId)
  return {
    chatNo: String(row.chatNo || ''),
    seqId: Number.isSafeInteger(seqId) ? String(seqId) : String(row.seqId || ''),
    messageId: row.messageId,
    type: row.msgType,
    content: row.removeStatus === true ? '' : row.content,
    ...(typeof row.senderUid === 'string' ? { senderUsername: row.senderUid } : {}),
    ...(typeof row.senderName === 'string' ? { senderName: row.senderName } : {}),
    ...(typeof row.atWho === 'string' ? { atWho: row.atWho } : {}),
    ...(Number.isSafeInteger(row.gmtSend) ? { sentAt: row.gmtSend } : {}),
    removed: row.removeStatus === true,
  }
}

/**
 * 范围读取 [begin, end]（原生 `/im/messages`），按 seqId **升序**返回。
 * 序号空洞（已删 / 未达）是正常现象：一条一条读，缺的跳过，绝不当成错误。
 */
export async function readMessageRange(token, chatNo, begin, end, options = {}) {
  const id = normalizeChatNo(chatNo)
  const from = Math.max(1, Number(begin) || 1)
  const to = Math.max(from - 1, Number(end) || 0)
  if (!id) return failure('hiklink_invalid_input', { detail: 'chatNo 必须是 1~32 位数字' })
  if (to < from) return { ok: true, items: [] }
  const res = await hiklinkRequest('/im/messages', {
    token, method: 'GET', permissionSensitive: true,
    query: { chatNo: id, beginSeqId: String(from), endSeqId: String(to) },
    ...options,
  })
  if (!res.ok) return res
  const data = res.data
  if (!Array.isArray(data)) return failure('hiklink_invalid_response')
  const rows = data.filter((row) => row && typeof row === 'object')
  if (rows.length > to - from + 1) return failure('hiklink_invalid_response')
  const items = rows.map(projectMessage).sort((left, right) => Number(left.seqId) - Number(right.seqId))
  return { ok: true, items }
}

/** 分页取最新消息（页 1 最新），返回按 seqId 升序的数组。 */
export async function listMessages(token, chatNo, { page = 1, pageSize = 20, maxId } = {}, options = {}) {
  const size = Math.max(1, Math.min(50, Number(pageSize) || 20))
  const pageNo = Math.max(1, Number(page) || 1)
  let anchor = Number(maxId)
  if (!Number.isSafeInteger(anchor)) {
    const detail = await getChatDetail(token, chatNo, options)
    if (!detail.ok) return detail
    anchor = Number(detail.chat.maxId) || 0
  }
  const end = anchor - (pageNo - 1) * size
  const begin = Math.max(1, end - size + 1)
  if (end < 1) return { ok: true, items: [], hasMore: false, maxId: anchor }
  const range = await readMessageRange(token, chatNo, begin, end, options)
  if (!range.ok) return range
  return { ok: true, items: range.items, hasMore: begin > 1, maxId: anchor }
}

/** 发送文本。1~2000 字符、≤8000 字节、非全空白 —— 超界由本层先挡，省一次限流额度。 */
export async function sendText(token, chatNo, content, { atWho, ...options } = {}) {
  const id = normalizeChatNo(chatNo)
  if (!id) return failure('hiklink_invalid_input', { detail: 'chatNo 必须是 1~32 位数字' })
  const text = typeof content === 'string' ? content : ''
  const tooLong = text.length > 2000 || Buffer.byteLength(text, 'utf8') > 8000
  if (text.length < 1 || tooLong || text.trim() === '' || text.includes('\u0000')) {
    return failure('hiklink_invalid_content')
  }
  const res = await hiklinkRequest('/im/message/send', {
    token, permissionSensitive: true,
    form: { chatNo: id, msgType: 'text', content: text, ...(atWho ? { atWho } : {}) },
    ...options,
  })
  if (!res.ok) return res
  return { ok: true }
}
