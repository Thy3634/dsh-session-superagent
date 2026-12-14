#!/usr/bin/env node
/**
 * HikLink 连接真机探针（手动跑，不进单测、不进门禁）。
 *
 * 单测里所有请求都是假的，所以「协议拼对了没有」只能靠这个脚本对着
 * `moa.hikvision.com` 真打一次。它按顺序验证：换票 → 探活 → 会话详情 → 读最新消息，
 * 每一步失败都会说清是哪一步、下一步该做什么。
 *
 * 用法：
 *   node scripts/hiklink-smoke.mjs                 # 文件传输助手 + 最新 5 条
 *   node scripts/hiklink-smoke.mjs --chat 123456   # 指定会话
 *   node scripts/hiklink-smoke.mjs --send 你好      # 顺带发一条（默认不发）
 *   node scripts/hiklink-smoke.mjs --json          # 机器可读
 *
 * 提醒：token 只在内存，**每跑一次就是一次真实登录**。HikLink 的登录额度很紧，
 * 调试时能用 `HIKLINK_TOKEN=...` 就别反复换票。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  createHiklinkTokenSource, probeToken, getChatDetail, getFileHelperChat, listMessages, sendText,
} from '../lib/hiklink.js'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
function value(name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : ''
}

const asJson = flag('--json')
const chatNoArg = value('--chat')
const sendArg = value('--send')
const page = Number(value('--page') || 1) || 1

const stateDir = process.env.DSH_SUPERAGENT_STATE || join(homedir(), '.dsh', 'state', 'session-superagent')
const steps = []
function record(step, result) {
  steps.push({ step, ok: result.ok !== false, ...result })
  if (!asJson) {
    const mark = result.ok === false ? '✖' : '✔'
    const extra = result.detail || result.error || ''
    console.log(`${mark} ${step}${extra ? '：' + extra : ''}`)
  }
  return result
}

function done(code, summary) {
  if (asJson) console.log(JSON.stringify({ ok: code === 0, summary, steps }, null, 2))
  else console.log(`\n${code === 0 ? '结果：连接可用' : '结果：失败（' + summary + '）'}`)
  process.exit(code)
}

const tokenSource = createHiklinkTokenSource({ stateDir })
const minted = await tokenSource.getToken()
if (!minted.ok) done(1, `${minted.code}：${minted.error}`)
const expiry = minted.expiresAt ? ' / 到期 ' + new Date(minted.expiresAt).toISOString() : ''
record('换票', { ok: true, detail: `${minted.source} / ${tokenSource.tokenHint()}${expiry}` })
const token = minted.token

const probe = await probeToken(token)
if (!probe.ok) done(1, `探活返回 ${probe.state}`)
record('探活', { ok: true, detail: probe.state })

let chatNo = chatNoArg
if (!chatNo) {
  const helper = await getFileHelperChat(token)
  if (!helper.ok) done(1, `解析文件传输助手失败：${helper.code}`)
  chatNo = helper.chatNo
  record('文件传输助手', { ok: true, detail: `${helper.chatNo} ${helper.chatName}` })
}

const detail = await getChatDetail(token, chatNo)
if (!detail.ok) done(1, `会话详情失败：${detail.code}`)
record('会话详情', { ok: true, detail: `${detail.chat.name}（${detail.chat.type}）maxId=${detail.chat.maxId ?? '?'}` })

const listed = await listMessages(token, chatNo, { page, pageSize: 5, maxId: detail.chat.maxId })
if (!listed.ok) done(1, `读消息失败：${listed.code}`)
record('读消息', { ok: true, detail: `${listed.items.length} 条（${listed.items.map((m) => m.seqId).join(',') || '空'}）` })
if (!asJson) {
  for (const message of listed.items.slice(-5)) {
    const when = message.sentAt ? new Date(message.sentAt).toISOString().slice(5, 16).replace('T', ' ') : '?'
    const who = message.senderName || message.senderUsername || '?'
    const text = String(message.content || '').replace(/\s+/g, ' ').slice(0, 60)
    console.log(`   #${message.seqId} ${when} ${who}: ${text}`)
  }
}

if (sendArg) {
  const sent = await sendText(token, chatNo, sendArg)
  if (!sent.ok) done(1, `发消息失败：${sent.code}`)
  record('发消息', { ok: true, detail: `${sendArg.length} 字符` })
}

done(0, 'ok')
