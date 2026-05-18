export interface ParsedThinking {
  segments: string[]
  pending: string | null
  body: string
  hasThinking: boolean
}

export interface ParseOptions {
  streaming: boolean
}

const TAG_RE = /<(think|thinking|reasoning)>([\s\S]*?)<\/\1>/gi

const PLACEHOLDER_PREFIX = '\u0000THKCODE'
const PLACEHOLDER_SUFFIX = '\u0000'

const FENCED_RE = /(^|\n)( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2\3[ \t]*(?=\n|$)/g
const INLINE_CODE_RE = /`[^`\n]*`/g
const THINKING_PLACEHOLDER_PHRASES = [
  // Mirrors hermes-agent agent/display.py KawaiiSpinner.THINKING_VERBS.
  'pondering',
  'contemplating',
  'musing',
  'cogitating',
  'ruminating',
  'deliberating',
  'mulling',
  'reflecting',
  'processing',
  'reasoning',
  'analyzing',
  'computing',
  'synthesizing',
  'formulating',
  'brainstorming',
  // Legacy/UI variants already observed in persisted Hermes output.
  'thinking',
  // Built-in hermes-agent skin_engine.py thinking_verbs.
  'forging',
  'marching',
  'sizing the field',
  'holding the line',
  'hammering plans',
  'tempering steel',
  'plotting impact',
  'raising the shield',
  'charting currents',
  'sounding the depth',
  'reading foam lines',
  'steering the trident',
  'tracking undertow',
  'plotting sea lanes',
  'calling the swell',
  'measuring pressure',
  'finding traction',
  'measuring the grade',
  'resetting the boulder',
  'counting the ascent',
  'testing leverage',
  'setting the shoulder',
  'pushing uphill',
  'enduring the loop',
  'banking into the draft',
  'measuring burn',
  'reading the updraft',
  'tracking ember fall',
  'setting wing angle',
  'holding the flame core',
  'plotting a hot landing',
  'coiling for lift',
]
const THINKING_PLACEHOLDER_PHRASE_RE = `(?:${THINKING_PLACEHOLDER_PHRASES.join('|')})`
const THINKING_PLACEHOLDER_FACE =
  `(?=[^A-Za-z\\n]{1,40}\\s+${THINKING_PLACEHOLDER_PHRASE_RE}(?:…|\\.{3}))[^A-Za-z\\n]*[^\\x00-\\x7F][^A-Za-z\\n]*`
const THINKING_PLACEHOLDER_PREFIX = `${THINKING_PLACEHOLDER_FACE}\\s+${THINKING_PLACEHOLDER_PHRASE_RE}(?:…|\\.{3})`
const THINKING_PLACEHOLDER_LINE_RE = new RegExp(
  `^[^\\S\\n]*(?:>\\s*)?${THINKING_PLACEHOLDER_PREFIX}[^\\S\\n\\r]*\\r?$`,
  'i',
)
const THINKING_PARENTHESES_PLACEHOLDER_LINE_RE =
  /^[^\S\n]*(?:>\s*)?\([^\n)]*\)[^\n]*\bing(?:…|\.{3})[^\S\n\r]*\r?$/i
const THINKING_PLACEHOLDER_PREFIX_RE = new RegExp(
  `^([^\\S\\n]*(?:>\\s*)?)${THINKING_PLACEHOLDER_PREFIX}(?=\\*\\*)`,
  'i',
)
const THINKING_PARENTHESES_PLACEHOLDER_PREFIX_RE =
  /^([^\S\n]*(?:>\s*)?)\([^\n)]*\)[^\n]*\bing(?:…|\.{3})(?=\*\*)/i

function protectCodeBlocks(input: string): { masked: string; blocks: string[] } {
  const blocks: string[] = []
  let masked = input.replace(FENCED_RE, (m) => {
    blocks.push(m)
    return `${PLACEHOLDER_PREFIX}${blocks.length - 1}${PLACEHOLDER_SUFFIX}`
  })
  masked = masked.replace(INLINE_CODE_RE, (m) => {
    blocks.push(m)
    return `${PLACEHOLDER_PREFIX}${blocks.length - 1}${PLACEHOLDER_SUFFIX}`
  })
  return { masked, blocks }
}

function restoreCodeBlocks(text: string, blocks: string[]): string {
  if (blocks.length === 0) return text

  const placeholderRe = new RegExp(`${PLACEHOLDER_PREFIX}(\\d+)${PLACEHOLDER_SUFFIX}`, 'g')
  let restored = text

  for (let i = 0; i < blocks.length; i += 1) {
    const next = restored.replace(
      placeholderRe,
      (_, idx) => blocks[Number(idx)] ?? '',
    )
    if (next === restored) break
    restored = next
  }

  return restored
}

export function stripThinkingPlaceholders(text: string): string {
  if (!text) return text

  const { masked, blocks } = protectCodeBlocks(text)
  const stripped = masked
    .split('\n')
    .map(line => line
      .replace(THINKING_PLACEHOLDER_PREFIX_RE, '$1')
      .replace(THINKING_PARENTHESES_PLACEHOLDER_PREFIX_RE, '$1'))
    .filter(line => !THINKING_PLACEHOLDER_LINE_RE.test(line))
    .filter(line => !THINKING_PARENTHESES_PLACEHOLDER_LINE_RE.test(line))
    .join('\n')

  return restoreCodeBlocks(stripped, blocks)
}

export function parseThinking(content: string, opts: ParseOptions): ParsedThinking {
  const { masked, blocks } = protectCodeBlocks(stripThinkingPlaceholders(content))

  const segments: string[] = []
  let pending: string | null = null
  let body = ''
  let lastIndex = 0

  TAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = TAG_RE.exec(masked)) !== null) {
    body += masked.slice(lastIndex, m.index)
    segments.push(m[2])
    lastIndex = m.index + m[0].length
  }
  const rest = masked.slice(lastIndex)

  const openRe = /<(think|thinking|reasoning)>([\s\S]*)$/i
  const openMatch = rest.match(openRe)
  if (openMatch) {
    body += rest.slice(0, openMatch.index)
    if (opts.streaming) {
      pending = openMatch[2]
    } else {
      body += rest.slice(openMatch.index!)
    }
  } else {
    body += rest
  }

  const restoredSegments = segments.map(s => stripThinkingPlaceholders(restoreCodeBlocks(s, blocks)))
  const restoredPending = pending === null ? null : stripThinkingPlaceholders(restoreCodeBlocks(pending, blocks))

  return {
    segments: restoredSegments,
    pending: restoredPending,
    body: stripThinkingPlaceholders(restoreCodeBlocks(body, blocks)),
    hasThinking: restoredSegments.some(s => s.length > 0) || !!restoredPending,
  }
}

export function countThinkingChars(parsed: ParsedThinking): number {
  const len = (s: string) => [...s].length
  return parsed.segments.reduce((a, s) => a + len(s), 0) + len(parsed.pending || '')
}

export interface ThinkingBoundary {
  startedAtBoundary: boolean
  endedAtBoundary: boolean
}

const ANY_OPEN_RE = /<(think|thinking|reasoning)>/i
const ANY_CLOSE_RE = /<\/(think|thinking|reasoning)>/i

export function detectThinkingBoundary(prev: string, next: string): ThinkingBoundary {
  const prevMasked = protectCodeBlocks(prev).masked
  const nextMasked = protectCodeBlocks(next).masked
  return {
    startedAtBoundary: !ANY_OPEN_RE.test(prevMasked) && ANY_OPEN_RE.test(nextMasked),
    endedAtBoundary: !ANY_CLOSE_RE.test(prevMasked) && ANY_CLOSE_RE.test(nextMasked),
  }
}
