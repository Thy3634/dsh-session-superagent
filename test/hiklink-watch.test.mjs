// HikLink 守（watch）用例：会话消息 → 条目 → 唤醒 → ack 回话。
//
// 全部走假 fetch：真机额度（登录 1 次/日、接口 2~3 次/分钟）经不起测试反复打。
// 这里盯四件事：
//   1. 首次轮询只建基线，不把历史消息全投一遍；
//   2. 新消息能进共用管线并被唤醒，自己发的消息不叫醒自己；
//   3. 限流不推进水位、不丢消息（下一轮还会读到）；
//   4. ack 的 note 作为消息发出，且不把 outbox 标记塞给真人。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-hiklink-watch-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'
delete process.env.HIKLINK_TOKEN

const { __test, apply } = await import('../lib/index.js?hiklink-watch=' + Date.now())
const { parseRepoSpec, formatHiklinkText } = await import('../lib/watch.js')

const envBaseline = { ...process.env }
const fetchBaseline = globalThis.fetch

test.afterEach(() => {
  globalThis.fetch = fetchBaseline
  for (const key of Object.keys(process.env)) { if (!(key in envBaseline)) delete process.env[key] }
  Object.assign(process.env, envBaseline)
})

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
/** 造一张能被 tokenUsername() 解出 uid 的假 JWT（不需要签名，本地只看 payload）。 */
const jwt = (uid) => [b64url({ alg: 'HS256' }), b64url({ uid, exp: Math.floor(Date.now() / 1000) + 3600 }), 'sig'].join('.')

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const ok = (data) => json({ errcode: 0, errmsg: '', data })

/** 按路径前缀分发的假 fetch；`/hiklinkcliapi` 前缀先剥掉，测试里只写业务路径。 */
function stubFetch(routes) {
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+\/hiklinkcliapi/, '')
    const keys = Object.keys(routes).sort((a, b) => b.length - a.length)
    for (const key of keys) {
      if (path.startsWith(key)) return routes[key](path, init)
    }
    throw new Error('unexpected HikLink request: ' + path)
  }
}

const message = (seqId, over = {}) => ({
  chatNo: '123',
  seqId,
  messageId: 'm' + seqId,
  msgType: 'text',
  content: '第' + seqId + '条',
  senderUid: 'other',
  senderName: '别人',
  gmtSend: 1_700_000_000_000 + seqId * 1000,
  ...over,
})

const tools = []
const routes = new Map()

function makeCtx() {
  const agent = { status: 'idle' }
  return {
    tools: { register: (tool) => tools.push(tool) },
    webServer: {
      getOrigin: () => 'http://127.0.0.1:65467',
      register: (route) => { routes.set(route.path, route); return () => {} },
    },
    agents: { currentInitiator: () => ({ id: 's1' }), get: () => agent },
    get: () => null,
    effect: (fn) => fn(),
    inject: () => {},
  }
}

function makeReq(method, url, body) {
  const handlers = {}
  const req = {
    method, url, headers: {},
    on(event, cb) { (handlers[event] ||= []).push(cb); return req },
    destroy() {},
  }
  queueMicrotask(() => {
    if (body !== undefined) for (const cb of handlers.data || []) cb(Buffer.from(body))
    for (const cb of handlers.end || []) cb()
  })
  return req
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    chunks: [],
    setHeader(key, value) { this.headers[key] = value },
    end(chunk) { if (chunk !== undefined) this.chunks.push(chunk) },
    get body() { return this.chunks.join('') },
    json() { return JSON.parse(this.body) },
  }
}

/** 面板 /state 与 /watch 走真实路由处理器：id 形状不一致会静默建出两条孪生守。 */
async function callRoute(method, path, body) {
  const route = routes.get(path.split('?')[0])
  assert.ok(route, '路由不存在：' + path.split('?')[0])
  const res = makeRes()
  await route.handler(makeReq(method, path, body === undefined ? undefined : JSON.stringify(body)), res)
  return res
}

function makeEntry(over = {}) {
  const entry = {
    id: 'hiklink:123#s1',
    repo: '123',
    provider: 'hiklink',
    sessionId: 's1',
    intervalSec: 60,
    enabled: true,
    observe: false,
    ackLabel: '主理鱼:已处理',
    batchLimit: 5,
    wakeTimes: [],
    history: [],
    filters: { labels: [], ignoreLabels: [], skipBots: false, skipDrafts: false, skipClosed: false },
    watermarkVersion: 2,
    round: 1,
    obs: {},
    ...over,
  }
  const state = __test.readState()
  state.watchers = state.watchers || {}
  state.watchers[entry.id] = entry
  __test.writeState(state)
  return entry
}

function captureWake(sent) {
  return (ctx, sessionId, text, onSettled) => {
    sent.push(text)
    if (onSettled) onSettled({ ok: true })
    return { ok: true }
  }
}

test('HikLink 守：写法、id 与显示串一致，坏编号当场拒绝', () => {
  const parsed = parseRepoSpec('hiklink:20420220222112685')
  assert.deepEqual(parsed, { ok: true, provider: 'hiklink', repo: '20420220222112685', host: '', spec: 'hiklink:20420220222112685' })
  assert.equal(parseRepoSpec('hiklink:abc').ok, false)
  assert.equal(parseRepoSpec('hiklink:').ok, false)
  // 裸数字不猜：猜错就是一条每轮 404 的死守
  assert.equal(parseRepoSpec('20420220222112685').ok, false)
  assert.equal(__test.watcherIdFor({ provider: 'hiklink', repo: '123', sessionId: 's1' }), 'hiklink:123#s1')
  assert.equal(__test.repoSpecOf({ provider: 'hiklink', repo: '123' }), 'hiklink:123')
})

test('HikLink 守：首次轮询只建基线，不把历史消息全投一遍', async () => {
  const entry = makeEntry()
  const sent = []
  process.env.HIKLINK_TOKEN = jwt('me')
  stubFetch({
    '/im/chat/123': () => ok({ chatNo: '123', chatName: '文件传输助手', chatType: 'FILE_HELPER', maxId: 152 }),
  })

  await __test.pollHiklinkOnce(makeCtx(), entry, 60_000, null, { wake: captureWake(sent) })

  assert.equal(sent.length, 0, '建守不该把 152 条历史全唤醒')
  assert.equal(entry.hiklinkLastSeq, 152)
  assert.match(String(entry.lastDeferred), /基线/)
})

test('HikLink 守：新消息叫醒、自己发的滤掉、送达后水位前进', async () => {
  const entry = makeEntry({ hiklinkLastSeq: 100, chatName: '文件传输助手' })
  const sent = []
  process.env.HIKLINK_TOKEN = jwt('me')
  stubFetch({
    '/im/chat/123': () => ok({ chatNo: '123', chatName: '项目群', chatType: 'GROUP', maxId: 102 }),
    '/im/messages': () => ok([
      message(101, { content: '帮我看下这个报错' }),
      message(102, { content: '（这是我刚回的）', senderUid: 'me', senderName: '我' }),
    ]),
  })

  const ctx = makeCtx()
  apply(ctx)
  await __test.pollHiklinkOnce(ctx, entry, 60_000, null, { wake: captureWake(sent) })
  await new Promise((resolve) => setTimeout(resolve, 30))

  assert.equal(sent.length, 1, '应该只唤醒别人发的那一条')
  assert.match(sent[0], /#101/)
  assert.match(sent[0], /帮我看下这个报错/)
  assert.ok(!sent[0].includes('#102'), '自己发的消息不该出现在唤醒里: ' + sent[0])
  assert.match(sent[0], /watch_ack/)
  assert.equal(entry.hiklinkLastSeq, 102, '送达之后水位才能推进')
})

test('HikLink 守：文件传输助手只有自己发的消息，默认放开（否则建完永不叫醒）', async () => {
  const entry = makeEntry({ hiklinkLastSeq: 100, chatName: '文件传输助手' })
  const sent = []
  process.env.HIKLINK_TOKEN = jwt('me')
  stubFetch({
    '/im/chat/123': () => ok({ chatNo: '123', chatName: '文件传输助手', chatType: 'FILE_HELPER', maxId: 101 }),
    '/im/messages': () => ok([message(101, { content: '提醒我明天发版', senderUid: 'me', senderName: '我' })]),
  })

  const ctx = makeCtx()
  apply(ctx)
  await __test.pollHiklinkOnce(ctx, entry, 60_000, null, { wake: captureWake(sent) })
  await new Promise((resolve) => setTimeout(resolve, 30))

  assert.equal(sent.length, 1, '文件传输助手不该被「自己发的」规则吞掉')
  assert.match(sent[0], /提醒我明天发版/)
})

test('HikLink 守：群聊里显式 includeSelf 才放开自己发的消息', async () => {
  const entry = makeEntry({ hiklinkLastSeq: 100, includeSelf: true })
  const sent = []
  process.env.HIKLINK_TOKEN = jwt('me')
  stubFetch({
    '/im/chat/123': () => ok({ chatNo: '123', chatName: '项目群', chatType: 'GROUP', maxId: 101 }),
    '/im/messages': () => ok([message(101, { content: '我自己的备注', senderUid: 'me', senderName: '我' })]),
  })

  const ctx = makeCtx()
  apply(ctx)
  await __test.pollHiklinkOnce(ctx, entry, 60_000, null, { wake: captureWake(sent) })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(sent.length, 1)
})

test('HikLink 守：限流时只等 60 秒，不推进水位也不丢消息', async () => {
  const entry = makeEntry({ hiklinkLastSeq: 100 })
  const sent = []
  process.env.HIKLINK_TOKEN = jwt('me')
  stubFetch({ '/im/chat/123': () => json({ errcode: 70003, errmsg: 'too frequent' }) })

  await __test.pollHiklinkOnce(makeCtx(), entry, 60_000, null, { wake: captureWake(sent) })

  assert.equal(sent.length, 0)
  assert.equal(entry.deferReason, 'ratelimit')
  assert.ok(Date.parse(entry.nextAt) > Date.now(), '要排一个未来的重试时间，而不是立刻再打')
  assert.equal(entry.hiklinkLastSeq, 100, '限流不能推进水位，否则这几条永久丢失')
})

test('HikLink 守：没有新消息时安静等待，不制造唤醒', async () => {
  const entry = makeEntry({ hiklinkLastSeq: 152 })
  const sent = []
  process.env.HIKLINK_TOKEN = jwt('me')
  stubFetch({
    '/im/chat/123': () => ok({ chatNo: '123', chatName: '文件传输助手', chatType: 'FILE_HELPER', maxId: 152 }),
  })

  await __test.pollHiklinkOnce(makeCtx(), entry, 60_000, null, { wake: captureWake(sent) })
  assert.equal(sent.length, 0)
  assert.equal(entry.deferReason, 'unchanged')
})

test('HikLink 唤醒文案：文件消息不摊 JSON，编号在行首，带 ack 用法', () => {
  const text = formatHiklinkText({ repo: '123', chatName: '文件传输助手' }, [
    { number: 151, updated_at: '2026-12-08T10:22:53.044Z', user: { name: '应祎阳' }, body: '{"name":"title-page-breadcrumb.png","size":107438,"flag":"BLUE"}' },
    { number: 152, updated_at: '2026-12-10T04:07:16.864Z', user: { name: '应祎阳' }, body: '第一行\n第二行' },
  ], { brandName: '主理鱼' })

  assert.match(text, /HikLink 会话「文件传输助手」有 2 条新消息/)
  assert.match(text, /#151 2026-12-08 10:22Z 应祎阳: \[文件\] title-page-breadcrumb\.png（105 KB）/)
  assert.match(text, /#152 .* 应祎阳: 第一行 第二行/)
  assert.match(text, /watch_ack\(\{ number: <序号>, note: "回复内容", comment: true \}\)/)
})

test('HikLink ack：note 作为消息发出去，且不带 outbox 标记', async () => {
  makeEntry({ hiklinkLastSeq: 101 })
  process.env.HIKLINK_TOKEN = jwt('me')
  const bodies = []
  stubFetch({
    '/im/chat/123': () => ok({ chatNo: '123', chatName: '文件传输助手', chatType: 'FILE_HELPER', maxId: 101 }),
    '/im/message/send': (path, init) => { bodies.push(new URLSearchParams(init.body)); return ok({}) },
  })

  const receipt = await __test.sendRuntimeOutboxMessage(makeCtx(), {
    id: 'ack-1',
    ticketId: 'ticket:hiklink:123#101',
    channel: { type: 'ack', watcherId: 'hiklink:123#s1', repo: '123', number: '101', label: '主理鱼:已处理', kind: 'issue', comment: true },
    body: '收到，我看一下',
  })

  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].get('content'), '收到，我看一下', '真人看到的应该是原话，不是带 HTML 注释的版本')
  assert.equal(bodies[0].get('chatNo'), '123')
})

test('HikLink ack：只记一笔（comment=false）不发任何请求', async () => {
  makeEntry({ hiklinkLastSeq: 101 })
  process.env.HIKLINK_TOKEN = jwt('me')
  let sent = 0
  stubFetch({
    '/im/chat/123': () => ok({ chatNo: '123', chatName: '文件传输助手', chatType: 'FILE_HELPER', maxId: 101 }),
    '/im/message/send': () => { sent += 1; return ok({}) },
  })

  const receipt = await __test.sendRuntimeOutboxMessage(makeCtx(), {
    id: 'ack-2',
    ticketId: 'ticket:hiklink:123#101',
    channel: { type: 'ack', watcherId: 'hiklink:123#s1', repo: '123', number: '101', label: '主理鱼:已处理', kind: 'issue', comment: false },
    body: '不回复',
  })

  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  assert.equal(sent, 0, '没要求回话就不该发消息')
})

test('HikLink 面板与工具建出来的是同一条守（id 一致，provider 落盘）', async () => {
  const ctx = makeCtx()
  apply(ctx)
  const created = await callRoute('POST', '/session-superagent/watch', {
    repo: 'hiklink:987654', sessionId: 's1', intervalSec: 60,
  })
  assert.equal(created.statusCode, 200, created.body)
  const body = created.json()
  assert.equal(body.id, 'hiklink:987654#s1')

  const state = __test.readState()
  assert.equal(state.watchers['hiklink:987654#s1'].provider, 'hiklink')
  assert.equal(state.watchers['hiklink:987654#s1'].repo, '987654')

  // 工具路径认同一个 id：否则面板点「暂停」和模型调 watch_stop 会各改一条
  const start = tools.find((tool) => tool.name === 'watch_start')
  assert.ok(start)
  const out = await start.execute({ repo: 'hiklink:987654', intervalSec: 60, includeSelf: true })
  assert.match(String(out), /watching 987654|already/, String(out))
  const after = __test.readState()
  assert.deepEqual(Object.keys(after.watchers).filter((id) => id.startsWith('hiklink:987654#')), ['hiklink:987654#s1'])
  assert.equal(after.watchers['hiklink:987654#s1'].includeSelf, true, 'includeSelf 要真的落盘（参数表收了、apply 漏了是历史高发坑）')

  // watch_stop 用带前缀的写法能停（面板/状态里给人看的就是这个写法）
  const stop = tools.find((tool) => tool.name === 'watch_stop')
  const stopped = await stop.execute({ repo: 'hiklink:987654', delete: true })
  assert.match(String(stopped), /deleted|stopped|removed/i)
  assert.equal(__test.readState().watchers['hiklink:987654#s1'], undefined)
})

test('HikLink 没有 PR：watch_pr_start 与面板 PR 模式都当场拒绝', async () => {
  const pr = tools.find((tool) => tool.name === 'watch_pr_start')
  assert.ok(pr)
  const out = await pr.execute({ repo: 'hiklink:987654' })
  assert.match(String(out), /HikLink 是会话消息源，没有 PR 可评审/)
  assert.deepEqual(Object.keys(__test.readState().watchers || {}).filter((id) => id.startsWith('pr:') && id.includes('hiklink')), [])

  await callRoute('GET', '/session-superagent/state?sessionId=s1')
  const res = await callRoute('POST', '/session-superagent/watch', {
    repo: 'hiklink:987654', sessionId: 's1', intervalSec: 60, watchKind: 'pr',
  })
  assert.equal(res.statusCode, 400, res.body)
  assert.equal(res.json().code, 'unsupported_provider')
  assert.match(res.json().error, /HikLink 是会话消息源/)
})
