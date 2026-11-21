import { h, internalOf, type Bot, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import { messageKey } from './message.js'
import { Config, EXEMPT_REPEATS, GroupSettings, MAX_MUTE_SECONDS } from './settings.js'

export { Config }
export const name = 'repeat-mute'
export const inject = ['bots', 'commands']

const MAX_GROUP_STREAKS = 2048

type Role = 'owner' | 'admin' | 'member'
type Roles = NonNullable<Session['event']['member']>['roles']

interface Repeater {
  userId: string
  role?: Role
}

interface Streak {
  content?: string
  messageId?: string
  sequence?: number
  repeats: Repeater[]
}

interface BotChats {
  streaks: Map<string, Streak>
  moderating: Map<string, AbortController>
}

function qqGroup(session: Session): string | undefined {
  const { bot, channelId, guildId, isDirect } = session
  // Both adapters use the same ID for a QQ group and its channel.
  if (!isDirect && guildId && guildId === channelId && (bot.platform === 'ntqq' || bot.platform === 'qq')) return guildId
}

function groupSequence(session: Session, groupId: string): number | undefined {
  if (session.bot.platform !== 'ntqq' || !session.messageId) return
  // NTQQ's group message ID is 2|<group>|<sequence>. A media conversion can resolve out of order.
  const [chatType, peer, sequence, extra] = session.messageId.split('|')
  if (chatType !== '2' || peer !== groupId || extra !== undefined || !/^\d+$/.test(sequence ?? '')) return
  const seq = Number(sequence)
  if (Number.isSafeInteger(seq)) return seq
}

function memberRole(roles: Roles): Role | undefined {
  const values = roles?.map(role => role.name ?? role.id)
  if (values?.includes('owner')) return 'owner'
  if (values?.includes('admin')) return 'admin'
  if (values?.includes('member')) return 'member'
}

async function canModerate(bot: Bot, groupId: string): Promise<boolean> {
  if (bot.platform === 'qq') {
    const state = await internalOf(bot, 'qq')?.getBotGroupState?.(groupId)
    return state?.recv_msg_setting === 'all' && (state.member_role === 'owner' || state.member_role === 'admin')
  }
  const member = await bot.getGuildMember?.(groupId, bot.selfId)
  const role = memberRole(member?.roles)
  return role === 'owner' || role === 'admin'
}

export function apply(ctx: Context, config: Config): void {
  const { min, max } = config.repeatThreshold
  const settings = new GroupSettings(ctx.storage, config.baseDuration)
  const byBot = new WeakMap<Bot, BotChats>()
  const logger = ctx.logger(name)
  const controller = new AbortController()
  ctx.effect(() => () => controller.abort())

  ctx.command('设置复读禁言时长 [秒数:string]', '查看或设置本群的基础禁言时长（秒），0 为关闭', { authority: 'admin' })
    .alias('设置复读禁言时间')
    .action(async ({ session }, input?: string) => {
      const groupId = qqGroup(session)
      if (!groupId) return '请在 QQ 群内使用此指令。'
      try {
        if (input === undefined) {
          const seconds = await settings.get(session.bot, groupId)
          return seconds ? `本群复读基础禁言时长为 ${seconds} 秒。` : '本群复读禁言已关闭。'
        }
        const seconds = Number(input)
        if (!/^\d+$/.test(input) || !Number.isSafeInteger(seconds) || seconds > MAX_MUTE_SECONDS) {
          return `请输入 0 到 ${MAX_MUTE_SECONDS} 之间的整数秒数。`
        }
        await settings.set(session.bot, groupId, seconds)
        const chats = byBot.get(session.bot)
        chats?.streaks.delete(groupId)
        chats?.moderating.get(groupId)?.abort()
        return seconds ? `已将本群复读基础禁言时长设置为 ${seconds} 秒。` : '已关闭本群复读禁言。'
      } catch (error) {
        logger.warn('访问群 %s 的复读禁言设置失败', groupId, error)
        return '读取或保存设置失败，请查看插件日志。'
      }
    })

  async function moderate(session: Session, groupId: string, repeats: Repeater[], signal: AbortSignal) {
    const { bot } = session
    if (!bot.muteGuildMember) return
    const baseDuration = await settings.get(bot, groupId)
    if (!baseDuration || signal.aborted || !await canModerate(bot, groupId)) return

    const duration = Math.min(MAX_MUTE_SECONDS, (repeats.length - EXEMPT_REPEATS) * baseDuration)
    const participants = new Map(repeats.slice(EXEMPT_REPEATS).map(repeater => [repeater.userId, repeater.role]))
    const candidates = [...participants].filter(([, role]) => role !== 'owner' && role !== 'admin')
    const targetCount = Math.max(1, Math.floor(candidates.length / 2))
    let attempted = 0
    let muted = false
    while (candidates.length && attempted < targetCount && !signal.aborted) {
      const index = Math.floor(Math.random() * candidates.length)
      const [[userId, observedRole]] = candidates.splice(index, 1)
      try {
        if (!observedRole) {
          const member = await bot.getGuildMember?.(groupId, userId)
          if (member?.user?.is_bot || memberRole(member?.roles) !== 'member') continue
        }
        if (signal.aborted) return
        attempted++
        await bot.muteGuildMember(groupId, userId, duration * 1000)
        muted = true
      } catch (error) {
        if (!signal.aborted) logger.warn('处理群 %s 的跟读成员 %s 失败', groupId, userId, error)
      }
    }
    if (muted && !signal.aborted && config.sendMuteNotice && config.muteNoticeText.trim()) {
      const text = config.muteNoticeText.replaceAll('{second}', String(duration))
      await session.send(h.text(text))
    }
  }

  // Observe every message, including commands consumed before message middleware.
  ctx.on('bot/session', async session => {
    if (session.type !== 'message-created') return
    const groupId = qqGroup(session)
    const { bot, userId, event, messageId } = session
    if (!groupId || !userId || !bot.muteGuildMember) return

    const sequence = groupSequence(session, groupId)
    let chats = byBot.get(bot)
    const last = chats?.streaks.get(groupId)
    if (messageId && last?.messageId === messageId) return
    if (sequence !== undefined && last?.sequence !== undefined && sequence <= last.sequence) return

    const human = userId !== bot.selfId && !event.user?.is_bot && !event.member?.user?.is_bot
    const content = human ? messageKey(session.elements) : undefined
    if (!chats) {
      chats = { streaks: new Map(), moderating: new Map() }
      byBot.set(bot, chats)
    }

    const adjacent = sequence === undefined || last?.sequence === undefined || sequence === last.sequence + 1
    const continued = content !== undefined && last?.content === content && adjacent
    const streak: Streak = { content, sequence, messageId, repeats: continued ? last.repeats : [] }
    chats.streaks.delete(groupId)
    chats.streaks.set(groupId, streak)
    if (chats.streaks.size > MAX_GROUP_STREAKS) chats.streaks.delete(chats.streaks.keys().next().value!)
    if (!continued) return

    streak.repeats.push({ userId, role: memberRole(event.member?.roles) })
    const threshold = min + Math.floor(Math.random() * (max - min + 1))
    if (streak.repeats.length < threshold) return
    const repeats = streak.repeats
    streak.repeats = []
    if (chats.moderating.has(groupId)) return
    const action = new AbortController()
    const signal = AbortSignal.any([controller.signal, action.signal])
    chats.moderating.set(groupId, action)
    try {
      await moderate(session, groupId, repeats, signal)
    } catch (error) {
      if (!signal.aborted) logger.warn('处理群 %s 的复读禁言失败', groupId, error)
    } finally {
      chats.moderating.delete(groupId)
    }
  })
}
