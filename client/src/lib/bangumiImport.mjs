// Shared by the browser importer and the existing CLI. No browser or Node globals.
import {
  createRomajiSlug,
  extractBangumiAliases,
  extractMyAnimeListRomaji,
  pickMyAnimeListMatch,
} from './bangumiRomaji.mjs'
const WEEK_BITS = [1, 2, 4, 8, 16, 32, 64]

export function nextQuarter(now = new Date()) {
  const year = now.getFullYear()
  const quarter = Math.floor(now.getMonth() / 3) + 1
  return quarter === 4 ? `${year + 1}-01` : `${year}-${String(quarter * 3 + 1).padStart(2, '0')}`
}

export function currentQuarter(now = new Date()) {
  const quarter = Math.floor(now.getMonth() / 3) + 1
  return quarter === 4
    ? `${now.getFullYear()}-10`
    : `${now.getFullYear()}-${String(quarter * 3 - 2).padStart(2, '0')}`
}

// The guide only carries the next season about 8 days ahead (from Dec 24 the
// January programs gradually appear), so keep the running quarter as default
// until then instead of jumping straight to the next calendar quarter.
const NEXT_QUARTER_EPG_LEAD_MS = 8 * 24 * 3600 * 1000

export function defaultQuarter(now = new Date()) {
  const [year, month] = nextQuarter(now).split('-').map(Number)
  const available = new Date(year, month - 1, 1).getTime()
  return available - now.getTime() <= NEXT_QUARTER_EPG_LEAD_MS
    ? nextQuarter(now)
    : currentQuarter(now)
}

export function quarterMonths(month) {
  if (!/^\d{4}-(01|04|07|10)$/.test(month)) throw new Error('四半期を選択してください')
  const [year, start] = month.split('-').map(Number)
  return [-1, 0, 1, 2].map((offset) => {
    const date = new Date(Date.UTC(year, start - 1 + offset, 1))
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
  })
}

export function quarterLabel(month) {
  quarterMonths(month)
  return `${month.slice(0, 4)}年 第${(Number(month.slice(5)) + 2) / 3}四半期（${month}）`
}

export async function fetchBangumiWatching(user, request = fetch, onProgress) {
  const limit = 50
  const fetchPage = async (index) => {
    const url = new URL(`https://api.bgm.tv/v0/users/${encodeURIComponent(user)}/collections`)
    url.searchParams.set('subject_type', '2')
    url.searchParams.set('type', '3')
    url.searchParams.set('limit', String(limit))
    url.searchParams.set('offset', String(index * limit))
    const response = await request(url.toString(), { headers: { Accept: 'application/json' } })
    if (!response.ok) throw new Error(`Bangumi HTTP ${response.status}`)
    const json = await response.json()
    const subjects = []
    for (const item of Array.isArray(json?.data) ? json.data : []) {
      const subject = item?.subject
      if (!subject) continue
      subjects.push({
        id: subject.id,
        name: String(subject.name || '').trim(),
        nameCn: String(subject.name_cn || '').trim(),
        date: String(subject.date || '').trim(),
        coverUrl: String(subject.images?.small || subject.images?.grid || ''),
      })
    }
    return { subjects, total: json?.total }
  }

  const first = await fetchPage(0)
  const pages = [first.subjects]
  const total = Math.ceil(first.total / limit)
  if (total > 1) {
    let completed = 1
    onProgress?.(completed, total)
    await scanWithConcurrency(
      Array.from({ length: total - 1 }, (_, i) => i + 1),
      3,
      async (index) => ({ index, page: await fetchPage(index) }),
      ({ index, page }) => {
        pages[index] = page.subjects
        completed += 1
        onProgress?.(completed, total)
      },
    )
  }

  return pages.flat()
}

export async function resolveRomaji(subject, request = fetch) {
  let detail = null
  try {
    const response = await request(`https://api.bgm.tv/v0/subjects/${subject.id}`, {
      headers: { Accept: 'application/json' },
    })
    if (response.ok) detail = await response.json()
  } catch (_) {
    // A directory fallback must not prevent the EPG preview.
  }
  let result = createRomajiSlug(subject, extractBangumiAliases(detail), { romajiMap: {} })
  if (result.isRomajiFallback) {
    try {
      const url = new URL('https://api.jikan.moe/v4/anime')
      url.searchParams.set('q', subject.name)
      url.searchParams.set('limit', '5')
      const response = await request(url.toString(), { headers: { Accept: 'application/json' } })
      if (response.ok) {
        const json = await response.json()
        const match = pickMyAnimeListMatch(subject, Array.isArray(json?.data) ? json.data : [])
        const romaji = match && extractMyAnimeListRomaji(match)
        if (romaji) result = { romaji, isRomajiFallback: false }
      }
    } catch (_) {
      // Keep the visible bgm-ID fallback when Jikan is unavailable.
    }
  }
  return result
}

export function filterQuarter(subjects, month) {
  const months = quarterMonths(month)
  return subjects.filter(
    (subject) => !subject.date || months.some((value) => subject.date.startsWith(value)),
  )
}

export const animeFilters = {
  genres: [
    { genre: 7, subGenre: 0 },
    { genre: 7, subGenre: 1 },
  ],
  durationMin: 601,
}

function titleKey(value) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
}

export function keywordVariants(title) {
  const full = Array.from(title.trim()).slice(0, 50).join('')
  const parts = full.normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? []
  // EPGStation ANDs space-separated terms. Keep every word when punctuation differs.
  return [...new Set([full, parts.join(' ')])].filter(Boolean)
}

// A completed work item is published immediately; at most `limit` scans run at once.
export async function scanWithConcurrency(subjects, limit, scan, publish) {
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, subjects.length) }, async () => {
    while (cursor < subjects.length) {
      const subject = subjects[cursor++]
      publish(await scan(subject))
    }
  })
  await Promise.all(workers)
}

export async function searchTitle(title, search) {
  const key = titleKey(title)
  for (const keyword of keywordVariants(title)) {
    const programs = (await search(keyword)).filter(
      (program) =>
        program.endAt - program.startAt >= animeFilters.durationMin * 1000 &&
        [1, 2, 3].some((i) =>
          animeFilters.genres.some(
            (g) => program[`genre${i}`] === g.genre && program[`subGenre${i}`] === g.subGenre,
          ),
        ) &&
        key &&
        titleKey(program.name ?? '').includes(key),
    )
    if (programs.length) return { keyword, programs }
  }
  return { keyword: '', programs: [] }
}

export function candidateGroups(programs) {
  const groups = new Map()
  for (const program of [...programs].sort((a, b) => a.startAt - b.startAt)) {
    const parts = tokyoParts(program.startAt)
    const startSeconds = parts.hour * 3600 + parts.minute * 60 + parts.second
    const key = `${program.channelId}:${parts.weekday}:${startSeconds}`
    const existing = groups.get(key)
    if (existing) existing.programs.push(program)
    else
      groups.set(key, {
        channelId: program.channelId,
        weekday: parts.weekday,
        startSeconds,
        program,
        programs: [program],
      })
  }
  return [...groups.values()]
}

function tokyoParts(timestamp) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Tokyo',
      hourCycle: 'h23',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(timestamp))
      .map((part) => [part.type, part.value]),
  )
  return {
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  }
}

export function isBs11Channel(channel) {
  const type = String(channel?.channelType || '').toUpperCase()
  if (!type.startsWith('BS')) return false
  if (channel?.remoteControlKeyId === 11) return true
  const name = String(channel?.name || '')
    .normalize('NFKC')
    .toUpperCase()
  return name.includes('BS11')
}

export function isTokyoMxChannel(channel) {
  const type = String(channel?.channelType || '').toUpperCase()
  return type === 'GR' && channel?.networkId === 32391
}

export function hasSubtitles(program) {
  for (const index of [1, 2, 3]) {
    if (program?.[`genre${index}`] === 0x0b && program?.[`subGenre${index}`] === 0x05) return true
  }
  return false
}

function channelPriorityRank(channel) {
  const type = String(channel?.channelType || '').toUpperCase()
  if (isBs11Channel(channel)) return 0
  if (type === 'BS') return 1
  if (type === 'GR') return isTokyoMxChannel(channel) ? 3 : 2
  if (type === 'GR-ALT') return 4
  if (type.startsWith('BS')) return 5
  return 6
}

export function defaultCandidateIndices(groups, channels, alreadyLinked = false) {
  if (alreadyLinked || groups.length === 0) return []
  // 初期選択は必ず 1 件に絞る。
  // 字幕付き番組を最優先し、BS11 がある場合は放送が少し遅くても BS11 を優先する。
  // それ以外は放送時刻の早い順とし、同時刻では BS11 → その他 BS → GR（MX 後順位）→ GR-ALT → その他 の順で選ぶ。
  let bestIndex = 0
  let bestTuple = null
  for (const [index, group] of groups.entries()) {
    const channel = channels.get(group.channelId)
    const tuple = [
      hasSubtitles(group.program) ? 0 : 1,
      isBs11Channel(channel) ? 0 : 1,
      group.program?.startAt ?? Number.MAX_SAFE_INTEGER,
      channelPriorityRank(channel),
      index,
    ]
    if (bestTuple === null) {
      bestTuple = tuple
      bestIndex = index
      continue
    }
    for (let i = 0; i < tuple.length; i += 1) {
      if (tuple[i] !== bestTuple[i]) {
        if (tuple[i] < bestTuple[i]) {
          bestTuple = tuple
          bestIndex = index
        }
        break
      }
    }
  }
  return [bestIndex]
}

export function directorySlug(subject) {
  const source = [subject.name, subject.nameCn].find((value) =>
    /^[\x20-\x7e]{5,}$/.test(value || ''),
  )
  return source
    ? source
        .normalize('NFKD')
        .replace(/[^A-Za-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .toLowerCase()
        .slice(0, 100)
    : `bgm-${subject.id}`
}

export function isValidDirectory(value) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    /^[\\/]/.test(value) ||
    /^[A-Za-z]:/.test(value) ||
    /[\x00-\x1f]/.test(value)
  )
    return false
  return !value.split(/[\\/]/).includes('..')
}

export function createRule(subject, keyword, candidate, channel, month, rangeSeconds = 7200) {
  const number = String(
    channel?.remoteControlKeyId ?? channel?.channel ?? channel?.id ?? candidate.channelId,
  )
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .toLowerCase()
  return {
    isTimeSpecification: false,
    bangumiId: subject.id,
    searchOption: {
      ...animeFilters,
      keyword,
      keyCS: false,
      keyRegExp: false,
      name: true,
      description: false,
      extended: false,
      channelIds: [candidate.channelId],
      times: [
        {
          start: Math.floor(candidate.startSeconds / 3600),
          range: Math.max(1, Math.ceil(rangeSeconds / 3600)),
          week: WEEK_BITS[candidate.weekday],
        },
      ],
    },
    reserveOption: {
      enable: true,
      allowEndLack: true,
      removeDataBroadcast: true,
      avoidDuplicate: true,
    },
    saveOption: { directory: `${month}/${number}-${subject.romaji || directorySlug(subject)}` },
  }
}

export function hasDuplicateRule(existingRules, rule) {
  const search = rule.searchOption
  const time = search.times?.[0]
  return existingRules.some((existing) => {
    const other = existing.searchOption || {}
    return (
      existing.isTimeSpecification === rule.isTimeSpecification &&
      other.keyword === search.keyword &&
      other.channelIds?.includes(search.channelIds?.[0]) &&
      other.times?.some(
        (value) =>
          value.week === time?.week && value.start === time?.start && value.range === time?.range,
      )
    )
  })
}
