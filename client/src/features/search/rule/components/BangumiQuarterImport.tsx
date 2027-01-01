import Button from '@mui/material/Button'
import Checkbox from '@mui/material/Checkbox'
import LinearProgress from '@mui/material/LinearProgress'
import MenuItem from '@mui/material/MenuItem'
import TextField from '@mui/material/TextField'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ProgramDialog } from '@/features/guide/ProgramDialog'
import {
  DEFAULT_GUIDE_PROGRAM_DETAIL_SETTING,
  type GuideReserveIndex,
} from '@/features/guide/guideRequests'
import type { RuleListPageProps } from '../RuleListPage'
import { createReserveIndexRequest, toDialogProgram } from '../lib/programDisplay'
import type { RuleListItem, SearchChannelOption, SearchRuleApiRepository } from '../api'
import type { SearchRulePayload } from '../query'
import {
  type BangumiRulePayload,
  type BangumiSubject,
  type Candidate,
  animeFilters,
  candidateGroups,
  createRule,
  defaultCandidateIndices,
  defaultQuarter,
  fetchBangumiWatching,
  filterQuarter,
  hasDuplicateRule,
  hasSubtitles,
  isValidDirectory,
  quarterLabel,
  resolveRomaji,
  scanWithConcurrency,
  searchTitle,
} from '@/lib/bangumiImport.mjs'
import styles from '../SearchRulePage.module.css'

const BANGUMI_USER_STORAGE_KEY = 'bangumi-quarter-user'
const COLLECTION_PAGE_TIMEOUT_MS = 45_000
const ROMAJI_REQUEST_TIMEOUT_MS = 5_000
const WEEKDAY_LABELS = ['日', '月', '火', '水', '木', '金', '土'] as const

type ChoiceResult = '' | 'creating' | 'created' | 'exists' | 'failed'
type ItemCategory = 'attention' | 'candidates' | 'linked' | 'unmatched'
type FilterTab = 'actionable' | 'linked' | 'unmatched' | 'all'

interface Choice {
  candidate: Candidate
  rule: SearchRulePayload
  channelLabel: string
  channelName: string
  channelNumber: string
  channelType: string
  hasLogoData: boolean
  selected: boolean
  result: ChoiceResult
  detail: string
  defaultDirectory: string
}

interface ImportItem {
  subject: BangumiSubject
  keyword: string
  reason: string
  choices: Choice[]
  lookupFailed: boolean
  searching: boolean
  alreadyLinked: boolean
  linkedRuleId: number | null
  linkedChannelIds: number[]
  linkedReserves: number | null
}

interface ScanCache {
  user: string
  quarter: string
  savedAt: number
  items: ImportItem[]
}

interface InitialState {
  user: string
  quarter: string
  items: ImportItem[]
  restored: boolean
  restoredInfo: string
  status: string
}

export interface BangumiQuarterImportProps extends Pick<
  RuleListPageProps,
  'settings' | 'onSnackbar'
> {
  encodeModes: readonly string[]
  apiRepository: SearchRuleApiRepository
  onCreated: () => void
}

let scanCache: ScanCache | null = null

function cloneItems(items: ImportItem[]): ImportItem[] {
  return structuredClone(items).map((item) => ({ ...item, searching: false }))
}

function formatCacheDate(timestamp: number): string {
  return new Intl.DateTimeFormat('ja-JP', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(timestamp))
}

function readStoredUser(): string {
  try {
    const stored = window.localStorage.getItem(BANGUMI_USER_STORAGE_KEY)
    if (stored === null) return ''
    try {
      const decoded: unknown = JSON.parse(stored)
      return typeof decoded === 'string' ? decoded : ''
    } catch {
      // v2's storage wrapper serialized strings, but accept an older plain value as well.
      return stored
    }
  } catch {
    return ''
  }
}

function writeStoredUser(user: string): void {
  try {
    window.localStorage.setItem(BANGUMI_USER_STORAGE_KEY, JSON.stringify(user))
  } catch {
    // The import remains usable in private/storage-restricted browser contexts.
  }
}

function classifyItem(item: ImportItem): ItemCategory {
  if (item.lookupFailed || (item.alreadyLinked && item.linkedReserves === 0)) {
    return 'attention'
  }
  if (!item.alreadyLinked && item.choices.length > 0) {
    return 'candidates'
  }
  if (item.alreadyLinked) {
    return 'linked'
  }
  return 'unmatched'
}

function countPendingSelected(item: ImportItem): number {
  return item.choices.filter(
    (choice) => choice.selected && (choice.result === '' || choice.result === 'failed'),
  ).length
}

function itemSortRank(item: ImportItem): number {
  const category = classifyItem(item)
  if (category === 'attention') return 0
  if (category === 'candidates') return countPendingSelected(item) > 0 ? 1 : 2
  if (category === 'linked') return 3
  return 4
}

function defaultFilterForItems(items: ImportItem[]): FilterTab {
  const hasActionable = items.some((item) => {
    const category = classifyItem(item)
    return category === 'attention' || category === 'candidates'
  })
  return hasActionable ? 'actionable' : 'all'
}

function initialState(): InitialState {
  const user = readStoredUser()
  const quarter = defaultQuarter()
  const cache = scanCache

  if (
    cache !== null &&
    cache.items.length > 0 &&
    cache.user === user &&
    cache.quarter === quarter
  ) {
    return {
      user,
      quarter,
      items: cloneItems(cache.items),
      restored: true,
      restoredInfo: `${formatCacheDate(cache.savedAt)} に照合した ${cache.items.length} 作品`,
      status: '前回の照合結果を表示しています。番組表を照合で取り直せます。',
    }
  }

  return { user, quarter, items: [], restored: false, restoredInfo: '', status: '' }
}

function normalizeRule(rule: BangumiRulePayload): SearchRulePayload {
  return {
    ...rule,
    reserveOption: {
      ...rule.reserveOption,
      periodToAvoidDuplicate: null,
    },
    saveOption: {
      parentDirectoryName: null,
      directory: rule.saveOption.directory,
      recordedFormat: null,
    },
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '不明なエラー'
}

function formatDateTime(timestamp?: number): string {
  if (timestamp === undefined) return '日時不明'
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(timestamp))
}

function earliestStartAt(choices: readonly Choice[]): number | undefined {
  let earliest: number | undefined
  for (const choice of choices) {
    const startAt = choice.candidate.program.startAt
    if (startAt !== undefined && (earliest === undefined || startAt < earliest)) {
      earliest = startAt
    }
  }
  return earliest
}

type ChoiceReserveState = 'reserve' | 'conflict' | 'skip' | 'overlap' | 'rule' | null

function resolveChoiceReserveState(
  choice: Choice,
  reserveIndex: GuideReserveIndex,
  linkedChannelIds: readonly number[],
): ChoiceReserveState {
  const programs =
    choice.candidate.programs.length > 0 ? choice.candidate.programs : [choice.candidate.program]
  for (const program of programs) {
    const entry = reserveIndex[program.id]
    if (entry !== undefined) return entry.type
  }
  if (linkedChannelIds.includes(choice.candidate.channelId)) return 'rule'
  return null
}

function reserveStateLabel(state: ChoiceReserveState): string {
  if (state === 'reserve') return '予約済み'
  if (state === 'conflict') return '競合'
  if (state === 'skip') return '除外'
  if (state === 'overlap') return '重複'
  if (state === 'rule') return 'ルール済み'
  return ''
}

function summaryChannels(
  choices: readonly Choice[],
  reserveIndex: GuideReserveIndex,
  linkedChannelIds: readonly number[],
) {
  const byChannel = new Map<
    number,
    {
      channelId: number
      channelName: string
      channelNumber: string
      hasLogoData: boolean
      selected: boolean
      reserveState: ChoiceReserveState
      weekday: number
      startSeconds: number
      startAt?: number
    }
  >()
  for (const choice of choices) {
    const id = choice.candidate.channelId
    const existing = byChannel.get(id)
    const isPendingSelected =
      choice.selected && (choice.result === '' || choice.result === 'failed')
    const reserveState = resolveChoiceReserveState(choice, reserveIndex, linkedChannelIds)
    if (existing === undefined) {
      byChannel.set(id, {
        channelId: id,
        channelName: choice.channelName,
        channelNumber: choice.channelNumber,
        hasLogoData: choice.hasLogoData,
        selected: isPendingSelected,
        reserveState,
        weekday: choice.candidate.weekday,
        startSeconds: choice.candidate.startSeconds,
        startAt: choice.candidate.program.startAt,
      })
    } else {
      if (isPendingSelected) existing.selected = true
      if (existing.reserveState === null && reserveState !== null) {
        existing.reserveState = reserveState
      }
      if (
        choice.candidate.program.startAt !== undefined &&
        (existing.startAt === undefined || choice.candidate.program.startAt < existing.startAt)
      ) {
        existing.startAt = choice.candidate.program.startAt
        existing.weekday = choice.candidate.weekday
        existing.startSeconds = choice.candidate.startSeconds
      }
    }
  }
  return [...byChannel.values()].sort(
    (a, b) =>
      Number(b.reserveState !== null) - Number(a.reserveState !== null) ||
      Number(b.selected) - Number(a.selected) ||
      (a.startAt ?? Number.MAX_SAFE_INTEGER) - (b.startAt ?? Number.MAX_SAFE_INTEGER),
  )
}

function formatMonthDay(timestamp?: number): string {
  if (timestamp === undefined) return '日時不明'
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).format(new Date(timestamp))
}

function formatTime(seconds: number): string {
  return `${String(Math.floor((seconds % 86_400) / 3_600)).padStart(2, '0')}:${String(
    Math.floor((seconds % 3_600) / 60),
  ).padStart(2, '0')}`
}

function formatChannelWave(channelType: string): { label: string; tone: string } | null {
  const normalized = channelType.toUpperCase()
  if (!normalized) return null
  if (normalized === 'BS4K') return { label: 'BS4K', tone: 'bs4k' }
  if (normalized.startsWith('BS')) return { label: 'BS', tone: 'bs' }
  if (normalized === 'GR-ALT') return { label: 'GR-ALT', tone: 'gr-alt' }
  if (normalized === 'GR') return { label: '地デジ', tone: 'gr' }
  if (normalized.startsWith('CS')) return { label: 'CS', tone: 'cs' }
  return { label: normalized, tone: 'other' }
}

function resultLabel(choice: Choice): string {
  const labels: Record<ChoiceResult, string> = {
    '': '',
    creating: '作成中',
    created: '作成済み',
    exists: '既存',
    failed: '失敗',
  }
  return `${labels[choice.result]}${choice.detail ? `: ${choice.detail}` : ''}`
}

function statusBadge(
  item: ImportItem,
  category: ItemCategory,
  selectedInItem: number,
): { label: string; tone: 'primary' | 'warning' | 'danger' | 'success' | 'neutral' } {
  if (item.lookupFailed) return { label: '検索失敗', tone: 'danger' }
  if (category === 'attention') return { label: '要確認 · 予約 0', tone: 'warning' }
  if (selectedInItem > 1) {
    return { label: `${selectedInItem} 局選択中`, tone: 'warning' }
  }
  if (selectedInItem > 0) {
    return { label: `選択中 ${selectedInItem}/${item.choices.length}`, tone: 'primary' }
  }
  if (item.choices.length > 0 && !item.alreadyLinked) {
    return { label: `候補 ${item.choices.length} 件`, tone: 'primary' }
  }
  if (item.alreadyLinked) {
    return { label: `登録済み · 予約 ${item.linkedReserves ?? '?'}`, tone: 'success' }
  }
  return { label: '未一致', tone: 'neutral' }
}

export function BangumiQuarterImport({
  apiRepository,
  onCreated,
  settings,
  onSnackbar,
  encodeModes,
}: BangumiQuarterImportProps) {
  const navigate = useNavigate()
  const [detailSetting, setDetailSetting] = useState(DEFAULT_GUIDE_PROGRAM_DETAIL_SETTING)
  const [loadingReserve, setLoadingReserve] = useState(false)
  const [dialog, setDialog] = useState<{
    program: Candidate['program']
    index: GuideReserveIndex
    open: boolean
    subjectId: number
    choiceIndex: number
  } | null>(null)
  const openReserve = async (
    program: Candidate['program'],
    subjectId: number,
    choiceIndex: number,
  ) => {
    const request = createReserveIndexRequest([program])
    if (!request) return
    setLoadingReserve(true)
    const result = await apiRepository.fetchReserveIndex(request)
    setLoadingReserve(false)
    if (!result.ok) return onSnackbar({ text: result.message, severity: 'error' })
    setDialog({ program, index: result.value, open: true, subjectId, choiceIndex })
  }
  const initial = useMemo(initialState, [])
  const [user, setUser] = useState(initial.user)
  const [quarter, setQuarter] = useState(initial.quarter)
  const [items, setItems] = useState(initial.items)
  const [restored, setRestored] = useState(initial.restored)
  const [restoredInfo, setRestoredInfo] = useState(initial.restoredInfo)
  const [scanning, setScanning] = useState(false)
  const [scanProgress, setScanProgress] = useState<number | null>(null)
  const [collectionController, setCollectionController] = useState<AbortController | null>(null)
  const [saving, setSaving] = useState(false)
  const [retrying, setRetrying] = useState(0)
  const [confirmCount, setConfirmCount] = useState(0)
  const [status, setStatus] = useState(initial.status)
  const [error, setError] = useState('')
  const [activeFilter, setActiveFilter] = useState<FilterTab>(() =>
    defaultFilterForItems(initial.items),
  )
  const [resultsCollapsed, setResultsCollapsed] = useState(false)
  const [expandedIds, setExpandedIds] = useState<Set<number>>(
    () => new Set(initial.items.filter((item) => item.lookupFailed).map((item) => item.subject.id)),
  )
  const [failedLogoIds, setFailedLogoIds] = useState<Set<number>>(() => new Set())
  const [reserveIndex, setReserveIndex] = useState<GuideReserveIndex>({})
  const channelsRef = useRef(new Map<number, SearchChannelOption>())
  const linkedRulesRef = useRef(new Map<number, RuleListItem[]>())
  const subjectSummaryRefs = useRef(new Map<number, HTMLElement>())
  const busy = scanning || saving || retrying > 0

  const markLogoFailed = (channelId: number) => {
    setFailedLogoIds((current) => {
      if (current.has(channelId)) return current
      const next = new Set(current)
      next.add(channelId)
      return next
    })
  }

  const quarters = useMemo(() => {
    const year = new Date().getFullYear()
    return [year - 1, year, year + 1, year + 2].flatMap((targetYear) =>
      [1, 4, 7, 10].map((month) => {
        const value = `${targetYear}-${String(month).padStart(2, '0')}`
        return { value, label: quarterLabel(value) }
      }),
    )
  }, [])

  const selectableChoices = items.flatMap((item) =>
    item.choices.filter(
      (choice) => choice.selected && (choice.result === '' || choice.result === 'failed'),
    ),
  )
  const selectedCount = selectableChoices.length
  const invalidSelection = selectableChoices.some(
    (choice) => !isValidDirectory(choice.rule.saveOption.directory ?? undefined),
  )

  const counts = useMemo(() => {
    let actionable = 0
    let linked = 0
    let unmatched = 0
    for (const item of items) {
      const category = classifyItem(item)
      const hasSessionResult = item.choices.some((choice) => choice.result !== '')
      if (category === 'attention' || category === 'candidates' || hasSessionResult) {
        actionable += 1
      }
      if (category === 'linked') linked += 1
      else if (category === 'unmatched') unmatched += 1
    }
    return { actionable, linked, unmatched, all: items.length }
  }, [items])

  const visibleItems = useMemo(() => {
    const filtered = items.filter((item) => {
      if (activeFilter === 'all') return true
      const category = classifyItem(item)
      if (activeFilter === 'actionable') {
        return (
          category === 'attention' ||
          category === 'candidates' ||
          item.choices.some((choice) => choice.result !== '')
        )
      }
      return category === activeFilter
    })
    return filtered
      .map((item, index) => ({ item, index, rank: itemSortRank(item) }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((entry) => entry.item)
  }, [activeFilter, items])

  const allVisibleExpanded =
    visibleItems.length > 0 && visibleItems.every((item) => expandedIds.has(item.subject.id))

  const toggleExpanded = (subjectId: number) => {
    setExpandedIds((current) => {
      const next = new Set(current)
      if (next.has(subjectId)) next.delete(subjectId)
      else next.add(subjectId)
      return next
    })
  }

  const toggleExpandAllVisible = () => {
    setExpandedIds((current) => {
      const next = new Set(current)
      if (allVisibleExpanded) {
        for (const item of visibleItems) next.delete(item.subject.id)
      } else {
        for (const item of visibleItems) next.add(item.subject.id)
      }
      return next
    })
  }

  const clearAllSelections = () => {
    if (busy) return
    replaceItems((current) =>
      current.map((item) => ({
        ...item,
        choices: item.choices.map((choice) =>
          choice.result === '' || choice.result === 'failed'
            ? { ...choice, selected: false }
            : choice,
        ),
      })),
    )
  }

  const persist = (nextItems: ImportItem[], nextUser = user, nextQuarter = quarter) => {
    if (nextItems.length === 0) return
    const savedAt =
      scanCache !== null && scanCache.user === nextUser && scanCache.quarter === nextQuarter
        ? scanCache.savedAt
        : Date.now()
    scanCache = {
      user: nextUser,
      quarter: nextQuarter,
      savedAt,
      items: cloneItems(nextItems),
    }
  }

  const replaceItems = (update: (current: ImportItem[]) => ImportItem[]) => {
    setItems((current) => {
      const next = update(current)
      persist(next)
      return next
    })
  }

  const loadAllRules = async (): Promise<RuleListItem[]> => {
    const rules: RuleListItem[] = []
    for (;;) {
      const result = await apiRepository.fetchRules({
        type: 'all',
        offset: rules.length,
        limit: 500,
        isHalfWidth: false,
      })
      if (!result.ok) throw new Error(result.message)
      rules.push(...result.value.rules)
      if (rules.length >= result.value.total || result.value.rules.length === 0) return rules
    }
  }

  const refreshReserveIndex = async (targetItems: readonly ImportItem[]) => {
    const programs = targetItems.flatMap((item) =>
      item.choices.flatMap((choice) =>
        choice.candidate.programs.length > 0
          ? choice.candidate.programs
          : [choice.candidate.program],
      ),
    )
    const request = createReserveIndexRequest(programs)
    if (!request) {
      setReserveIndex({})
      return
    }
    try {
      const result = await apiRepository.fetchReserveIndex(request)
      if (result.ok) setReserveIndex(result.value)
    } catch {
      // Reserve badges are optional visual metadata; keep scan usable if unavailable.
    }
  }

  const indexLinkedRules = (rules: readonly RuleListItem[]) => {
    const grouped = new Map<number, RuleListItem[]>()
    for (const rule of rules) {
      if (typeof rule.bangumiId !== 'number') continue
      const list = grouped.get(rule.bangumiId)
      if (list) list.push(rule)
      else grouped.set(rule.bangumiId, [rule])
    }
    linkedRulesRef.current = grouped
  }

  const summarizeLinked = (rules: readonly RuleListItem[] | undefined) => {
    if (!rules || rules.length === 0) {
      return {
        alreadyLinked: false,
        linkedRuleId: null,
        linkedChannelIds: [] as number[],
        linkedReserves: null,
      }
    }
    const channelIds = [...new Set(rules.flatMap((rule) => rule.searchOption.channelIds ?? []))]
    const reservesKnown = rules.some((rule) => typeof rule.reservesCnt === 'number')
    const reservesSum = reservesKnown
      ? rules.reduce((sum, rule) => sum + (rule.reservesCnt ?? 0), 0)
      : null
    return {
      alreadyLinked: true,
      linkedRuleId: rules[0].id,
      linkedChannelIds: channelIds,
      linkedReserves: reservesSum,
    }
  }

  const applyLinkedRules = (rules: RuleListItem[]) => {
    indexLinkedRules(rules)
    replaceItems((current) =>
      current.map((item) => ({
        ...item,
        ...summarizeLinked(linkedRulesRef.current.get(item.subject.id)),
      })),
    )
  }

  const refreshLinkedRules = async (): Promise<RuleListItem[]> => {
    const rules = await loadAllRules()
    applyLinkedRules(rules)
    return rules
  }

  useEffect(() => {
    if (!initial.restored) return
    void refreshLinkedRules().catch(() => {
      // Cached linked counts stay visible while the backend is temporarily unavailable.
    })
    void refreshReserveIndex(initial.items)
    // The restored snapshot is intentionally refreshed once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const scanSubject = async (subject: BangumiSubject): Promise<ImportItem> => {
    const linked = summarizeLinked(linkedRulesRef.current.get(subject.id))
    const item: ImportItem = {
      subject,
      keyword: '',
      reason: '',
      choices: [],
      lookupFailed: false,
      searching: false,
      ...linked,
    }
    if (!subject.date) {
      return { ...item, reason: '放送開始日が不明のため自動選択しません' }
    }
    if (!subject.name) return { ...item, reason: '作品名がありません' }

    try {
      const found = await searchTitle(subject.name, async (keyword) => {
        const result = await apiRepository.searchSchedules({
          option: {
            ...animeFilters,
            keyword,
            keyCS: false,
            keyRegExp: false,
            name: true,
            description: false,
            extended: false,
            times: [],
          },
          isHalfWidth: false,
          limit: 50,
        })
        if (!result.ok) throw new Error(result.message)
        return [...result.value]
      })
      const groups = candidateGroups(found.programs)
      if (groups.length === 0) {
        return { ...item, keyword: found.keyword, reason: '番組表に一致する番組がありません' }
      }
      const romaji = await resolveRomaji(subject, (url, init) =>
        fetch(url, { ...init, signal: AbortSignal.timeout(ROMAJI_REQUEST_TIMEOUT_MS) }),
      )
      const withRomaji = { ...subject, romaji: romaji.romaji }
      const defaults = defaultCandidateIndices(groups, channelsRef.current, linked.alreadyLinked)
      return {
        ...item,
        keyword: found.keyword,
        choices: groups.map((candidate, index) => {
          const channel = channelsRef.current.get(candidate.channelId)
          const rule = normalizeRule(
            createRule(withRomaji, found.keyword, candidate, channel, quarter),
          )
          const channelNumber = String(
            channel?.remoteControlKeyId ?? channel?.channel ?? channel?.id ?? candidate.channelId,
          )
          const channelName = channel?.name ?? `ch:${candidate.channelId}`
          return {
            candidate,
            channelLabel: channel ? `${channelNumber} ${channelName}` : channelName,
            channelName,
            channelNumber,
            channelType: channel?.channelType ?? '',
            hasLogoData: channel?.hasLogoData === true,
            rule,
            selected: defaults.includes(index),
            result: '',
            detail: '',
            defaultDirectory: rule.saveOption.directory ?? '',
          }
        }),
      }
    } catch (caught) {
      return {
        ...item,
        reason: `番組表の検索に失敗: ${errorMessage(caught)}`,
        lookupFailed: true,
      }
    }
  }

  const scan = async () => {
    const account = user.trim()
    if (busy || account === '') return
    setScanning(true)
    setScanProgress(null)
    setRestored(false)
    setRestoredInfo('')
    setResultsCollapsed(false)
    setError('')
    setItems([])
    setExpandedIds(new Set())
    setActiveFilter('all')
    setStatus('既存ルールを確認しています…')
    try {
      const existing = await loadAllRules()
      indexLinkedRules(existing)
      setStatus('Bangumi の作品を取得しています…（1 ページ目）')
      const controller = new AbortController()
      setCollectionController(controller)
      let watching: BangumiSubject[]
      try {
        watching = await fetchBangumiWatching(
          account,
          (url, init) =>
            fetch(url, {
              ...init,
              signal: AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(COLLECTION_PAGE_TIMEOUT_MS),
              ]),
            }),
          (completed, total) => {
            if (!controller.signal.aborted) {
              setStatus(`Bangumi の作品を取得しています…（${completed} / ${total} ページ完了）`)
            }
          },
        )
      } catch (caught) {
        if (controller.signal.aborted) {
          setStatus('作品の取得を中止しました。')
          return
        }
        controller.abort()
        if (caught instanceof DOMException && caught.name === 'TimeoutError') {
          throw new Error('Bangumi の作品の取得がタイムアウトしました。', { cause: caught })
        }
        throw caught
      } finally {
        setCollectionController(null)
      }
      const subjects = filterQuarter(watching, quarter)
      writeStoredUser(account)
      if (subjects.length === 0) {
        scanCache = null
        setStatus('対象期間の「見てる」作品はありません。')
        return
      }
      if (apiRepository.fetchSearchChannels === undefined) {
        throw new Error('放送局情報を取得できません')
      }
      const channelResult = await apiRepository.fetchSearchChannels(false)
      if (!channelResult.ok) throw new Error(channelResult.message)
      channelsRef.current = new Map(channelResult.value.map((channel) => [channel.id, channel]))
      const scanned: ImportItem[] = []
      setScanProgress(0)
      setStatus(`0 / ${subjects.length} 作品を照合しました。`)
      await scanWithConcurrency(subjects, 3, scanSubject, (item) => {
        scanned.push(item)
        const snapshot = [...scanned]
        setItems(snapshot)
        if (item.lookupFailed) {
          setExpandedIds((current) => new Set(current).add(item.subject.id))
        }
        persist(snapshot, account, quarter)
        setScanProgress(Math.round((snapshot.length / subjects.length) * 100))
        setStatus(`${snapshot.length} / ${subjects.length} 作品を照合しました。`)
      })
      setUser(account)
      void refreshReserveIndex(scanned)
      setActiveFilter(defaultFilterForItems(scanned))
      const actionableCount = scanned.filter((item) => {
        const category = classifyItem(item)
        return category === 'attention' || category === 'candidates'
      }).length
      setStatus(
        actionableCount > 0
          ? `${scanned.length} 作品を確認しました（要対応 ${actionableCount} 件）。候補を選んでルールを作成できます。`
          : `${scanned.length} 作品を確認しました。現在新しく作成できる候補はありません。`,
      )
    } catch (caught) {
      setError(`照合に失敗しました: ${errorMessage(caught)}`)
      setStatus('照合を完了できませんでした。')
    } finally {
      setScanning(false)
      setScanProgress(null)
    }
  }

  const retry = async (subjectId: number) => {
    const target = items.find((item) => item.subject.id === subjectId)
    if (busy || target === undefined || !target.lookupFailed) return
    setRetrying((value) => value + 1)
    replaceItems((current) =>
      current.map((item) =>
        item.subject.id === subjectId
          ? { ...item, searching: true, reason: '番組表を再検索しています…' }
          : item,
      ),
    )
    const refreshed = await scanSubject(target.subject)
    replaceItems((current) =>
      current.map((item) =>
        item.subject.id === subjectId ? { ...refreshed, searching: false } : item,
      ),
    )
    if (!refreshed.lookupFailed) {
      requestAnimationFrame(() => subjectSummaryRefs.current.get(subjectId)?.focus())
    }
    setRetrying((value) => value - 1)
  }

  const updateChoice = (
    subjectId: number,
    choiceIndex: number,
    update: (choice: Choice) => Choice,
  ) => {
    replaceItems((current) =>
      current.map((item) =>
        item.subject.id === subjectId
          ? {
              ...item,
              choices: item.choices.map((choice, index) =>
                index === choiceIndex ? update(choice) : choice,
              ),
            }
          : item,
      ),
    )
  }

  const confirm = async () => {
    if (busy || selectedCount === 0 || invalidSelection) return
    setConfirmCount(selectedCount)
    setSaving(true)
    setError('')
    setStatus('選択したルールを作成しています…')
    try {
      const existing = await loadAllRules()
      let didCreate = false
      for (const item of items) {
        for (let choiceIndex = 0; choiceIndex < item.choices.length; choiceIndex += 1) {
          const choice = item.choices[choiceIndex]
          if (!choice.selected || (choice.result !== '' && choice.result !== 'failed')) continue
          if (hasDuplicateRule(existing, choice.rule)) {
            updateChoice(item.subject.id, choiceIndex, (current) => ({
              ...current,
              result: 'exists',
              detail: '同じキーワード・チャンネル・曜日・時刻のルールがあります',
            }))
            continue
          }
          updateChoice(item.subject.id, choiceIndex, (current) => ({
            ...current,
            result: 'creating',
            detail: '',
          }))
          let result: Awaited<ReturnType<SearchRuleApiRepository['addRule']>>
          try {
            result = await apiRepository.addRule(choice.rule)
          } catch (caught) {
            updateChoice(item.subject.id, choiceIndex, (current) => ({
              ...current,
              result: 'failed',
              detail: errorMessage(caught),
            }))
            continue
          }
          if (result.ok) {
            existing.push({
              id: result.value.ruleId,
              isTimeSpecification: choice.rule.isTimeSpecification,
              bangumiId: choice.rule.bangumiId ?? undefined,
              searchOption: choice.rule.searchOption,
              reserveOption: choice.rule.reserveOption,
            })
            updateChoice(item.subject.id, choiceIndex, (current) => ({
              ...current,
              result: 'created',
              detail: `ルール ID: ${result.value.ruleId}`,
            }))
            didCreate = true
            onCreated()
          } else {
            updateChoice(item.subject.id, choiceIndex, (current) => ({
              ...current,
              result: 'failed',
              detail: result.message,
            }))
          }
        }
      }
      if (didCreate) {
        try {
          await refreshLinkedRules()
        } catch {
          // The per-choice creation result remains authoritative if the linked count refresh fails.
        }
        void refreshReserveIndex(items)
      }
      setStatus('作成結果を表示しています。失敗した項目は再度作成できます。')
    } catch (caught) {
      setError(`既存ルールの確認に失敗しました: ${errorMessage(caught)}`)
      setStatus('ルールを作成できませんでした。再試行してください。')
    } finally {
      setSaving(false)
    }
  }

  const filterTabs: Array<{ id: FilterTab; label: string; count: number }> = [
    { id: 'actionable', label: '要対応', count: counts.actionable },
    { id: 'linked', label: '登録済み', count: counts.linked },
    { id: 'unmatched', label: '未一致', count: counts.unmatched },
    { id: 'all', label: 'すべて', count: counts.all },
  ]

  return (
    <section className={styles.bangumiImport} data-testid="bangumi-quarter-import">
      <div className={styles.bangumiHeader}>
        <div>
          <h2>Bangumi 四半期作品からルールを作成</h2>
          <p className={styles.bangumiHelp}>
            「見てる」作品を番組表と照合し、選択した候補だけを録画ルールとして登録します（登録済み作品は上書きしません）。
          </p>
        </div>
        {items.length > 0 ? (
          <Button
            size="small"
            variant="text"
            onClick={() => setResultsCollapsed((current) => !current)}
          >
            {resultsCollapsed ? `一覧を表示 (${items.length})` : '一覧を折りたたむ'}
          </Button>
        ) : null}
      </div>

      <div className={styles.bangumiControls}>
        <TextField
          label="Bangumi アカウント"
          value={user}
          disabled={busy}
          onChange={(event) => {
            setUser(event.target.value)
            if (restored && scanCache?.user !== event.target.value) setRestored(false)
          }}
          size="small"
        />
        <TextField
          select
          label="対象四半期"
          value={quarter}
          disabled={busy}
          onChange={(event) => {
            setQuarter(event.target.value)
            setItems([])
            setRestored(false)
            setRestoredInfo('')
            setResultsCollapsed(false)
            setExpandedIds(new Set())
            setError('')
            setStatus('')
          }}
          size="small"
        >
          {quarters.map((option) => (
            <MenuItem key={option.value} value={option.value}>
              {option.label}
            </MenuItem>
          ))}
        </TextField>
        <Button
          variant="contained"
          disabled={(busy && !collectionController) || user.trim() === ''}
          onClick={() => (collectionController ? collectionController.abort() : void scan())}
        >
          {collectionController ? '取得を中止' : '番組表を照合'}
        </Button>
      </div>

      {scanning ? (
        <LinearProgress
          variant={scanProgress === null ? 'indeterminate' : 'determinate'}
          value={scanProgress ?? undefined}
        />
      ) : null}

      {status ? (
        <div className={styles.bangumiStatus} role="status" aria-live="polite">
          {status}
        </div>
      ) : null}
      {restored ? (
        <div className={styles.bangumiInfo} role="note">
          前回の照合結果（{restoredInfo}）を復元しました。必要なら「番組表を照合」で取り直せます。
        </div>
      ) : null}
      {error ? (
        <div className={styles.bangumiError} role="alert">
          {error} アカウント名と通信状態を確認し、再度照合してください。
        </div>
      ) : null}

      {items.length === 0 || resultsCollapsed ? null : (
        <>
          <div className={styles.bangumiToolbar}>
            <div className={styles.bangumiFilters} role="tablist" aria-label="表示フィルタ">
              {filterTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeFilter === tab.id}
                  className={styles.bangumiFilterChip}
                  data-active={activeFilter === tab.id ? 'true' : 'false'}
                  onClick={() => setActiveFilter(tab.id)}
                >
                  <span>{tab.label}</span>
                  <span className={styles.bangumiFilterCount}>{tab.count}</span>
                </button>
              ))}
            </div>
            <div className={styles.bangumiBatchActions}>
              {visibleItems.length > 0 ? (
                <Button size="small" onClick={toggleExpandAllVisible}>
                  {allVisibleExpanded ? 'すべて折りたたむ' : 'すべて展開'}
                </Button>
              ) : null}
              {selectedCount > 0 ? (
                <Button size="small" disabled={busy} onClick={clearAllSelections}>
                  選択解除
                </Button>
              ) : null}
            </div>
          </div>

          {visibleItems.length === 0 ? (
            <div className={styles.bangumiEmpty}>
              この分類に該当する作品はありません。上のタブから他の分類を切り替えられます。
            </div>
          ) : (
            <div className={styles.bangumiSubjects}>
              {visibleItems.map((item) => {
                const category = classifyItem(item)
                const selectedChoices = item.choices.filter(
                  (choice) =>
                    choice.selected && (choice.result === '' || choice.result === 'failed'),
                )
                const earliest = earliestStartAt(item.choices)
                const logoChannels = summaryChannels(
                  item.choices,
                  reserveIndex,
                  item.linkedChannelIds ?? [],
                )
                const badge = statusBadge(item, category, selectedChoices.length)
                const isOpen = expandedIds.has(item.subject.id)

                return (
                  <details
                    key={item.subject.id}
                    className={styles.bangumiSubject}
                    data-category={category}
                    data-has-selection={selectedChoices.length > 0 ? 'true' : 'false'}
                    open={isOpen}
                  >
                    <summary
                      ref={(node) => {
                        if (node === null) subjectSummaryRefs.current.delete(item.subject.id)
                        else subjectSummaryRefs.current.set(item.subject.id, node)
                      }}
                      onClick={(event) => {
                        event.preventDefault()
                        toggleExpanded(item.subject.id)
                      }}
                    >
                      <span className={styles.bangumiCover}>
                        {item.subject.coverUrl ? (
                          <img
                            src={item.subject.coverUrl}
                            alt={`${item.subject.name} の表紙`}
                            onError={() =>
                              replaceItems((current) =>
                                current.map((currentItem) =>
                                  currentItem.subject.id === item.subject.id
                                    ? {
                                        ...currentItem,
                                        subject: { ...currentItem.subject, coverUrl: '' },
                                      }
                                    : currentItem,
                                ),
                              )
                            }
                          />
                        ) : (
                          '表紙なし'
                        )}
                      </span>
                      <span className={styles.bangumiSubjectDetails}>
                        <span className={styles.bangumiTitleLine}>
                          <strong>{item.subject.name}</strong>
                          {item.subject.nameCn ? (
                            <span className={styles.bangumiNameCn}>{item.subject.nameCn}</span>
                          ) : null}
                        </span>
                        <span className={styles.bangumiMetaLine}>
                          放送開始: {item.subject.date || '日付不明'}
                          {earliest !== undefined ? (
                            <span className={styles.bangumiEarliest}>
                              {' '}
                              · 最速 {formatDateTime(earliest)}
                            </span>
                          ) : null}
                          {item.alreadyLinked ? ' · ルール登録済み' : ''}
                          {item.alreadyLinked ? ` · 予約件数 ${item.linkedReserves ?? '?'}` : ''}
                          {item.reason ? ` — ${item.reason}` : ''}
                        </span>
                        {logoChannels.length > 0 ? (
                          <span className={styles.bangumiLogoStrip}>
                            {logoChannels.map((ch) => {
                              const showLogo = ch.hasLogoData && !failedLogoIds.has(ch.channelId)
                              const day = WEEKDAY_LABELS[ch.weekday] ?? ''
                              const timeText = `${day} ${formatTime(ch.startSeconds)}`
                              const reservedLabel = reserveStateLabel(ch.reserveState)
                              return (
                                <span
                                  key={ch.channelId}
                                  className={styles.bangumiSummaryLogoTile}
                                  data-selected={ch.selected ? 'true' : 'false'}
                                  data-reserved={ch.reserveState ?? undefined}
                                  data-has-logo={showLogo ? 'true' : 'false'}
                                  title={`${ch.channelName} (${timeText})${reservedLabel ? ` · ${reservedLabel}` : ''}`}
                                >
                                  {showLogo ? (
                                    <img
                                      className={styles.bangumiSummaryLogo}
                                      src={`./api/channels/${ch.channelId}/logo`}
                                      alt={ch.channelName}
                                      onError={() => markLogoFailed(ch.channelId)}
                                    />
                                  ) : (
                                    <>
                                      <span className={styles.bangumiMiniNum}>
                                        {ch.channelNumber}
                                      </span>
                                      <span className={styles.bangumiMiniName}>
                                        {ch.channelName}
                                      </span>
                                    </>
                                  )}
                                </span>
                              )
                            })}
                          </span>
                        ) : null}
                        {item.alreadyLinked && item.linkedReserves === 0 ? (
                          <span className={styles.bangumiWarning}>
                            登録済みのルールに現在一致する放送予定がありません。展開して候補を確認・再作成できます。
                          </span>
                        ) : null}
                      </span>
                      <span className={styles.bangumiSummaryRight}>
                        <span className={styles.bangumiBadge} data-tone={badge.tone}>
                          {badge.label}
                        </span>
                        <span
                          className={styles.bangumiChevron}
                          data-open={isOpen ? 'true' : 'false'}
                          aria-hidden="true"
                        >
                          ▾
                        </span>
                      </span>
                    </summary>

                    <div className={styles.bangumiSubjectBody}>
                      {item.lookupFailed ? (
                        <div>
                          <Button
                            size="small"
                            variant="outlined"
                            disabled={busy}
                            onClick={() => void retry(item.subject.id)}
                          >
                            {item.searching ? '再検索中…' : 'この作品を再検索'}
                          </Button>
                        </div>
                      ) : null}

                      {item.choices.length > 0 ? (
                        <div className={styles.bangumiChoiceGrid}>
                          {item.choices.map((choice, choiceIndex) => {
                            const settled =
                              choice.result === 'created' || choice.result === 'exists'
                            const directoryValid = isValidDirectory(
                              choice.rule.saveOption.directory ?? undefined,
                            )
                            const hasSub = hasSubtitles(choice.candidate.program)
                            const showLogo =
                              choice.hasLogoData && !failedLogoIds.has(choice.candidate.channelId)
                            const wave = formatChannelWave(choice.channelType)
                            const day = WEEKDAY_LABELS[choice.candidate.weekday] ?? ''
                            const programTitle = choice.candidate.program.name ?? item.subject.name
                            const reserveState = resolveChoiceReserveState(
                              choice,
                              reserveIndex,
                              item.linkedChannelIds ?? [],
                            )
                            const toggleChoice = () => {
                              if (busy || settled) return
                              updateChoice(item.subject.id, choiceIndex, (current) => ({
                                ...current,
                                selected: !current.selected,
                              }))
                            }

                            return (
                              <div
                                className={styles.bangumiChannelCard}
                                data-selected={choice.selected ? 'true' : 'false'}
                                data-reserve-state={reserveState ?? undefined}
                                data-result={choice.result || undefined}
                                key={`${choice.candidate.channelId}-${choice.candidate.startSeconds}`}
                              >
                                <div
                                  className={styles.bangumiCardTop}
                                  data-disabled={busy || settled ? 'true' : 'false'}
                                  onClick={toggleChoice}
                                >
                                  <div className={styles.bangumiLogoBox}>
                                    {showLogo ? (
                                      <img
                                        className={styles.bangumiChannelLogo}
                                        src={`./api/channels/${choice.candidate.channelId}/logo`}
                                        alt={choice.channelName}
                                        onError={() => markLogoFailed(choice.candidate.channelId)}
                                      />
                                    ) : (
                                      <span className={styles.bangumiChannelNumFallback}>
                                        {choice.channelNumber}
                                      </span>
                                    )}
                                  </div>
                                  <div className={styles.bangumiChannelInfo}>
                                    <div
                                      className={styles.bangumiChannelName}
                                      title={choice.channelName}
                                    >
                                      {choice.channelName}
                                    </div>
                                    <div className={styles.bangumiChannelPills}>
                                      {wave ? (
                                        <span
                                          className={styles.bangumiWavePill}
                                          data-wave={wave.tone}
                                        >
                                          {wave.label}
                                        </span>
                                      ) : null}
                                      <span className={styles.bangumiChNumPill}>
                                        {choice.channelNumber}ch
                                      </span>
                                      {hasSub ? (
                                        <span className={styles.bangumiSubPill}>字幕</span>
                                      ) : null}
                                      {reserveState !== null ? (
                                        <span
                                          className={styles.bangumiReservePill}
                                          data-state={reserveState}
                                        >
                                          {reserveStateLabel(reserveState)}
                                        </span>
                                      ) : null}
                                    </div>
                                  </div>
                                  <Checkbox
                                    className={styles.bangumiCardCheckbox}
                                    size="small"
                                    checked={choice.selected}
                                    disabled={busy || settled}
                                    slotProps={{
                                      input: {
                                        'aria-label': `${choice.channelName} ${day} ${formatTime(choice.candidate.startSeconds)}`,
                                      },
                                    }}
                                    onClick={(event) => event.stopPropagation()}
                                    onChange={(event) =>
                                      updateChoice(item.subject.id, choiceIndex, (current) => ({
                                        ...current,
                                        selected: event.target.checked,
                                      }))
                                    }
                                  />
                                </div>

                                <div className={styles.bangumiCardSchedule}>
                                  <span className={styles.bangumiCardTime}>
                                    {day} {formatTime(choice.candidate.startSeconds)}
                                  </span>
                                  <span className={styles.bangumiCardDate}>
                                    {formatMonthDay(choice.candidate.program.startAt)} · 枠{' '}
                                    {formatTime(choice.candidate.startSeconds)}–
                                    {formatTime(choice.candidate.startSeconds + 7_200)}
                                  </span>
                                </div>

                                <div className={styles.bangumiCardProgram} title={programTitle}>
                                  {programTitle}
                                </div>

                                <div className={styles.bangumiDirectoryRow}>
                                  <TextField
                                    label="保存先"
                                    value={choice.rule.saveOption.directory ?? ''}
                                    disabled={busy || settled}
                                    error={!directoryValid}
                                    helperText={
                                      directoryValid
                                        ? undefined
                                        : '空欄・絶対パス・親ディレクトリ参照は使えません'
                                    }
                                    onChange={(event) =>
                                      updateChoice(item.subject.id, choiceIndex, (current) => ({
                                        ...current,
                                        rule: {
                                          ...current.rule,
                                          saveOption: {
                                            ...current.rule.saveOption,
                                            directory: event.target.value,
                                          },
                                        },
                                      }))
                                    }
                                    size="small"
                                    fullWidth
                                  />
                                  <Button
                                    size="small"
                                    disabled={
                                      busy ||
                                      settled ||
                                      choice.rule.saveOption.directory === choice.defaultDirectory
                                    }
                                    onClick={() =>
                                      updateChoice(item.subject.id, choiceIndex, (current) => ({
                                        ...current,
                                        rule: {
                                          ...current.rule,
                                          saveOption: {
                                            ...current.rule.saveOption,
                                            directory: current.defaultDirectory,
                                          },
                                        },
                                      }))
                                    }
                                  >
                                    リセット
                                  </Button>
                                </div>

                                <div className={styles.bangumiCardFooter}>
                                  <span
                                    className={styles.bangumiChoiceKeyword}
                                    title={item.keyword}
                                  >
                                    検索: {item.keyword}
                                  </span>
                                  <Button
                                    size="small"
                                    variant="outlined"
                                    disabled={busy || loadingReserve}
                                    onClick={() =>
                                      void openReserve(
                                        choice.candidate.program,
                                        item.subject.id,
                                        choiceIndex,
                                      )
                                    }
                                  >
                                    単発予約
                                  </Button>
                                </div>

                                {choice.result !== '' ? (
                                  <span
                                    className={
                                      choice.result === 'failed'
                                        ? styles.bangumiErrorText
                                        : styles.bangumiChoiceResult
                                    }
                                    data-result={choice.result}
                                    role={choice.result === 'failed' ? 'alert' : undefined}
                                  >
                                    {resultLabel(choice)}
                                  </span>
                                ) : null}
                              </div>
                            )
                          })}
                        </div>
                      ) : null}

                      <div className={styles.bangumiSubjectActions}>
                        {item.linkedRuleId !== null ? (
                          <Button
                            size="small"
                            variant="text"
                            onClick={() => navigate(`/search?rule=${item.linkedRuleId}`)}
                          >
                            既存ルールを編集
                          </Button>
                        ) : null}
                        {item.subject.name ? (
                          <Button
                            size="small"
                            variant="text"
                            onClick={() =>
                              navigate(
                                `/search?keyword=${encodeURIComponent(item.subject.name)}&genre=7`,
                              )
                            }
                          >
                            番組表で手動検索
                          </Button>
                        ) : null}
                        <Button
                          size="small"
                          variant="text"
                          component="a"
                          href={`https://bgm.tv/subject/${item.subject.id}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Bangumi で開く
                        </Button>
                      </div>
                    </div>
                  </details>
                )
              })}
            </div>
          )}

          <div className={styles.bangumiStickyFooter}>
            <div className={styles.bangumiFooterInfo}>
              {invalidSelection ? (
                <span className={styles.bangumiValidation} role="status">
                  選択した候補の保存先を確認してください。
                </span>
              ) : (
                <span className={styles.bangumiFooterSummary} role="status">
                  {selectedCount > 0
                    ? `${selectedCount} 件のルールを作成対象として選択中`
                    : '作成する候補を選択してください'}
                </span>
              )}
            </div>
            <div className={styles.bangumiConfirm}>
              <Button
                variant="contained"
                disabled={busy || selectedCount === 0 || invalidSelection}
                onClick={() => void confirm()}
              >
                選択した {saving ? confirmCount : selectedCount} 件のルールを作成
              </Button>
            </div>
          </div>
        </>
      )}

      {dialog && (
        <ProgramDialog
          open={dialog.open}
          program={toDialogProgram(dialog.program)}
          reserveIndex={dialog.index}
          settings={settings}
          detailSetting={detailSetting}
          encodeModes={encodeModes}
          onClose={(next) => {
            setDetailSetting(next)
            setDialog({ ...dialog, open: false })
          }}
          onExited={() => setDialog(null)}
          onNavigate={navigate}
          onSnackbar={onSnackbar}
          onAddReserve={async (payload) => {
            const result = await apiRepository.addProgramReserve(payload)
            if (result.ok) {
              updateChoice(dialog.subjectId, dialog.choiceIndex, (current) => ({
                ...current,
                selected: false,
              }))
              void refreshReserveIndex(items)
            }
            return result.ok
          }}
          onDeleteReserve={async (id) => {
            const result = await apiRepository.deleteReserve(id)
            if (result.ok) void refreshReserveIndex(items)
            return result.ok
          }}
          onUnlockSkipReserve={async (id) => (await apiRepository.unlockSkipReserve(id)).ok}
          onUnlockOverlapReserve={async (id) => (await apiRepository.unlockOverlapReserve(id)).ok}
        />
      )}
    </section>
  )
}
