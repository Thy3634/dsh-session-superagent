import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { createCipheriv, scryptSync, randomBytes } from 'node:crypto'

import {
  encryptPassword,
  hiklinkRequest,
  loginHiklink,
  tokenExpiresAt,
  tokenUsername,
  readKeptPassword,
  readOrCreatePcCode,
  createHiklinkTokenSource,
  projectMessage,
  readMessageRange,
  listMessages,
  sendText,
  probeToken,
  getChatDetail,
} from '../lib/hiklink.js'
import {
  mapMessageToItem,
  hiklinkItemKey,
  hiklinkItemCursor,
  createHiklinkProvider,
} from '../lib/rooms/hiklink-provider.js'
import { runProviderConformance } from '../lib/rooms/data-provider.js'
import { tempDir } from './fixtures/tmpdir.mjs'

const ORIGIN = 'https://moa.example.test/hiklinkcliapi'

function jsonResponse(body, { status = 200 } = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function okBody(data) {
  return { errcode: 0, errmsg: '', data }
}

/** 用 hostname 派生的机器密钥封口令 —— 模拟旧版 dsh-hiklink 写下的记录。 */
function sealKeptPassword(username, password) {
  const key = scryptSync(`${hostname()}|${userInfo().username}`, 'dsh-hiklink-cli-vault', 32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()])
  return [username, {
    account: username,
    cipher: ['aes256gcm', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join('$'),
    updatedAt: Date.now(),
    method: 'aes256-machine',
  }]
}

function writeKeptPassword(dir, username, password) {
  const [account, entry] = sealKeptPassword(username, password)
  const file = join(dir, 'cli-kept-password.json')
  writeFileSync(file, JSON.stringify({ [account]: entry }))
  return file
}

function jwt(claims) {
  const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${head}.${body}.sig`
}

function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init = {}) => {
    const call = { url: String(url), init }
    calls.push(call)
    return handler(call)
  }
  impl.calls = calls
  return impl
}

/* ───────────────────────── 加密 / 登录 ───────────────────────── */

test('HikLink：口令按 RSA_NO_PADDING 打成固定 256 字节块', () => {
  const block = encryptPassword('0123456789abcdef0123456789abcdef', 'secret')
  assert.equal(Buffer.from(block, 'base64').length, 256)
  // NO_PADDING 是确定性填充：同样输入必须得到同样密文（PKCS#1 随机填充会不同）
  assert.equal(encryptPassword('0123456789abcdef0123456789abcdef', 'secret'), block)
  assert.throws(() => encryptPassword('pc', 'x'.repeat(300)), /口令过长/)
})

test('HikLink：登录只发一份加密口令，成功返回 token', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(okBody({ token: 'jwt-token' })))
  const res = await loginHiklink({ username: 'yingyiyang', password: 'p@ss', pcCode: 'a'.repeat(32), origin: ORIGIN, fetchImpl })
  assert.equal(res.ok, true)
  assert.equal(res.token, 'jwt-token')
  const form = new URLSearchParams(fetchImpl.calls[0].init.body)
  assert.equal(form.get('uid'), 'yingyiyang')
  assert.equal(form.get('rsaVer'), 'V2209')
  assert.equal(form.get('pcCode'), 'a'.repeat(32))
  const encrypted = Buffer.from(form.get('password'), 'base64')
  assert.equal(encrypted.length, 256)
  // RSA 之后密文里当然看不到明文；能验的是「发出去的是密文，且请求体里没有口令明文」
  assert.ok(!fetchImpl.calls[0].init.body.includes('p@ss'))
})

test('HikLink：登录被拒（40020）不冒充「网络问题」', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ errcode: 40020, errmsg: '账号或密码错误' }))
  const res = await loginHiklink({ username: 'yingyiyang', password: 'bad', pcCode: 'b'.repeat(32), origin: ORIGIN, fetchImpl })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'hiklink_login_rejected')
})

test('HikLink：账号形态不对在本地就挡掉，不白扣一次登录额度', async () => {
  const fetchImpl = fakeFetch(() => { throw new Error('不该出网') })
  const res = await loginHiklink({ username: 'bad name', password: 'x', pcCode: 'c'.repeat(32), origin: ORIGIN, fetchImpl })
  assert.equal(res.code, 'hiklink_invalid_username')
  assert.equal(fetchImpl.calls.length, 0)
})

/* ───────────────────────── 信封 / 错误码 ───────────────────────── */

test('HikLink：errcode 与 HTTP 状态各归各位', async () => {
  assert.equal((await hiklinkRequest('/x', { token: 't', fetchImpl: fakeFetch(() => jsonResponse(okBody({ a: 1 }))) })).data.a, 1)

  const expired = await hiklinkRequest('/x', { token: 't', fetchImpl: fakeFetch(() => jsonResponse({ errcode: 40030, errmsg: 'token' })) })
  assert.equal(expired.code, 'hiklink_token_expired')

  const limited = await hiklinkRequest('/x', { token: 't', fetchImpl: fakeFetch(() => jsonResponse({ errcode: 70003, errmsg: '频繁' })) })
  assert.equal(limited.code, 'hiklink_rate_limited')
  assert.equal(limited.retryAfterMs, 120000)

  const forbidden = await hiklinkRequest('/x', { token: 't', fetchImpl: fakeFetch(() => new Response('', { status: 403 })) })
  assert.equal(forbidden.code, 'hiklink_auth_required')

  const scoped = await hiklinkRequest('/x', { token: 't', permissionSensitive: true, fetchImpl: fakeFetch(() => new Response('', { status: 403 })) })
  assert.equal(scoped.code, 'hiklink_upstream_rejected')

  const offline = await hiklinkRequest('/x', { token: 't', fetchImpl: async () => { throw new Error('ECONNRESET') } })
  assert.equal(offline.code, 'hiklink_unavailable')

  const garbage = await hiklinkRequest('/x', { token: 't', fetchImpl: fakeFetch(() => new Response('<html>', { status: 200 })) })
  assert.equal(garbage.code, 'hiklink_invalid_response')

  // 错误正文要脱敏：上游把 token 回显进 errmsg 时不能原样带回模型
  const leaked = ['eyJhbGciOiJIUzI1NiJ9', 'eyJ1aWQiOiJ5aW5neWl5YW5nIn0', 'c2lnbmF0dXJlLXNpZ25hdHVyZQ'].join('.')
  const echoed = await hiklinkRequest('/x', { token: 't', fetchImpl: fakeFetch(() => jsonResponse({ errcode: 90001, errmsg: `bad token ${leaked}` })) })
  assert.equal(echoed.ok, false)
  assert.ok(!String(echoed.detail).includes('eyJhbGciOiJIUzI1NiJ9'), echoed.detail)
})

test('HikLink：token 的 exp 与账号从 JWT 里读，不猜', () => {
  const token = jwt({ uid: 'yingyiyang', exp: 1_800_000_000 })
  assert.equal(tokenExpiresAt(token), 1_800_000_000_000)
  assert.equal(tokenUsername(token), 'yingyiyang')
  assert.equal(tokenExpiresAt('not-a-jwt'), 0)
  assert.equal(tokenUsername(''), '')
})

/* ───────────────────────── 本机口令 ───────────────────────── */

test('HikLink：本机保存的口令能解开（老记录用 hostname 派生密钥）', () => {
  const dir = tempDir('hiklink-test-')
  const file = writeKeptPassword(dir, 'yingyiyang', 'kept-secret')
  const kept = readKeptPassword({ file })
  assert.equal(kept.ok, true)
  assert.equal(kept.username, 'yingyiyang')
  assert.equal(kept.password, 'kept-secret')
  assert.equal(readKeptPassword({ file, account: 'yingyiyang' }).ok, true)
  assert.equal(readKeptPassword({ file, account: 'someone' }).code, 'hiklink_no_credentials')
})

test('HikLink：口令文件缺失/解不开都明确报，不返回空口令去登录', () => {
  const dir = tempDir('hiklink-test-')
  assert.equal(readKeptPassword({ file: join(dir, 'nope.json') }).code, 'hiklink_no_credentials')
  const file = join(dir, 'bad.json')
  writeFileSync(file, JSON.stringify({ yingyiyang: { account: 'yingyiyang', cipher: 'dpapi.AAAA', method: 'dpapi' } }))
  assert.equal(readKeptPassword({ file }).code, 'hiklink_kept_password_unreadable')
})

test('HikLink：pcCode 持久且不重复生成（换一次就等于多一条设备记录）', () => {
  const dir = tempDir('hiklink-test-')
  const first = readOrCreatePcCode(dir)
  const second = readOrCreatePcCode(dir)
  assert.match(first, /^[a-f0-9]{32}$/)
  assert.equal(first, second)
  assert.deepEqual(readdirSync(dir), ['hiklink-device.json'])
  assert.equal(JSON.parse(readFileSync(join(dir, 'hiklink-device.json'), 'utf8')).pcCode, first)
})

/* ───────────────────────── token 源 ───────────────────────── */

function tokenSourceFixture({ password = 'kept-secret', token = 'minted-token', exp = () => Math.floor(Date.now() / 1000) + 3600 } = {}) {
  const dir = tempDir('hiklink-test-')
  const kept = writeKeptPassword(dir, 'yingyiyang', password)
  let logins = 0
  const fetchImpl = fakeFetch((call) => {
    if (call.url.endsWith('/login/cli')) {
      logins += 1
      return jsonResponse(okBody({ token: jwt({ uid: 'yingyiyang', exp: exp() }) }))
    }
    return jsonResponse(okBody({}))
  })
  const source = createHiklinkTokenSource({
    stateDir: join(dir, 'state'),
    keptPasswordFile: kept,
    origin: ORIGIN,
    fetchImpl,
    marginMs: 60_000,
  })
  return { dir, source, fetchImpl, logins: () => logins }
}

test('HikLink：有本机口令就换票，缓存命中不再换第二张', async () => {
  const { dir, source, logins } = tokenSourceFixture()
  const first = await source.getToken()
  assert.equal(first.ok, true)
  assert.equal(first.source, 'kept-password')
  const second = await source.getToken()
  assert.equal(second.source, 'cache')
  assert.equal(logins(), 1)
  // token 绝不落盘：状态目录里只允许设备号
  assert.deepEqual(readdirSync(join(dir, 'state')), ['hiklink-device.json'])
  assert.match(source.tokenHint(), /^sha256:/)
})

test('HikLink：并发取票只换一张（每日额度只有一次）', async () => {
  const { dir, source, logins } = tokenSourceFixture()
  const results = await Promise.all([source.getToken(), source.getToken(), source.getToken()])
  assert.deepEqual(results.map((r) => r.ok), [true, true, true])
  assert.equal(logins(), 1)
})

test('HikLink：外部 token 优先，不碰口令与网络', async () => {
  const dir = tempDir('hiklink-test-')
  const source = createHiklinkTokenSource({
    stateDir: dir,
    keptPasswordFile: join(dir, 'missing.json'),
    readToken: () => 'env-token',
    fetchImpl: async () => { throw new Error('不该出网') },
  })
  const res = await source.getToken()
  assert.equal(res.ok, true)
  assert.equal(res.source, 'external')
  assert.equal(res.token, 'env-token')
})

test('HikLink：快过期时会重新换票；force 也会重新换', async () => {
  const { dir, source, logins } = tokenSourceFixture({ exp: () => Math.floor(Date.now() / 1000) + 30 })
  assert.equal((await source.getToken()).ok, true)
  const again = await source.getToken()
  assert.equal(again.source, 'kept-password')
  assert.equal(logins(), 2)
  const forced = await source.refresh()
  assert.equal(forced.ok, true)
  assert.equal(logins(), 3)
})

test('HikLink：没有口令也没有 token 时给出可执行的动作', async () => {
  const dir = tempDir('hiklink-test-')
  const source = createHiklinkTokenSource({ stateDir: dir, keptPasswordFile: join(dir, 'missing.json') })
  const res = await source.getToken()
  assert.equal(res.ok, false)
  assert.equal(res.code, 'hiklink_no_credentials')
  assert.deepEqual(source.status().lastFailure ? Object.keys(source.status().lastFailure) : [], ['code', 'at'])
})

/* ───────────────────────── 消息读取 / 发送 ───────────────────────── */

const RAW_ROWS = [
  { chatNo: '123', seqId: 12, messageId: 'm12', msgType: 'text', content: '第二条', senderUid: 'a', senderName: 'A', gmtSend: 1_700_000_002_000 },
  { chatNo: '123', seqId: 10, messageId: 'm10', msgType: 'text', content: '第一条', senderUid: 'b', senderName: 'B', gmtSend: 1_700_000_000_000 },
  { chatNo: '123', seqId: 13, messageId: 'm13', msgType: 'text', content: '已撤回', senderUid: 'a', senderName: 'A', gmtSend: 1_700_000_003_000, removeStatus: true },
]

test('HikLink：消息投影保留判定需要的东西，撤回的清正文', () => {
  const message = projectMessage(RAW_ROWS[2])
  assert.equal(message.content, '')
  assert.equal(message.removed, true)
  assert.equal(message.seqId, '13')
  assert.equal(projectMessage(RAW_ROWS[0]).sentAt, 1_700_000_002_000)
})

test('HikLink：范围读取升序返回，序号空洞不算错', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(okBody([RAW_ROWS[0], RAW_ROWS[1]])))
  const res = await readMessageRange('t', '123', 10, 12, { origin: ORIGIN, fetchImpl })
  assert.equal(res.ok, true)
  assert.deepEqual(res.items.map((m) => m.seqId), ['10', '12'])
  const query = new URLSearchParams(fetchImpl.calls[0].url.split('?')[1])
  assert.equal(query.get('chatNo'), '123')
  assert.equal(query.get('beginSeqId'), '10')
  assert.equal(query.get('endSeqId'), '12')
})

test('HikLink：分页按 maxId 倒着取，页 1 是最新一页', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(okBody([RAW_ROWS[0]])))
  const res = await listMessages('t', '123', { page: 1, pageSize: 5, maxId: 12 }, { origin: ORIGIN, fetchImpl })
  assert.equal(res.ok, true)
  assert.equal(res.hasMore, true)
  assert.equal(res.items[0].seqId, '12')
})

test('HikLink：会话详情把 maxId 当轮询锚点，chatNo 不符就判无效响应', async () => {
  const good = fakeFetch(() => jsonResponse(okBody({ chatNo: '123', chatName: '文件传输助手', chatType: 'FILE_HELPER', maxId: 42 })))
  const detail = await getChatDetail('t', '123', { origin: ORIGIN, fetchImpl: good })
  assert.equal(detail.chat.maxId, 42)

  const bad = fakeFetch(() => jsonResponse(okBody({ chatNo: '999', chatName: 'x', chatType: 'FILE_HELPER' })))
  assert.equal((await getChatDetail('t', '123', { origin: ORIGIN, fetchImpl: bad })).code, 'hiklink_invalid_response')

  assert.equal((await getChatDetail('t', 'not-a-chat', { origin: ORIGIN, fetchImpl: good })).code, 'hiklink_invalid_input')
})

test('HikLink：超界内容在本地挡掉，省一次限流额度', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(okBody({})))
  assert.equal((await sendText('t', '123', '', { origin: ORIGIN, fetchImpl })).code, 'hiklink_invalid_content')
  assert.equal((await sendText('t', '123', '   ', { origin: ORIGIN, fetchImpl })).code, 'hiklink_invalid_content')
  assert.equal((await sendText('t', '123', 'x'.repeat(2001), { origin: ORIGIN, fetchImpl })).code, 'hiklink_invalid_content')
  assert.equal((await sendText('t', '123', 'a\u0000b', { origin: ORIGIN, fetchImpl })).code, 'hiklink_invalid_content')
  assert.equal((await sendText('t', '123', '中'.repeat(2800), { origin: ORIGIN, fetchImpl })).code, 'hiklink_invalid_content')
  assert.equal(fetchImpl.calls.length, 0)

  const fine = fakeFetch(() => jsonResponse(okBody({})))
  const sent = await sendText('t', '123', '你好', { origin: ORIGIN, fetchImpl: fine })
  assert.equal(sent.ok, true)
  assert.equal(new URLSearchParams(fine.calls[0].init.body).get('content'), '你好')
})

test('HikLink：探活把「过期 / 限流 / 不可用」分开，给的动作不同', async () => {
  const expired = await probeToken('t', { origin: ORIGIN, fetchImpl: fakeFetch(() => jsonResponse({ errcode: 40030 })) })
  assert.equal(expired.state, 'expired')
  const limited = await probeToken('t', { origin: ORIGIN, fetchImpl: fakeFetch(() => jsonResponse({ errcode: 70003 })) })
  assert.equal(limited.state, 'rate_limited')
  const down = await probeToken('t', { origin: ORIGIN, fetchImpl: async () => { throw new Error('offline') } })
  assert.equal(down.state, 'unavailable')
})

/* ───────────────────────── provider 针脚 ───────────────────────── */

test('HikLink：消息条目保留编号与作者，键/水位稳定', () => {
  const item = mapMessageToItem(projectMessage(RAW_ROWS[0]))
  assert.equal(item.number, 12)
  assert.equal(item.title, '第二条')
  assert.equal(item.body, '第二条')
  assert.equal(item.user.login, 'a')
  assert.equal(item.user.name, 'A')
  assert.equal(item.state, 'open')
  assert.equal(hiklinkItemKey(item), 'hiklink:123#12')
  assert.equal(hiklinkItemCursor(item), '12')
  assert.equal(hiklinkItemCursor({ number: 7 }), '7')
})

test('HikLink provider：list 从会话读消息，since 过滤，命中 token 过期会换票重试一次', async () => {
  const dir = tempDir('hiklink-test-')
  const tokenSource = createHiklinkTokenSource({
    stateDir: dir,
    readToken: () => 't',
    fetchImpl: async () => { throw new Error('不该出网换票') },
  })
  let attempts = 0
  const fetchImpl = fakeFetch((call) => {
    if (call.url.includes('/im/chat/')) {
      return jsonResponse(okBody({ chatNo: '123', chatName: '群', chatType: 'GROUP', maxId: 13 }))
    }
    attempts += 1
    if (attempts === 1) return jsonResponse({ errcode: 40030, errmsg: 'token' })
    return jsonResponse(okBody([RAW_ROWS[0], RAW_ROWS[2]]))
  })
  const provider = createHiklinkProvider({ tokenSource, chatNo: '123', fetchImpl, origin: ORIGIN })
  const listed = await provider.list({ perPage: 5, since: '2023-11-14T22:13:20.000Z' })
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.items.map((item) => item.number), [12, 13])
  // maxId=13、页大小 5 → begin=9 > 1，说明还有更早的消息可翻
  assert.equal(listed.truncated, true)
})

test('HikLink provider：ack 不带 note 只记一笔，带了才真的发消息', async () => {
  const dir = tempDir('hiklink-test-')
  const tokenSource = createHiklinkTokenSource({ stateDir: dir, readToken: () => 't' })
  const fetchImpl = fakeFetch(() => jsonResponse(okBody({})))
  const provider = createHiklinkProvider({ tokenSource, chatNo: '123', fetchImpl, origin: ORIGIN })

  const quiet = await provider.acknowledge({ number: 5 })
  assert.deepEqual(quiet, { ok: true, cursor: '5', sent: false })
  assert.equal(fetchImpl.calls.length, 0)

  const spoken = await provider.acknowledge({ number: 5, note: '已处理' })
  assert.equal(spoken.ok, true)
  assert.equal(spoken.sent, true)
  assert.equal(new URLSearchParams(fetchImpl.calls[0].init.body).get('content'), '已处理')
})

test('HikLink provider：能力声明与实际针脚一致，能过一致性检查', async () => {
  const dir = tempDir('hiklink-test-')
  const tokenSource = createHiklinkTokenSource({ stateDir: dir, readToken: () => 't' })
  const fetchImpl = fakeFetch((call) => {
    if (call.url.includes('/im/chat/')) return jsonResponse(okBody({ chatNo: '123', chatName: '群', chatType: 'GROUP', maxId: 1 }))
    return jsonResponse(okBody([{ chatNo: '123', seqId: 1, msgType: 'text', content: 'conformance', senderUid: 'u', gmtSend: 1_700_000_000_000 }]))
  })
  const provider = createHiklinkProvider({ tokenSource, chatNo: '123', fetchImpl, origin: ORIGIN })
  assert.deepEqual(provider.capabilities(), ['issues', 'messages', 'ack'])
  const checks = await runProviderConformance(provider)
  assert.equal(checks.every((check) => check.ok), true, JSON.stringify(checks))
})

test('HikLink provider：没有 token 时 list 返回可读错误而不是抛', async () => {
  const dir = tempDir('hiklink-test-')
  const tokenSource = createHiklinkTokenSource({ stateDir: dir, keptPasswordFile: join(dir, 'missing.json') })
  const provider = createHiklinkProvider({ tokenSource, chatNo: '123' })
  const listed = await provider.list({})
  assert.equal(listed.ok, false)
  assert.equal(listed.code, 'hiklink_no_credentials')
  assert.match(listed.error, /凭据/)
})
