import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Schema, type Bot, type PluginStorage } from '@luckylillia-dev/plugin-sdk'

export const MAX_MUTE_SECONDS = 30 * 24 * 60 * 60
export const EXEMPT_REPEATS = 2

interface RepeatThreshold {
  min: number
  max: number
}

const DEFAULT_THRESHOLD: RepeatThreshold = { min: 3, max: 12 }
const repeatCount = Schema.natural().min(EXEMPT_REPEATS + 1).max(Number.MAX_SAFE_INTEGER)
const repeatThresholdSchema: Schema<RepeatThreshold> = Schema.object({
  min: repeatCount.default(DEFAULT_THRESHOLD.min).description('最少复读次数'),
  max: repeatCount.default(DEFAULT_THRESHOLD.max).description('最多复读次数'),
}).description('触发禁言的复读次数范围')

export interface Config {
  baseDuration: number
  repeatThreshold: RepeatThreshold
  sendMuteNotice: boolean
  muteNoticeText: string
}

export const Config: Schema<Config> = Schema.object({
  baseDuration: Schema.natural().max(MAX_MUTE_SECONDS).default(120)
    .description('默认基础禁言时长（秒），0 表示默认关闭。群内可用「设置复读禁言时长」覆盖。'),
  repeatThreshold: Schema.transform(repeatThresholdSchema, range => {
    if (range.max < range.min) {
      throw new Schema.ValidationError('最多复读次数须大于或等于最少复读次数', { path: ['repeatThreshold', 'max'] })
    }
    return range
  }, true).default(DEFAULT_THRESHOLD)
    .description('触发禁言的复读次数范围。原消息为第 0 次，两个值相同时按固定次数触发。'),
  sendMuteNotice: Schema.boolean().default(true).description('发送禁言提醒'),
  muteNoticeText: Schema.string().role('textarea').default('还复读？给你禁言个{second}秒!')
    .description('禁言提醒文案（{second} 为实际禁言秒数）'),
})

export class GroupSettings {
  constructor(private readonly storage: PluginStorage, private readonly fallback: number) {}

  private async filename(bot: Bot, groupId: string) {
    const key = createHash('sha256').update(groupId).digest('hex')
    return join(await this.storage.dir('bot', bot), `repeat-mute-${key}.json`)
  }

  async get(bot: Bot, groupId: string): Promise<number> {
    const filename = await this.filename(bot, groupId)
    let data: string
    try {
      data = await readFile(filename, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.fallback
      throw error
    }
    const seconds: unknown = JSON.parse(data)
    if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 0 || seconds > MAX_MUTE_SECONDS) {
      throw new Error('群复读禁言时长设置无效')
    }
    return seconds
  }

  async set(bot: Bot, groupId: string, seconds: number): Promise<void> {
    const filename = await this.filename(bot, groupId)
    const temporary = `${filename}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, `${seconds}\n`, { flag: 'wx' })
      await rename(temporary, filename)
    } finally {
      await rm(temporary, { force: true })
    }
  }
}
