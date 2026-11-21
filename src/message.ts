import type { h } from '@luckylillia-dev/plugin-sdk'

function imageSource(src: string): string {
  try {
    const url = new URL(src)
    if (url.hostname === 'multimedia.nt.qq.com.cn') {
      url.searchParams.delete('rkey')
      return url.href
    }
  } catch {
    // An adapter may also supply an opaque media source.
  }
  return src
}

export function messageKey(elements: readonly h[]): string | undefined {
  const parts: [type: string, value: string][] = []
  for (const { type, attrs } of elements) {
    switch (type) {
      case 'text': {
        const text = attrs.content
        if (typeof text !== 'string') return
        if (!text) break
        const last = parts.at(-1)
        if (last?.[0] === 'text') last[1] += text
        else parts.push(['text', text])
        break
      }
      case 'img':
      case 'image':
        if (typeof attrs.src !== 'string' || !attrs.src) return
        parts.push(['image', imageSource(attrs.src)])
        break
      case 'face':
        if (attrs.id === undefined || attrs.id === '') return
        parts.push(['face', String(attrs.id)])
        break
      case 'ntqq:market-face':
        if (!attrs.emojiId) return
        parts.push(['ntqq:market-face', String(attrs.emojiId)])
        break
      default:
        return
    }
  }
  if (parts.some(([type, value]) => type !== 'text' || value.trim())) return JSON.stringify(parts)
}
