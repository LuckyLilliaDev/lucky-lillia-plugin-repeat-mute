import { createTestApp, type TestApp, type TestBot } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.js'

let app: TestApp

beforeEach(async () => {
  app = await createTestApp()
  await app.ctx.plugin(plugin, { baseDuration: 120 })
  vi.spyOn(Math, 'random').mockReturnValue(0)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await app.ctx.registry.delete(plugin)
  await app.dispose()
})

function groupBot(platform = 'ntqq', selfId = 'bot') {
  const getBotGroupState = vi.fn(async () => ({ recv_msg_setting: 'all', member_role: 'admin' }))
  const bot = app.bot({ platform, selfId, internal: { getBotGroupState } })
  const getGuildMember = vi.fn(async (_group: string, userId: string) => ({
    user: { id: userId },
    roles: [{ id: userId === selfId || userId === 'admin' ? '3' : '2', name: userId === selfId || userId === 'admin' ? 'admin' : 'member' }],
  }))
  const muteGuildMember = vi.fn(async (_group: string, _user: string, _duration: number) => {})
  return Object.assign(bot, { getGuildMember, muteGuildMember, getBotGroupState })
}

async function repeat(bot: TestBot, guildId = 'group', userIds = ['first', 'second', 'third', 'fourth'], text = '复读') {
  for (const userId of userIds) await bot.receive(text, { guildId, userId })
}

it('counts follow-up messages and mutes a unique participant after the first two repeats', async () => {
  const bot = groupBot()
  await repeat(bot, 'group', ['first', 'second', 'third'])
  expect(bot.muteGuildMember).not.toHaveBeenCalled()
  expect(await bot.receive('复读', { guildId: 'group', userId: 'fourth' })).toEqual(['还复读？给你禁言个120秒!'])
  expect(bot.getGuildMember).toHaveBeenCalledWith('group', 'bot')
  expect(bot.muteGuildMember).toHaveBeenCalledExactlyOnceWith('group', 'fourth', 120_000)
})

it('uses the official Bot group permission and all-message mode before muting by OpenID', async () => {
  const bot = groupBot('qq', 'appid')
  bot.getBotGroupState.mockResolvedValueOnce({ recv_msg_setting: 'only_mention', member_role: 'admin' })
  bot.getBotGroupState.mockResolvedValueOnce({ recv_msg_setting: 'all', member_role: 'member' })
  await repeat(bot, 'mention-mode')
  await repeat(bot, 'no-permission')
  expect(bot.muteGuildMember).not.toHaveBeenCalled()
  await repeat(bot, 'group-openid', ['first', 'second', 'third', 'member-openid'])
  expect(bot.getBotGroupState).toHaveBeenCalledWith('group-openid')
  expect(bot.getGuildMember).not.toHaveBeenCalledWith('group-openid', 'appid')
  expect(bot.muteGuildMember).toHaveBeenCalledExactlyOnceWith('group-openid', 'member-openid', 120_000)
})

it('keeps streaks separate by bot and group, and breaks them on different message types', async () => {
  const first = groupBot()
  const second = groupBot('ntqq', 'other-bot')
  await repeat(first, 'group', ['a', 'b', 'c'])
  await second.receive('复读', { guildId: 'group', userId: 'd' })
  await first.receive('复读', { guildId: 'other-group', userId: 'd' })
  await first.receive('<audio src="voice"/>', { guildId: 'group', userId: 'd' })
  await first.receive('复读', { guildId: 'group', userId: 'e' })
  expect(first.muteGuildMember).not.toHaveBeenCalled()
  expect(second.muteGuildMember).not.toHaveBeenCalled()
})

it('compares image sources across key renewals and compares face IDs independently of their names', async () => {
  const bot = groupBot()
  for (const n of [1, 2, 3, 4]) {
    await bot.receive(`<img src="https://multimedia.nt.qq.com.cn/download?fileid=image&amp;rkey=${n}"/><face id="7" name="face-${n}"/>`, {
      guildId: 'group', userId: `member-${n}`,
    })
  }
  expect(bot.muteGuildMember).toHaveBeenCalledExactlyOnceWith('group', 'member-4', 120_000)
})

it('does not count delayed or duplicate NTQQ deliveries as consecutive messages', async () => {
  const bot = groupBot()
  for (const sequence of [10, 11, 13, 12, 13, 14, 15]) {
    await bot.receive('复读', {
      guildId: 'group', userId: `member-${sequence}`,
      event: { message: { id: `2|group|${sequence}`, content: '复读' } },
    })
  }
  expect(bot.muteGuildMember).not.toHaveBeenCalled()
  await bot.receive('复读', {
    guildId: 'group', userId: 'member-16',
    event: { message: { id: '2|group|16', content: '复读' } },
  })
  expect(bot.muteGuildMember).toHaveBeenCalledExactlyOnceWith('group', 'member-16', 120_000)
})

it('does not target a group administrator or announce a rejected mute', async () => {
  const bot = groupBot()
  await repeat(bot, 'admin-last', ['first', 'second', 'third', 'admin'])
  expect(bot.muteGuildMember).not.toHaveBeenCalled()
  bot.muteGuildMember.mockRejectedValueOnce(new Error('platform denied'))
  await repeat(bot, 'request-denied')
  expect(bot.muteGuildMember).toHaveBeenCalledTimes(1)
  expect(bot.sent).toEqual([])
})

it('still mutes members when the notice is turned off', async () => {
  await app.ctx.registry.delete(plugin)
  await app.ctx.plugin(plugin, { sendMuteNotice: false })
  const bot = groupBot()
  await repeat(bot)
  expect(bot.muteGuildMember).toHaveBeenCalledExactlyOnceWith('group', 'fourth', 120_000)
  expect(bot.sent).toEqual([])
})

it('sends the custom notice as plain text with the actual mute duration', async () => {
  await app.ctx.registry.delete(plugin)
  await app.ctx.plugin(plugin, {
    baseDuration: 45,
    repeatThreshold: { min: 4, max: 4 },
    muteNoticeText: '<复读禁言> {second} 秒（{second}s）',
  })
  const bot = groupBot('qq', 'appid')
  await repeat(bot, 'group', ['first', 'second', 'third', 'fourth', 'fifth'])
  expect(bot.muteGuildMember).toHaveBeenCalledExactlyOnceWith('group', 'fourth', 90_000)
  expect(bot.sent).toEqual([{ channelId: 'group', content: '&lt;复读禁言&gt; 90 秒（90s）' }])
})

it('scales duration with the repeat count and issues at most one mute per member', async () => {
  vi.mocked(Math.random).mockReturnValue(0.5)
  const bot = groupBot()
  await repeat(bot, 'group', ['first', 'second', 'third', 'a', 'a', 'b', 'b', 'c', 'd'])
  const calls = bot.muteGuildMember.mock.calls
  expect(calls).toHaveLength(2)
  expect(new Set(calls.map(([, user]) => user)).size).toBe(2)
  expect(calls.every(([group, user, duration]) => group === 'group' && ['a', 'b', 'c', 'd'].includes(user) && duration === 720_000)).toBe(true)
})

it.each([
  { min: 4, max: 6, random: 0, trigger: 4 },
  { min: 4, max: 6, random: 0.999, trigger: 6 },
  { min: 5, max: 5, random: 0.5, trigger: 5 },
])('uses the configured threshold $min–$max with random value $random', async ({ min, max, random, trigger }) => {
  vi.mocked(Math.random).mockReturnValue(random)
  await app.ctx.registry.delete(plugin)
  await app.ctx.plugin(plugin, { baseDuration: 120, repeatThreshold: { min, max } })
  const bot = groupBot()
  await repeat(bot, 'group', Array.from({ length: trigger }, (_, index) => `member-${index}`))
  expect(bot.muteGuildMember).not.toHaveBeenCalled()
  await bot.receive('复读', { guildId: 'group', userId: 'last' })
  expect(bot.muteGuildMember).toHaveBeenCalled()
  expect(bot.muteGuildMember.mock.calls[0][2]).toBe((trigger - 2) * 120_000)
})

it('preserves the default range on older configs and validates the new fields', () => {
  expect(plugin.Config({ baseDuration: 90 })).toEqual({
    baseDuration: 90,
    repeatThreshold: { min: 3, max: 12 },
    sendMuteNotice: true,
    muteNoticeText: '还复读？给你禁言个{second}秒!',
  })
  expect(plugin.Config({ repeatThreshold: { max: 20 } }).repeatThreshold).toEqual({ min: 3, max: 20 })
  expect(() => plugin.Config({ repeatThreshold: { min: 6, max: 5 } })).toThrow('最多复读次数须大于或等于最少复读次数')
  expect(() => plugin.Config({ repeatThreshold: { min: 2, max: 5 } })).toThrow()
})

it('persists per-group administrator settings across reloads and accepts zero to disable', async () => {
  const bot = groupBot('qq', 'appid')
  const group = { guildId: 'configured' }
  const admin = { ...group, userId: 'admin' }
  expect(await bot.receive('/设置复读禁言时长 10', group)).not.toContain('已将本群复读基础禁言时长设置为 10 秒。')
  expect(await bot.receive('/设置复读禁言时间 45', admin)).toEqual(['已将本群复读基础禁言时长设置为 45 秒。'])
  await app.ctx.registry.delete(plugin)
  await app.ctx.plugin(plugin, { baseDuration: 120 })
  expect(await bot.receive('/设置复读禁言时长', admin)).toEqual(['本群复读基础禁言时长为 45 秒。'])
  await repeat(bot, 'configured')
  await repeat(bot, 'another-group')
  expect(bot.muteGuildMember.mock.calls).toEqual([
    ['configured', 'fourth', 45_000], ['another-group', 'fourth', 120_000],
  ])
  expect(await bot.receive('/设置复读禁言时长 0', admin)).toEqual(['已关闭本群复读禁言。'])
  await repeat(bot, 'configured')
  expect(bot.muteGuildMember).toHaveBeenCalledTimes(2)
})

it('cancels a pending mute when an administrator disables the rule during the permission lookup', async () => {
  const bot = groupBot('qq', 'appid')
  const state = Promise.withResolvers<{ recv_msg_setting: string; member_role: string }>()
  bot.getBotGroupState.mockReturnValueOnce(state.promise)
  const triggered = repeat(bot)
  await vi.waitFor(() => expect(bot.getBotGroupState).toHaveBeenCalledWith('group'))
  await bot.receive('/设置复读禁言时长 0', { guildId: 'group', userId: 'admin' })
  state.resolve({ recv_msg_setting: 'all', member_role: 'admin' })
  await triggered
  expect(bot.muteGuildMember).not.toHaveBeenCalled()
})
