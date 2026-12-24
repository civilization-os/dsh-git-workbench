/**
 * IntelliJ IDEA-Grade Git Tool Window Component.
 * Supports DAG commit topology graph visualization, working tree staging, commit console,
 * branch switcher, and unified diff inspector.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type {
  GitBranchesSummary,
  GitCommitDetail,
  GitCommitItem,
  GitDiffSummary,
  GitStatusSummary,
  GitTagItem,
} from '../types.ts'
import {
  computeDagGraph,
  formatFullDate,
  formatRelativeDate,
  getAuthorAvatar,
  parseConventionalCommit,
} from './git-helpers.ts'
import type {} from './locales.ts'
import css from './GitBody.module.css'

const CONVENTIONAL_CHIPS = [
  { prefix: 'feat: ', label: 'feat', title: '新特性 (feature)', className: css.typeFeat },
  { prefix: 'fix: ', label: 'fix', title: '问题修复 (bug fix)', className: css.typeFix },
  { prefix: 'refactor: ', label: 'refactor', title: '代码重构', className: css.typeRefactor },
  { prefix: 'docs: ', label: 'docs', title: '文档变更', className: css.typeDocs },
  { prefix: 'perf: ', label: 'perf', title: '性能优化', className: css.typeRelease },
  { prefix: 'chore: ', label: 'chore', title: '日常维护与依赖', className: css.typeChore },
] as const

function getTypeBadgeClass(type?: string): string {
  switch (type) {
    case 'feat': return css.typeFeat ?? ''
    case 'fix': return css.typeFix ?? ''
    case 'style': return css.typeStyle ?? ''
    case 'refactor': return css.typeRefactor ?? ''
    case 'release': return css.typeRelease ?? ''
    case 'merge': return css.typeMerge ?? ''
    case 'test': return css.typeTest ?? ''
    case 'docs': return css.typeDocs ?? ''
    case 'revert': return css.typeRevert ?? ''
    case 'chore':
    default:
      return css.typeChore ?? ''
  }
}


/** Injected Git RPC methods */
export interface GitInjected {
  readonly getStatus: (sessionId?: string) => Promise<GitStatusSummary>
  readonly getLog: (sessionId?: string, maxCount?: number) => Promise<readonly GitCommitItem[]>
  readonly getCommitDetails: (sessionId?: string, commit?: string) => Promise<GitCommitDetail | undefined>
  readonly getDiff: (sessionId?: string, options?: { filePath?: string; staged?: boolean; commit?: string }) => Promise<GitDiffSummary>
  readonly getBranches: (sessionId?: string) => Promise<GitBranchesSummary>
  readonly checkout: (sessionId?: string, branch?: string, create?: boolean) => Promise<{ success: boolean; message?: string }>
  readonly stage: (sessionId?: string, paths?: string[] | 'all') => Promise<{ success: boolean; message?: string }>
  readonly unstage: (sessionId?: string, paths?: string[] | 'all') => Promise<{ success: boolean; message?: string }>
  readonly discard: (sessionId?: string, paths?: string[]) => Promise<{ success: boolean; message?: string }>
  readonly commit: (sessionId?: string, message?: string) => Promise<{ success: boolean; message?: string }>
  readonly fetch: (sessionId?: string) => Promise<{ success: boolean; message?: string }>
  readonly pull: (sessionId?: string) => Promise<{ success: boolean; message?: string }>
  readonly push: (sessionId?: string) => Promise<{ success: boolean; message?: string }>
  readonly getTags: (sessionId?: string) => Promise<readonly GitTagItem[]>
  readonly createTag: (
    sessionId?: string,
    name?: string,
    commit?: string,
    message?: string,
  ) => Promise<{ success: boolean; message?: string }>
  readonly deleteTag: (sessionId?: string, name?: string) => Promise<{ success: boolean; message?: string }>
}

export interface GitBodyProps extends GitInjected {
  readonly sessionId?: string
  readonly t: (key: string, ...args: any[]) => string
}

type ActiveTab = 'changes' | 'tree' | 'branches' | 'tags'

interface ParsedDiffLine {
  readonly raw: string
  readonly kind: 'add' | 'del' | 'hunk' | 'meta' | 'ctx'
  readonly oldNum?: number
  readonly newNum?: number
}

function parseDiffLines(diffText: string): ParsedDiffLine[] {
  const rawLines = diffText.split('\n')
  const result: ParsedDiffLine[] = []
  let oldLine = 0
  let newLine = 0

  for (const raw of rawLines) {
    if (raw.startsWith('@@')) {
      const m = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
      if (m) {
        oldLine = Number.parseInt(m[1]!, 10)
        newLine = Number.parseInt(m[2]!, 10)
      }
      result.push({ raw, kind: 'hunk' })
    } else if (
      raw.startsWith('diff --git ')
      || raw.startsWith('index ')
      || raw.startsWith('--- ')
      || raw.startsWith('+++ ')
      || raw.startsWith('new file mode')
      || raw.startsWith('deleted file mode')
      || raw.startsWith('rename from')
      || raw.startsWith('rename to')
    ) {
      result.push({ raw, kind: 'meta' })
    } else if (raw.startsWith('+')) {
      result.push({ raw, kind: 'add', newNum: newLine++ })
    } else if (raw.startsWith('-')) {
      result.push({ raw, kind: 'del', oldNum: oldLine++ })
    } else {
      const hasLineNums = oldLine > 0 || newLine > 0
      result.push({
        raw,
        kind: 'ctx',
        ...(hasLineNums ? { oldNum: oldLine++, newNum: newLine++ } : {}),
      })
    }
  }
  return result
}

/**
 * Split a file path into prominent filename and muted directory so filenames are never truncated.
 */
function SplitFilePath({ path }: { readonly path: string }): ReactElement {
  const slashIdx = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  if (slashIdx === -1) {
    return <span className={css.fileNameBase} title={path}>{path}</span>
  }
  const dir = path.slice(0, slashIdx + 1)
  const base = path.slice(slashIdx + 1)
  return (
    <span className={css.fileNameSplit} title={path}>
      <span className={css.fileNameBase}>{base}</span>
      <span className={css.fileDir}>{dir}</span>
    </span>
  )
}

/**
 * Render color-coded unified diff lines with line numbers and wrap toggle support.
 */
function DiffViewer({
  diffText,
  wrapLines = false,
  expanded = false,
}: {
  readonly diffText: string
  readonly wrapLines?: boolean
  readonly expanded?: boolean
}): ReactElement {
  const parsedLines = useMemo(() => (diffText.trim() ? parseDiffLines(diffText) : []), [diffText])

  if (parsedLines.length === 0) {
    return <div className={`${css.diffViewer} ${expanded ? css.diffViewerExpanded : ''}`}>无代码内容变动</div>
  }

  return (
    <div className={`${css.diffViewer} ${wrapLines ? css.diffViewerWrap : ''} ${expanded ? css.diffViewerExpanded : ''}`}>
      {parsedLines.map((item, idx) => {
        let lineClass = css.diffLine
        if (item.kind === 'add') lineClass = `${css.diffLine} ${css.diffAdd}`
        else if (item.kind === 'del') lineClass = `${css.diffLine} ${css.diffDel}`
        else if (item.kind === 'hunk') lineClass = `${css.diffLine} ${css.diffHunk}`
        else if (item.kind === 'meta') lineClass = `${css.diffLine} ${css.diffMeta}`

        return (
          <div key={idx} className={lineClass}>
            <span className={css.diffGutter}>
              <span className={css.diffLineNum}>{item.oldNum ?? ''}</span>
              <span className={css.diffLineNum}>{item.newNum ?? ''}</span>
            </span>
            <span className={css.diffLineContent}>{item.raw || ' '}</span>
          </div>
        )
      })}
    </div>
  )
}

/**
 * Full-viewport modal for inspecting large diffs comfortably.
 */
function DiffModal({
  file,
  wrapLines,
  onToggleWrap,
  onClose,
  t,
}: {
  readonly file: { path: string; staged: boolean; diff: string }
  readonly wrapLines: boolean
  readonly onToggleWrap: () => void
  readonly onClose: () => void
  readonly t: (key: string, ...args: any[]) => string
}): ReactElement {
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [onClose])

  return createPortal(
    <div className={css.diffModalBackdrop} onClick={onClose}>
      <div className={css.diffModalCard} onClick={(e) => { e.stopPropagation() }}>
        <div className={css.diffModalHeader}>
          <span className={css.diffFilePath} title={file.path}>
            <span>📄</span>
            <span>{file.path}</span>
            <span className={`${css.statusBadge} ${file.staged ? css.statusA : css.statusM}`} style={{ width: 'auto', padding: '0 6px' }}>
              {file.staged ? '已暂存' : '工作区'}
            </span>
          </span>
          <div className={css.diffToolbarActions}>
            <button
              type="button"
              className={css.actionTextBtn}
              onClick={onToggleWrap}
            >
              {wrapLines ? t('diff.nowrap') : t('diff.wrap')}
            </button>
            <button
              type="button"
              className={css.actionTextBtn}
              onClick={onClose}
            >
              关闭 (Esc) ✕
            </button>
          </div>
        </div>
        <DiffViewer diffText={file.diff} wrapLines={wrapLines} expanded />
      </div>
    </div>,
    document.body,
  )
}


/**
 * Main Git Body Component.
 */
export const GitBody = memo(function GitBody(props: GitBodyProps) {
  const {
    t,
    sessionId,
    getStatus,
    getLog,
    getCommitDetails,
    getDiff,
    getBranches,
    getTags,
    createTag,
    deleteTag,
    checkout,
    stage,
    unstage,
    discard,
    commit,
    fetch: fetchGit,
    pull,
    push,
  } = props

  const [activeTab, setActiveTab] = useState<ActiveTab>('changes')
  const [loading, setLoading] = useState(false)

  // Fluid Segmented Tab Indicator Refs & State
  const tabChangesRef = useRef<HTMLButtonElement>(null)
  const tabTreeRef = useRef<HTMLButtonElement>(null)
  const tabBranchesRef = useRef<HTMLButtonElement>(null)
  const tabTagsRef = useRef<HTMLButtonElement>(null)
  const [indicatorStyle, setIndicatorStyle] = useState<{ left: number; width: number; opacity: number }>({ left: 0, width: 0, opacity: 0 })

  const [status, setStatus] = useState<GitStatusSummary | null>(null)
  const [commits, setCommits] = useState<readonly GitCommitItem[]>([])
  const [branches, setBranches] = useState<GitBranchesSummary | null>(null)
  const [tags, setTags] = useState<readonly GitTagItem[]>([])

  // Commit Console & Morphing State
  const [commitMessage, setCommitMessage] = useState('')
  const [committing, setCommitting] = useState(false)
  const [commitState, setCommitState] = useState<'idle' | 'committing' | 'success'>('idle')

  // DAG Tree Hover State
  const [hoveredCommitHash, setHoveredCommitHash] = useState<string | null>(null)

  // Diff Preview & Modal State
  const [selectedFileDiff, setSelectedFileDiff] = useState<{ path: string; staged: boolean; diff: string } | null>(null)
  const [diffWrapLines, setDiffWrapLines] = useState(false)
  const [diffModalOpen, setDiffModalOpen] = useState(false)
  const diffDrawerRef = useRef<HTMLDivElement>(null)

  // Inline Toast & Confirmation States (replaces blocking alert/confirm)
  const [toast, setToast] = useState<{ message: string; kind: 'info' | 'success' | 'error' } | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const scheduleTimer = useCallback((fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      timersRef.current.delete(id)
      fn()
    }, ms)
    timersRef.current.add(id)
    return id
  }, [])
  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      for (const id of timersRef.current) clearTimeout(id)
      timersRef.current.clear()
    }
  }, [])
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null)
  const [confirmDeleteTag, setConfirmDeleteTag] = useState<string | null>(null)
  const [expandedTagMessages, setExpandedTagMessages] = useState<Record<string, boolean>>({})
  const [remoteBusy, setRemoteBusy] = useState<'fetch' | 'pull' | 'push' | null>(null)

  const showToast = useCallback((message: string, kind: 'info' | 'success' | 'error' = 'info') => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    setToast({ message, kind })
    toastTimerRef.current = setTimeout(() => {
      setToast(null)
    }, 2800)
  }, [])

  const copyText = useCallback((text: string, label?: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      showToast(t('common.copied', { text: label ?? text }), 'success')
    }).catch(() => {
      showToast('复制失败', 'error')
    })
  }, [showToast, t])

  // Tree Selected Commit State
  const [selectedCommitHash, setSelectedCommitHash] = useState<string | null>(null)
  const [commitDetail, setCommitDetail] = useState<GitCommitDetail | null>(null)

  // Locate in DAG Tree State
  const [highlightedCommitHash, setHighlightedCommitHash] = useState<string | null>(null)
  const [locatedNotice, setLocatedNotice] = useState<string | null>(null)

  // Tree Filter & Search State
  const [changesFilter, setChangesFilter] = useState('')
  const [treeSearch, setTreeSearch] = useState('')
  const [filterMode, setFilterMode] = useState<'all' | 'mainline'>('all')

  // Branch Filter State
  const [branchFilter, setBranchFilter] = useState('')
  const [newBranchName, setNewBranchName] = useState('')
  const [creatingBranch, setCreatingBranch] = useState(false)

  // Tag Management State
  const [tagFilter, setTagFilter] = useState('')
  const [creatingTag, setCreatingTag] = useState(false)
  const [newTagName, setNewTagName] = useState('')
  const [newTagCommit, setNewTagCommit] = useState('')
  const [newTagMessage, setNewTagMessage] = useState('')

  // Fetch full repository data
  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [statusRes, logRes, branchRes, tagRes] = await Promise.all([
        getStatus(sessionId).catch(() => null),
        getLog(sessionId, 50).catch(() => []),
        getBranches(sessionId).catch(() => null),
        getTags(sessionId).catch(() => []),
      ])
      if (statusRes) setStatus(statusRes)
      setCommits(logRes)
      if (branchRes) setBranches(branchRes)
      setTags(tagRes)
    } finally {
      setLoading(false)
    }
  }, [getBranches, getLog, getStatus, getTags, sessionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // Inspect commit details when a tree node is clicked
  const handleSelectCommit = useCallback(async (hash: string) => {
    if (selectedCommitHash === hash) {
      setSelectedCommitHash(null)
      setCommitDetail(null)
      return
    }
    setSelectedCommitHash(hash)
    try {
      const details = await getCommitDetails(sessionId, hash)
      setCommitDetail(details ?? null)
    } catch {
      setCommitDetail(null)
    }
  }, [getCommitDetails, selectedCommitHash, sessionId])

  // Inspect file diff
  const handleViewDiff = useCallback(async (path: string, staged: boolean, commitHash?: string) => {
    try {
      const res = await getDiff(sessionId, {
        filePath: path,
        staged,
        ...commitHash !== undefined ? { commit: commitHash } : {},
      })
      setSelectedFileDiff({
        path,
        staged,
        diff: res.rawDiff,
      })
      if (!commitHash) {
        scheduleTimer(() => {
          diffDrawerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        }, 40)
      }
    } catch {
      setSelectedFileDiff(null)
      showToast('获取代码差异失败', 'error')
    }
  }, [getDiff, sessionId, showToast])

  // Stage / Unstage / Discard
  const handleStage = useCallback(async (paths: string[] | 'all') => {
    await stage(sessionId, paths)
    await refresh()
  }, [refresh, sessionId, stage])

  const handleUnstage = useCallback(async (paths: string[] | 'all') => {
    await unstage(sessionId, paths)
    await refresh()
  }, [refresh, sessionId, unstage])

  const handleDiscard = useCallback(async (paths: string[]) => {
    setConfirmDiscardPath(null)
    const res = await discard(sessionId, paths)
    if (!res.success && res.message) {
      showToast(res.message, 'error')
    } else {
      showToast('已放弃更改', 'info')
    }
    await refresh()
  }, [discard, refresh, sessionId, showToast])

  // Update fluid tab indicator pill geometry
  useEffect(() => {
    let targetEl: HTMLButtonElement | null = null
    if (activeTab === 'changes') targetEl = tabChangesRef.current
    else if (activeTab === 'tree') targetEl = tabTreeRef.current
    else if (activeTab === 'branches') targetEl = tabBranchesRef.current
    else if (activeTab === 'tags') targetEl = tabTagsRef.current

    if (targetEl) {
      setIndicatorStyle({
        left: targetEl.offsetLeft,
        width: targetEl.offsetWidth,
        opacity: 1,
      })
    }
  }, [activeTab, commits.length, status?.totalChanges, tags.length])

  // Conventional Commits chip insertion helper
  const handleInsertPrefix = useCallback((prefix: string) => {
    setCommitMessage(prev => {
      const match = prev.match(/^[a-z]+(\([a-z0-9_-]+\))?:\s*/i)
      if (match) {
        return prefix + prev.slice(match[0].length)
      }
      return prefix + prev
    })
  }, [])

  // Commit with morphing state feedback
  const handleCommit = useCallback(async (andPush = false) => {
    const trimmed = commitMessage.trim()
    if (!trimmed) {
      showToast(t('commit.emptyWarning'), 'error')
      return
    }

    setCommitState('committing')
    setCommitting(true)
    try {
      const res = await commit(sessionId, trimmed)
      if (res.success) {
        setCommitState('success')
        setCommitMessage('')
        if (andPush) {
          const pushRes = await push(sessionId)
          if (!pushRes.success) {
            showToast(pushRes.message || '提交成功，但推送失败', 'error')
          } else {
            showToast('提交并推送成功', 'success')
          }
        } else {
          showToast(t('commit.success'), 'success')
        }
        await refresh()
        scheduleTimer(() => {
          setCommitState('idle')
        }, 1200)
      } else {
        setCommitState('idle')
        showToast(res.message || '提交失败', 'error')
      }
    } catch {
      setCommitState('idle')
      showToast('提交请求异常', 'error')
    } finally {
      setCommitting(false)
    }
  }, [commit, commitMessage, push, refresh, sessionId, showToast, t])

  const handleCommitKeyDown = useCallback((e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault()
      void handleCommit(false)
    }
  }, [handleCommit])

  // Remote sync actions with independent feedback
  const handleRemoteAction = useCallback(async (kind: 'fetch' | 'pull' | 'push') => {
    if (remoteBusy) return
    setRemoteBusy(kind)
    try {
      const fn = kind === 'fetch' ? fetchGit : kind === 'pull' ? pull : push
      const res = await fn(sessionId)
      if (res.success) {
        showToast(
          kind === 'fetch' ? 'Fetch 完成' : kind === 'pull' ? 'Pull 完成' : 'Push 完成',
          'success',
        )
        await refresh()
      } else {
        showToast(res.message || `${kind} 失败`, 'error')
      }
    } catch {
      showToast(`${kind} 请求异常`, 'error')
    } finally {
      setRemoteBusy(null)
    }
  }, [fetchGit, pull, push, refresh, remoteBusy, sessionId, showToast])

  // Branch Switch
  const handleCheckoutBranch = useCallback(async (bName: string, create = false) => {
    const res = await checkout(sessionId, bName, create)
    if (res.success) {
      setCreatingBranch(false)
      setNewBranchName('')
      showToast(`已切换到 ${bName}`, 'success')
      await refresh()
    } else {
      showToast(res.message || '检出失败', 'error')
    }
  }, [checkout, refresh, sessionId, showToast])


  // Locate commit in DAG tree and pulse glow
  const handleLocateCommit = useCallback(async (commitHash: string, tagName?: string) => {
    setActiveTab('tree')
    let found = commits.find(c => c.hash.startsWith(commitHash) || commitHash.startsWith(c.hash))
    if (!found) {
      try {
        const deepLogs = await getLog(sessionId, 200)
        setCommits(deepLogs)
        found = deepLogs.find(c => c.hash.startsWith(commitHash) || commitHash.startsWith(c.hash))
      } catch {
        // Continue with current list
      }
    }

    if (found) {
      setSelectedCommitHash(found.hash)
      setHighlightedCommitHash(found.hash)
      if (tagName) {
        setLocatedNotice(t('tag.locatedNotice', { name: tagName }))
        scheduleTimer(() => { setLocatedNotice(null) }, 3000)
      }
      void handleSelectCommit(found.hash)
      scheduleTimer(() => {
        const el = document.getElementById(`git-commit-${found.hash}`)
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }, 50)
      scheduleTimer(() => {
        setHighlightedCommitHash(null)
      }, 3500)
    }
  }, [commits, getLog, handleSelectCommit, sessionId, t])

  // Create Tag
  const handleCreateTag = useCallback(async () => {
    const name = newTagName.trim()
    if (!name) {
      showToast('请输入标签名称', 'error')
      return
    }
    const targetCommit = newTagCommit.trim() || undefined
    const message = newTagMessage.trim() || undefined
    const res = await createTag(sessionId, name, targetCommit, message)
    if (res.success) {
      setCreatingTag(false)
      setNewTagName('')
      setNewTagCommit('')
      setNewTagMessage('')
      showToast(`已创建标签 ${name}`, 'success')
      await refresh()
    } else {
      showToast(res.message || '创建标签失败', 'error')
    }
  }, [createTag, newTagCommit, newTagMessage, newTagName, refresh, sessionId, showToast])

  // Delete Tag
  const handleDeleteTag = useCallback(async (tagName: string) => {
    setConfirmDeleteTag(null)
    const res = await deleteTag(sessionId, tagName)
    if (res.success) {
      showToast(`已删除标签 ${tagName}`, 'info')
      await refresh()
    } else {
      showToast(res.message || '删除标签失败', 'error')
    }
  }, [deleteTag, refresh, sessionId, showToast])

  // Filtered branches for branch tab
  const filteredLocalBranches = useMemo(() => {
    if (!branches?.local) return []
    const q = branchFilter.trim().toLowerCase()
    return q ? branches.local.filter(b => b.name.toLowerCase().includes(q)) : branches.local
  }, [branches?.local, branchFilter])

  const filteredRemoteBranches = useMemo(() => {
    if (!branches?.remote) return []
    const q = branchFilter.trim().toLowerCase()
    return q ? branches.remote.filter(b => b.name.toLowerCase().includes(q)) : branches.remote
  }, [branches?.remote, branchFilter])

  // Filtered tags for tags tab
  const filteredTags = useMemo(() => {
    const q = tagFilter.trim().toLowerCase()
    if (!q) return tags
    return tags.filter(item =>
      item.name.toLowerCase().includes(q)
      || item.shortHash.toLowerCase().includes(q)
      || item.commitHash.toLowerCase().includes(q)
      || item.message.toLowerCase().includes(q)
      || item.author.toLowerCase().includes(q),
    )
  }, [tags, tagFilter])

  // Filtered commits for tree tab
  const filteredCommits = useMemo(() => {
    let list = commits
    if (filterMode === 'mainline') {
      list = list.filter(c => (c.lane ?? 0) === 0)
    }
    const q = treeSearch.trim().toLowerCase()
    if (q) {
      list = list.filter(c =>
        c.subject.toLowerCase().includes(q)
        || c.hash.toLowerCase().includes(q)
        || c.shortHash.toLowerCase().includes(q)
        || c.author.toLowerCase().includes(q)
        || (c.refs && c.refs.some(r => r.toLowerCase().includes(q))),
      )
    }
    return list
  }, [commits, filterMode, treeSearch])

  // Load more commits
  const handleLoadMore = useCallback(async () => {
    setLoading(true)
    try {
      const nextCount = commits.length + 50
      const more = await getLog(sessionId, nextCount)
      setCommits(more)
    } finally {
      setLoading(false)
    }
  }, [commits.length, getLog, sessionId])

  // Dynamic graph column width and DAG topology model
  const dagGraph = useMemo(() => computeDagGraph(filteredCommits), [filteredCommits])
  const graphColWidth = dagGraph.graphWidth

  if (!status || !status.isRepo) {
    return (
      <div className={css.root}>
        <div className={css.emptyState}>
          <svg viewBox="0 0 16 16" fill="currentColor">
            <path d="M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75a.75.75 0 0 1 .75.75v12.5a.75.75 0 0 1-.75.75h-2.5a.75.75 0 0 1 0-1.5h1.75v-2h-8a1 1 0 0 0-.714 1.7.75.75 0 1 1-1.072 1.05A2.495 2.495 0 0 1 2 11.5v-9zm10.5-1h-8a1 1 0 0 0-1 1v6.708A2.486 2.486 0 0 1 4.5 9h8V1.5z" />
          </svg>
          <div>{t('status.notRepo')}</div>
        </div>
      </div>
    )
  }

  const stagedCount = status.staged.length
  const unstagedCount = status.unstaged.length
  const untrackedCount = status.untracked.length
  const totalChanges = status.totalChanges
  const changesQuery = changesFilter.trim().toLowerCase()
  const filteredStaged = changesQuery ? status.staged.filter(f => f.path.toLowerCase().includes(changesQuery)) : status.staged
  const filteredUnstaged = changesQuery ? status.unstaged.filter(f => f.path.toLowerCase().includes(changesQuery)) : status.unstaged
  const filteredUntracked = changesQuery ? status.untracked.filter(f => f.path.toLowerCase().includes(changesQuery)) : status.untracked

  return (
    <div className={css.root}>
      {/* 1. Header Banner */}
      <div className={css.header}>
        <div className={css.branchInfo}>
          <span
            className={css.branchBadge}
            title={`当前分支: ${status.branch} (点击管理分支)`}
            onClick={() => { setActiveTab('branches') }}
          >
            <svg className={css.branchIcon} width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
              <path d="M11.75 2.5a1.75 1.75 0 1 0-2.45 1.606V6.5a1.5 1.5 0 0 1-1.5 1.5H5.8A2.75 2.75 0 0 0 3.5 6.25V4.106a1.75 1.75 0 1 0-1.5 0v7.788a1.75 1.75 0 1 0 1.5 0V8.25A1.25 1.25 0 0 1 4.75 7h3a3 3 0 0 0 3-3V4.106a1.75 1.75 0 0 0 1-1.606z" />
            </svg>
            {status.branch || 'HEAD'}
          </span>
          {(status.ahead > 0 || status.behind > 0) && (
            <div className={css.statusAheadBehind}>
              {status.ahead > 0 && <span className={css.aheadText}>↑{status.ahead}</span>}
              {status.behind > 0 && <span className={css.behindText}>↓{status.behind}</span>}
            </div>
          )}
        </div>

        <div className={css.headerActions}>
          <button
            type="button"
            className={`${css.iconButton} ${remoteBusy === 'fetch' ? css.spinning : ''}`}
            title={t('actions.fetch')}
            disabled={remoteBusy !== null}
            onClick={() => { void handleRemoteAction('fetch') }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
              <path d="M1.75 3a.75.75 0 0 0 0 1.5h8.5a3.25 3.25 0 0 1 3.25 3.25v2.44l1.72-1.72a.75.75 0 1 1 1.06 1.06l-3 3a.75.75 0 0 1-1.06 0l-3-3a.75.75 0 1 1 1.06-1.06l1.72 1.72V7.75A1.75 1.75 0 0 0 10.25 6H1.75a.75.75 0 0 0 0-1.5z" />
            </svg>
          </button>
          <button
            type="button"
            className={`${css.iconButton} ${remoteBusy === 'pull' ? css.spinning : ''}`}
            title="拉取 (Pull)"
            disabled={remoteBusy !== null}
            onClick={() => { void handleRemoteAction('pull') }}
          >

            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
              <path d="M13.03 8.22a.75.75 0 0 1 0 1.06l-4.5 4.5a.75.75 0 0 1-1.06 0l-4.5-4.5a.75.75 0 0 1 1.06-1.06L7.5 11.69V2.75a.75.75 0 0 1 1.5 0v8.94l3.47-3.47a.75.75 0 0 1 1.06 0z" />
            </svg>
          </button>
          <button
            type="button"
            className={`${css.iconButton} ${remoteBusy === 'push' ? css.spinning : ''}`}
            title="推送 (Push)"
            disabled={remoteBusy !== null}
            onClick={() => { void handleRemoteAction('push') }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
              <path d="M2.97 7.78a.75.75 0 0 1 0-1.06l4.5-4.5a.75.75 0 0 1 1.06 0l4.5 4.5a.75.75 0 1 1-1.06 1.06L8.5 4.31v8.94a.75.75 0 0 1-1.5 0V4.31L3.53 7.78a.75.75 0 0 1-1.06 0z" />
            </svg>
          </button>
          <button
            type="button"
            className={`${css.iconButton} ${loading ? css.spinning : ''}`}
            title="刷新"
            onClick={() => { void refresh() }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
              <path d="M1.705 8.005a.75.75 0 0 1 .834.656 5.5 5.5 0 0 0 9.592 2.97l-1.204-1.204a.25.25 0 0 1 .177-.427h3.646a.25.25 0 0 1 .25.25v3.646a.25.25 0 0 1-.427.177l-1.38-1.38A7.002 7.002 0 0 1 1.05 8.84a.75.75 0 0 1 .655-.835zm12.59-1.01a.75.75 0 0 1-.834-.656 5.5 5.5 0 0 0-9.592-2.97l1.204 1.204a.25.25 0 0 1-.177.427H1.25a.25.25 0 0 1-.25-.25V1.104a.25.25 0 0 1 .427-.177l1.38 1.38A7.002 7.002 0 0 1 14.95 7.16a.75.75 0 0 1-.655.835z" />
            </svg>
          </button>
        </div>
      </div>

      {/* 2. Tabs Bar with Fluid Segmented Indicator */}
      <div className={css.tabs}>
        <div
          className={css.tabIndicator}
          style={{
            left: `${indicatorStyle.left}px`,
            width: `${indicatorStyle.width}px`,
            opacity: indicatorStyle.opacity,
          }}
        />
        <button
          ref={tabChangesRef}
          type="button"
          className={`${css.tab} ${activeTab === 'changes' ? css.tabActive : ''}`}
          onClick={() => { setActiveTab('changes') }}
        >
          {t('tabs.changes')}
          {totalChanges > 0 && <span className={css.tabCount}>{totalChanges}</span>}
        </button>
        <button
          ref={tabTreeRef}
          type="button"
          className={`${css.tab} ${activeTab === 'tree' ? css.tabActive : ''}`}
          onClick={() => { setActiveTab('tree') }}
        >
          {t('tabs.tree')}
          <span className={css.tabCount}>{commits.length}</span>
        </button>
        <button
          ref={tabBranchesRef}
          type="button"
          className={`${css.tab} ${activeTab === 'branches' ? css.tabActive : ''}`}
          onClick={() => { setActiveTab('branches') }}
        >
          {t('tabs.branches')}
        </button>
        <button
          ref={tabTagsRef}
          type="button"
          className={`${css.tab} ${activeTab === 'tags' ? css.tabActive : ''}`}
          onClick={() => { setActiveTab('tags') }}
        >
          {t('tabs.tags')}
          {tags.length > 0 && <span className={css.tabCount}>{tags.length}</span>}
        </button>
      </div>

      {toast && (
        <div
          className={`${css.toastBar} ${
            toast.kind === 'error' ? css.toastError : toast.kind === 'success' ? css.toastSuccess : css.toastInfo
          }`}
        >
          <span>{toast.message}</span>
        </div>
      )}

      {locatedNotice && (
        <div className={css.locatedToast}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" style={{ flexShrink: 0 }}>
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" fill="none" />
            <circle cx="8" cy="8" r="2" fill="currentColor" />
            <path d="M8 0v3M8 13v3M0 8h3M13 8h3" stroke="currentColor" strokeWidth="1.5" />
          </svg>
          <span>{locatedNotice}</span>
        </div>
      )}

      {/* 3. Main Content Panes */}
      <div className={css.content}>
        {/* TAB 1: Local Changes */}
        {activeTab === 'changes' && (
          <>
            {totalChanges === 0 ? (
              <div className={css.emptyState}>
                <svg viewBox="0 0 16 16" fill="currentColor">
                  <path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0z" />
                </svg>
                <div>{t('status.clean')}</div>
              </div>
            ) : (
              <>
                {(totalChanges > 5 || changesFilter) && (
                  <div className={css.changesFilterBar}>
                    <input
                      type="text"
                      className={css.changesFilterInput}
                      placeholder="筛选变动文件路径..."
                      value={changesFilter}
                      onChange={e => { setChangesFilter(e.target.value) }}
                    />
                    {changesFilter && (
                      <button
                        type="button"
                        className={css.changesFilterClear}
                        onClick={() => { setChangesFilter('') }}
                        title="清空筛选"
                        aria-label="清空筛选"
                      >
                        ×
                      </button>
                    )}
                  </div>
                )}

                {/* 1.1 Staged Changes */}
                {filteredStaged.length > 0 && (
                  <div className={css.section}>
                    <div className={css.sectionHeader}>
                      <div className={css.sectionTitle}>
                        <span className={`${css.statusBadge} ${css.statusA}`}>✓</span>
                        <span>{t('status.staged')} ({filteredStaged.length}{changesQuery ? `/${stagedCount}` : ''})</span>
                      </div>
                      <div className={css.sectionActions}>
                        <button
                          type="button"
                          className={css.actionTextBtn}
                          title={t('actions.unstageAll')}
                          onClick={() => { void handleUnstage('all') }}
                        >
                          全部取消暂存
                        </button>
                      </div>
                    </div>
                    <div className={css.fileList}>
                      {filteredStaged.map(f => {
                        const isSelected = selectedFileDiff?.path === f.path && selectedFileDiff.staged === true
                        return (
                          <div
                            key={`staged-${f.path}`}
                            className={`${css.fileItem} ${isSelected ? css.fileItemSelected : ''}`}
                            onClick={() => { void handleViewDiff(f.path, true) }}
                          >
                            <div className={css.fileLeft}>
                              <span className={`${css.statusBadge} ${css.statusA}`}>
                                {f.status[0]?.toUpperCase() ?? 'M'}
                              </span>
                              <SplitFilePath path={f.path} />
                            </div>
                            <div className={css.fileItemActions}>
                              <button
                                type="button"
                                className={css.fileMiniBtn}
                                title={t('actions.unstage')}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void handleUnstage([f.path])
                                }}
                              >
                                -
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* 1.2 Unstaged Changes */}
                {filteredUnstaged.length > 0 && (
                  <div className={css.section}>
                    <div className={css.sectionHeader}>
                      <div className={css.sectionTitle}>
                        <span className={`${css.statusBadge} ${css.statusM}`}>M</span>
                        <span>{t('status.unstaged')} ({filteredUnstaged.length}{changesQuery ? `/${unstagedCount}` : ''})</span>
                      </div>
                      <div className={css.sectionActions}>
                        <button
                          type="button"
                          className={css.actionTextBtn}
                          title={t('actions.stageAll')}
                          onClick={() => { void handleStage('all') }}
                        >
                          全部暂存
                        </button>
                      </div>
                    </div>
                    <div className={css.fileList}>
                      {filteredUnstaged.map(f => {
                        const isSelected = selectedFileDiff?.path === f.path && selectedFileDiff.staged === false
                        const isConfirmingDiscard = confirmDiscardPath === f.path
                        return (
                          <div
                            key={`unstaged-${f.path}`}
                            className={`${css.fileItem} ${isSelected ? css.fileItemSelected : ''}`}
                            onClick={() => { void handleViewDiff(f.path, false) }}
                          >
                            <div className={css.fileLeft}>
                              <span className={`${css.statusBadge} ${css.statusM}`}>
                                {f.status[0]?.toUpperCase() ?? 'M'}
                              </span>
                              <SplitFilePath path={f.path} />
                            </div>
                            <div className={`${css.fileItemActions} ${isConfirmingDiscard ? css.fileItemActionsVisible : ''}`}>
                              <button
                                type="button"
                                className={css.fileMiniBtn}
                                title={t('actions.stage')}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void handleStage([f.path])
                                }}
                              >
                                +
                              </button>
                              {isConfirmingDiscard ? (
                                <>
                                  <button
                                    type="button"
                                    className={`${css.actionTextBtn} ${css.dangerTextBtn}`}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      void handleDiscard([f.path])
                                    }}
                                  >
                                    {t('common.confirmDiscard')}
                                  </button>
                                  <button
                                    type="button"
                                    className={css.actionTextBtn}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      setConfirmDiscardPath(null)
                                    }}
                                  >
                                    {t('common.cancel')}
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className={css.fileMiniBtn}
                                  title={t('actions.discard')}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setConfirmDiscardPath(f.path)
                                  }}
                                >
                                  ↺
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* 1.3 Untracked Files */}
                {filteredUntracked.length > 0 && (
                  <div className={css.section}>
                    <div className={css.sectionHeader}>
                      <div className={css.sectionTitle}>
                        <span className={`${css.statusBadge} ${css.statusU}`}>?</span>
                        <span>{t('status.untracked')} ({filteredUntracked.length}{changesQuery ? `/${untrackedCount}` : ''})</span>
                      </div>
                    </div>
                    <div className={css.fileList}>
                      {filteredUntracked.map(f => {
                        const isSelected = selectedFileDiff?.path === f.path && selectedFileDiff.staged === false
                        return (
                          <div
                            key={`untracked-${f.path}`}
                            className={`${css.fileItem} ${isSelected ? css.fileItemSelected : ''}`}
                            onClick={() => { void handleViewDiff(f.path, false) }}
                          >
                            <div className={css.fileLeft}>
                              <span className={`${css.statusBadge} ${css.statusU}`}>?</span>
                              <SplitFilePath path={f.path} />
                            </div>
                            <div className={css.fileItemActions}>
                              <button
                                type="button"
                                className={css.fileMiniBtn}
                                title={t('actions.stage')}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void handleStage([f.path])
                                }}
                              >
                                +
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* 1.4 Commit Console (IDEA Style with Conventional Chips & Morphing State) */}
                <div className={css.commitBox}>
                  {/* Conventional Commits Chips Bar */}
                  <div className={css.conventionalChipsRow}>
                    {CONVENTIONAL_CHIPS.map(c => (
                      <span
                        key={c.prefix}
                        className={`${css.conventionalChip} ${c.className}`}
                        title={c.title}
                        onClick={() => { handleInsertPrefix(c.prefix) }}
                      >
                        {c.label}
                      </span>
                    ))}
                  </div>

                  <textarea
                    className={css.commitTextarea}
                    placeholder={t('commit.placeholder')}
                    value={commitMessage}
                    onChange={(e) => { setCommitMessage(e.target.value) }}
                    onKeyDown={handleCommitKeyDown}
                  />
                  <div className={css.commitFooterRow}>
                    <span className={css.commitStagedHint}>
                      {stagedCount > 0
                        ? t('commit.stagedHint', { count: stagedCount })
                        : t('commit.noStagedHint')}
                    </span>
                    <div className={css.commitButtonRow}>
                    <button
                      type="button"
                      className={css.commitPushBtn}
                      disabled={committing || stagedCount === 0 || commitState === 'success'}
                      onClick={() => { void handleCommit(true) }}
                    >
                      {t('actions.commitAndPush')}
                    </button>
                    <button
                      type="button"
                      className={`${css.commitBtn} ${commitState === 'success' ? css.commitBtnSuccess : ''}`}
                      disabled={committing || stagedCount === 0 || commitState === 'success'}
                      onClick={() => { void handleCommit(false) }}
                    >
                      {commitState === 'committing' ? (
                        <>
                          <span className={css.miniSpinner} />
                          <span>提交中...</span>
                        </>
                      ) : commitState === 'success' ? (
                        <>
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor">
                            <path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0z" />
                          </svg>
                          <span>已提交!</span>
                        </>
                      ) : (
                        <>
                          <span>{t('actions.commit')}</span>
                          <span className={css.commitKbdHint}>Ctrl+↵</span>
                        </>
                      )}
                    </button>
                  </div>
                  </div>
                </div>
              </>
            )}

            {/* Active File Diff Inspector Drawer */}
            {selectedFileDiff && (
              <div ref={diffDrawerRef} className={css.diffDrawer}>
                <div className={css.diffDrawerHeader}>
                  <span className={css.diffFilePath} title={selectedFileDiff.path}>
                    <span>📄</span>
                    <SplitFilePath path={selectedFileDiff.path} />
                    <span className={`${css.statusBadge} ${selectedFileDiff.staged ? css.statusA : css.statusM}`} style={{ width: 'auto', padding: '0 4px' }}>
                      {selectedFileDiff.staged ? '已暂存' : '工作区'}
                    </span>
                  </span>
                  <div className={css.diffToolbarActions}>
                    <button
                      type="button"
                      className={css.actionTextBtn}
                      onClick={() => { setDiffWrapLines(w => !w) }}
                    >
                      {diffWrapLines ? t('diff.nowrap') : t('diff.wrap')}
                    </button>
                    <button
                      type="button"
                      className={css.actionTextBtn}
                      onClick={() => { setDiffModalOpen(true) }}
                    >
                      ⤢ {t('diff.expand')}
                    </button>
                    <button
                      type="button"
                      className={css.actionTextBtn}
                      onClick={() => { setSelectedFileDiff(null) }}
                    >
                      ✕
                    </button>
                  </div>
                </div>
                <DiffViewer diffText={selectedFileDiff.diff} wrapLines={diffWrapLines} />
              </div>
            )}
          </>
        )}

        {/* TAB 2: DAG Topology Tree & Log (Workstation Grade) */}
        {activeTab === 'tree' && (
          <div className={css.treeTabWrapper}>
            {/* Top Filter and Mainline Toggle Bar */}
            <div className={css.treeFilterRow}>
              <input
                className={css.treeSearchInput}
                placeholder={t('tree.searchPlaceholder')}
                value={treeSearch}
                onChange={(e) => { setTreeSearch(e.target.value) }}
              />
              <div className={css.mainlineToggleGroup}>
                <button
                  type="button"
                  className={`${css.mainlineToggleBtn} ${filterMode === 'all' ? css.mainlineToggleBtnActive : ''}`}
                  onClick={() => { setFilterMode('all') }}
                >
                  {t('tree.filterAll')}
                </button>
                <button
                  type="button"
                  className={`${css.mainlineToggleBtn} ${filterMode === 'mainline' ? css.mainlineToggleBtnActive : ''}`}
                  onClick={() => { setFilterMode('mainline') }}
                >
                  {t('tree.filterMainline')}
                </button>
              </div>
            </div>

            {/* Main Workstation Layout: Table on left, Details on right */}
            <div
              className={css.workstationLayout}
              style={{ '--git-graph-col-width': `${graphColWidth}px` } as Record<string, string>}
            >
              <div className={css.tablePane}>
                {/* Columnar Grid Table Header */}
                <div className={css.treeTableHeader}>
                  <span className={css.colHeaderTitle}>{t('tree.colGraph')}</span>
                  <span className={css.colHeaderTitle}>{t('tree.colSubject')}</span>
                  <span className={css.colHeaderTitle}>{t('tree.colAuthor')}</span>
                  <span className={css.colHeaderTitle}>{t('tree.colTime')}</span>
                  <span className={css.colHeaderTitle}>{t('tree.colSha')}</span>
                </div>

                {/* Rows List */}
                <div className={css.treeContainer} style={{ position: 'relative' }}>
                  {/* Global Continuous SVG Graph Layer (IntelliJ IDEA Grade) */}
                  <svg
                    className={css.graphOverlaySvg}
                    style={{
                      width: `${graphColWidth}px`,
                      height: `${filteredCommits.length * 28}px`,
                    }}
                  >
                    {/* Continuous Edges (Trunk & Branch Bezier Rails with Hover/Select Accentuation) */}
                    {dagGraph.edges.map(e => {
                      const isHighlighted = (hoveredCommitHash && (hoveredCommitHash.startsWith(e.fromHash) || (e.toHash && hoveredCommitHash.startsWith(e.toHash))))
                        || (selectedCommitHash && (selectedCommitHash.startsWith(e.fromHash) || (e.toHash && selectedCommitHash.startsWith(e.toHash))))
                      const isDimmed = (hoveredCommitHash || selectedCommitHash) && !isHighlighted

                      return (
                        <path
                          key={e.key}
                          d={e.d}
                          stroke={e.color}
                          strokeWidth={isHighlighted ? 3 : 2}
                          opacity={isDimmed ? 0.35 : 1}
                          fill="none"
                          strokeLinecap="round"
                          style={{ transition: 'stroke-width 0.15s ease, opacity 0.15s ease' }}
                        />
                      )
                    })}

                    {/* Nodes (Centered on (x, y)) */}
                    {dagGraph.nodes.map((n) => {
                      const isHighlighted = highlightedCommitHash === n.hash
                      return (
                        <g key={n.hash}>
                          {isHighlighted && (
                            <>
                              <circle
                                cx={n.x}
                                cy={n.y}
                                r={8.5}
                                className={css.locateGlowRing}
                              />
                              <circle
                                cx={n.x}
                                cy={n.y}
                                r={5}
                                className={css.locateWaveRingOuter}
                              />
                            </>
                          )}

                          {n.hasTag && (
                            <circle
                              cx={n.x}
                              cy={n.y}
                              r={6.5}
                              stroke="#f0883e"
                              strokeWidth={1.5}
                              fill="none"
                              opacity={0.9}
                            />
                          )}

                          {n.isHead && !n.hasTag && (
                            <circle
                              cx={n.x}
                              cy={n.y}
                              r={6.5}
                              stroke={n.color}
                              strokeWidth={1.5}
                              fill="none"
                              opacity={0.8}
                            />
                          )}

                          <circle
                            cx={n.x}
                            cy={n.y}
                            r={4}
                            fill={n.color}
                          />
                        </g>
                      )
                    })}
                  </svg>

                  {filteredCommits.map((c) => {
                    const isSelected = selectedCommitHash === c.hash
                    const isHighlighted = highlightedCommitHash === c.hash
                    const parsed = parseConventionalCommit(c.subject)
                    const avatar = getAuthorAvatar(c.author)

                    return (
                      <div
                        key={c.hash}
                        id={`git-commit-${c.hash}`}
                        className={[
                          css.treeRowGrid,
                          isSelected ? css.treeRowGridSelected : '',
                          isHighlighted ? css.treeRowHighlighted : '',
                        ].filter(Boolean).join(' ')}
                        onClick={() => { void handleSelectCommit(c.hash) }}
                        onMouseEnter={() => { setHoveredCommitHash(c.hash) }}
                        onMouseLeave={() => { setHoveredCommitHash(null) }}
                      >
                        {/* Col 1: Empty Graph Column Spacer */}
                        <div style={{ width: `${graphColWidth}px`, height: 28, flexShrink: 0 }} />

                        {/* Col 2: Subject & Ref Badges & Conventional Commits */}
                        <div className={css.subjectCol}>
                          {c.refs && c.refs.slice(0, 2).map((ref, idx) => {
                            let refClass = css.refBranch
                            const isTag = ref.startsWith('tag: ')
                            const refText = isTag ? ref.slice(5) : ref
                            if (isTag) {
                              refClass = css.refTag
                            } else if (ref.includes('HEAD')) {
                              refClass = css.refHead
                            } else if (ref.startsWith('origin/')) {
                              refClass = css.refRemote
                            }
                            return (
                              <span key={idx} className={`${css.refBadge} ${refClass}`} title={ref}>
                                {isTag && (
                                  <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" style={{ marginRight: '3px', flexShrink: 0 }}>
                                    <path d="M1 7.775V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.026 5.026a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.752 1.752 0 0 1 1 7.775zm1.5 0c0 .066.026.13.073.177l6.25 6.25a.25.25 0 0 0 .354 0l5.025-5.025a.25.25 0 0 0 0-.354l-6.25-6.25a.25.25 0 0 0-.177-.073H2.75a.25.25 0 0 0-.25.25v5.025zM6 4.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z" />
                                  </svg>
                                )}
                                <span className={css.refBadgeText}>{refText}</span>
                              </span>
                            )
                          })}
                          {c.refs && c.refs.length > 2 && (
                            <span
                              className={`${css.refBadge} ${css.refMoreBadge}`}
                              title={c.refs.join(', ')}
                            >
                              +{c.refs.length - 2}
                            </span>
                          )}
                          {parsed.type && (
                            <span className={`${css.typeBadge} ${getTypeBadgeClass(parsed.type)}`}>
                              {parsed.type}
                            </span>
                          )}
                          <span className={css.treeSubject} title={c.subject}>
                            {parsed.type ? parsed.cleanSubject : c.subject}
                          </span>

                          {/* Hover Actions */}
                          <div className={css.treeRowActions} onClick={(e) => { e.stopPropagation() }}>
                            <button
                              type="button"
                              className={css.treeActionBtn}
                              title="复制完整 SHA"
                              onClick={() => { copyText(c.hash, c.shortHash) }}
                            >
                              SHA
                            </button>
                            <button
                              type="button"
                              className={css.treeActionBtn}
                              title="在此提交新建 Tag"
                              onClick={() => {
                                setNewTagCommit(c.shortHash)
                                setCreatingTag(true)
                                setActiveTab('tags')
                              }}
                            >
                              <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor">
                                <path d="M1 7.775V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.026 5.026a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.752 1.752 0 0 1 1 7.775zm1.5 0c0 .066.026.13.073.177l6.25 6.25a.25.25 0 0 0 .354 0l5.025-5.025a.25.25 0 0 0 0-.354l-6.25-6.25a.25.25 0 0 0-.177-.073H2.75a.25.25 0 0 0-.25.25v5.025zM6 4.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z" />
                              </svg>
                            </button>
                            <button
                              type="button"
                              className={css.treeActionBtn}
                              title="在此提交新建分支"
                              onClick={() => {
                                setCreatingBranch(true)
                                setActiveTab('branches')
                              }}
                            >
                              <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor">
                                <path d="M11.75 2.5a1.75 1.75 0 1 0-2.45 1.606V6.5a1.5 1.5 0 0 1-1.5 1.5H5.8A2.75 2.75 0 0 0 3.5 6.25V4.106a1.75 1.75 0 1 0-1.5 0v7.788a1.75 1.75 0 1 0 1.5 0V8.25A1.25 1.25 0 0 1 4.75 7h3a3 3 0 0 0 3-3V4.106a1.75 1.75 0 0 0 1-1.606z" />
                              </svg>
                            </button>
                          </div>
                        </div>

                        {/* Col 3: Author with avatar initial */}
                        <div className={css.authorCol} title={c.author}>
                          <span className={css.authorAvatar} style={{ background: avatar.color }}>
                            {avatar.initial}
                          </span>
                          <span className={css.authorNameText}>{c.author}</span>
                        </div>

                        {/* Col 4: Time */}
                        <span className={css.timeCol} title={c.date}>
                          {formatRelativeDate(c.date, c.relativeDate)}
                        </span>

                        {/* Col 5: Commit Short Hash */}
                        <span className={css.shaCol} title={c.hash}>
                          {c.shortHash}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* Right Details Panel: Commit Details & Changed Files (Matching Reference Image) */}
              {commitDetail && (
                <div className={css.detailsPane}>
                  <div className={css.detailsHeader}>
                    <span>{t('detail.title')}</span>
                    <button
                      type="button"
                      className={css.iconButton}
                      title="关闭详情"
                      onClick={() => {
                        setSelectedCommitHash(null)
                        setCommitDetail(null)
                      }}
                    >
                      ✕
                    </button>
                  </div>

                  <div className={css.detailsContent}>
                    {/* Commit Subject Title */}
                    <div className={css.detailsSubject}>
                      {commitDetail.commit.subject}
                    </div>

                    {/* Commit Body Description */}
                    {commitDetail.body && (
                      <div className={css.detailsBody}>
                        {commitDetail.body}
                      </div>
                    )}

                    {/* References */}
                    {commitDetail.commit.refs && commitDetail.commit.refs.length > 0 && (
                      <div>
                        <div className={css.detailsSectionTitle}>{t('detail.references')}</div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                          {commitDetail.commit.refs.map((ref, idx) => {
                            let refClass = css.refBranch
                            const isTag = ref.startsWith('tag: ')
                            const refText = isTag ? ref.slice(5) : ref
                            if (isTag) {
                              refClass = css.refTag
                            } else if (ref.includes('HEAD')) {
                              refClass = css.refHead
                            } else if (ref.startsWith('origin/')) {
                              refClass = css.refRemote
                            }
                            return (
                              <span key={idx} className={`${css.refBadge} ${refClass}`}>
                                {isTag && (
                                  <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" style={{ marginRight: '3px', flexShrink: 0 }}>
                                    <path d="M1 7.775V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.026 5.026a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.752 1.752 0 0 1 1 7.775zm1.5 0c0 .066.026.13.073.177l6.25 6.25a.25.25 0 0 0 .354 0l5.025-5.025a.25.25 0 0 0 0-.354l-6.25-6.25a.25.25 0 0 0-.177-.073H2.75a.25.25 0 0 0-.25.25v5.025zM6 4.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z" />
                                  </svg>
                                )}
                                {refText}
                              </span>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {/* Meta Properties Grid */}
                    <div className={css.detailsMetaGrid}>
                      <div className={css.detailsMetaRow}>
                        <span className={css.detailsMetaLabel}>{t('detail.author')}</span>
                        <span className={css.authorCol} style={{ maxWidth: '180px' }}>
                          {(() => {
                            const av = getAuthorAvatar(commitDetail.commit.author)
                            return (
                              <>
                                <span className={css.authorAvatar} style={{ background: av.color }}>
                                  {av.initial}
                                </span>
                                <span className={css.authorNameText}>
                                  {commitDetail.commit.author}
                                </span>
                              </>
                            )
                          })()}
                        </span>
                      </div>
                      <div className={css.detailsMetaRow}>
                        <span className={css.detailsMetaLabel}>{t('detail.date')}</span>
                        <span className={css.detailsMetaVal}>
                          {formatFullDate(commitDetail.commit.date)}
                        </span>
                      </div>
                      <div className={css.detailsMetaRow}>
                        <span className={css.detailsMetaLabel}>Commit SHA</span>
                        <span
                          className={`${css.tagShaPill} ${css.detailShaPill}`}
                          title={`点击复制完整 SHA: ${commitDetail.commit.hash}`}
                          onClick={() => {
                            copyText(commitDetail.commit.hash, commitDetail.commit.shortHash)
                          }}
                        >
                          {commitDetail.commit.hash}
                        </span>
                      </div>
                      {commitDetail.parents && commitDetail.parents.length > 0 && (
                        <div className={css.detailsMetaRow}>
                          <span className={css.detailsMetaLabel}>{t('detail.parent')}</span>
                          <div style={{ display: 'flex', gap: '4px' }}>
                            {commitDetail.parents.map(p => (
                              <span
                                key={p}
                                className={css.detailsParentLink}
                                title={`定位到父提交: ${p}`}
                                onClick={() => { void handleLocateCommit(p) }}
                              >
                                {p.slice(0, 10)}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Changed Files */}
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                        <span style={{ fontSize: '11px', fontWeight: 600 }}>
                          变更文件 ({commitDetail.files.length} 个文件)
                        </span>
                        <span className={css.numstat}>
                          <span className={css.addStat}>+{commitDetail.totalAdditions}</span>
                          <span className={css.delStat}>-{commitDetail.totalDeletions}</span>
                        </span>
                      </div>
                      <div className={css.detailFilesList}>
                        {commitDetail.files.map(f => {
                          const isSelected = selectedFileDiff?.path === f.path
                          return (
                            <div
                              key={f.path}
                              className={`${css.detailFileItem} ${isSelected ? css.fileItemSelected : ''}`}
                              onClick={() => { void handleViewDiff(f.path, false, commitDetail.commit.hash) }}
                            >
                              <div className={css.fileLeft}>
                                <span
                                  className={`${css.statusBadge} ${
                                    f.status === 'added' ? css.statusA : f.status === 'deleted' ? css.statusD : css.statusM
                                  }`}
                                >
                                  {f.status[0]?.toUpperCase() ?? 'M'}
                                </span>
                                <SplitFilePath path={f.path} />
                              </div>
                              <span className={css.numstat}>
                                <span className={css.addStat}>+{f.additions}</span>
                                <span className={css.delStat}>-{f.deletions}</span>
                              </span>
                            </div>
                          )
                        })}
                      </div>
                    </div>

                    {/* Diff Preview if selected file */}
                    {selectedFileDiff && (
                      <div style={{ marginTop: '6px' }}>
                        <div className={css.diffDrawerHeader}>
                          <span className={css.diffFilePath} title={selectedFileDiff.path}>
                            <SplitFilePath path={selectedFileDiff.path} />
                          </span>
                          <div className={css.diffToolbarActions}>
                            <button
                              type="button"
                              className={css.actionTextBtn}
                              onClick={() => { setDiffWrapLines(w => !w) }}
                            >
                              {diffWrapLines ? t('diff.nowrap') : t('diff.wrap')}
                            </button>
                            <button
                              type="button"
                              className={css.actionTextBtn}
                              onClick={() => { setDiffModalOpen(true) }}
                            >
                              ⤢ {t('diff.expand')}
                            </button>
                            <button
                              type="button"
                              className={css.actionTextBtn}
                              onClick={() => { setSelectedFileDiff(null) }}
                            >
                              ✕
                            </button>
                          </div>
                        </div>
                        <DiffViewer diffText={selectedFileDiff.diff} wrapLines={diffWrapLines} />
                      </div>
                    )}

                  </div>

                  {/* Bottom Actions (Pinned to bottom of detailsPane) */}
                  <div className={css.detailsBottomActions}>
                    <button
                      type="button"
                      className={css.actionTextBtn}
                      style={{ flex: 1, padding: '5px' }}
                      onClick={() => {
                        void handleCheckoutBranch(commitDetail.commit.shortHash)
                      }}
                    >
                      {t('detail.checkout')}
                    </button>
                    <button
                      type="button"
                      className={css.commitBtn}
                      style={{ flex: 1, padding: '5px' }}
                      onClick={() => {
                        setNewTagCommit(commitDetail.commit.shortHash)
                        setCreatingTag(true)
                        setActiveTab('tags')
                      }}
                    >
                      {t('detail.createBranchOrTag')}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Bottom Status Footer (Sync Status & Commit Stats) */}
            <div className={css.treeStatusFooter}>
              <div className={css.footerSyncStatus}>
                <span className={css.syncDot} />
                <span>
                  {status.ahead === 0 && status.behind === 0
                    ? t('footer.syncNormal')
                    : status.ahead > 0
                      ? t('footer.ahead', { count: status.ahead })
                      : t('footer.behind', { count: status.behind })}
                </span>
              </div>
              <div className={css.footerStats}>
                <span>
                  {t('footer.showingCount', {
                    count: filteredCommits.length,
                    total: status.totalCommitsCount ?? commits.length,
                  })}
                </span>
                {status.totalCommitsCount && commits.length < status.totalCommitsCount && (
                  <span className={css.loadMoreLink} onClick={() => { void handleLoadMore() }}>
                    {t('footer.loadMore')}
                  </span>
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: Branches */}
        {activeTab === 'branches' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {/* Search and New Branch bar */}
            <div className={css.searchToolbar}>
              <div className={css.searchInputWrapper}>
                <svg className={css.searchIcon} viewBox="0 0 16 16" fill="currentColor">
                  <path d="M11.5 7a4.499 4.499 0 1 1-8.998 0A4.499 4.499 0 0 1 11.5 7zm-.82 4.74a6 6 0 1 0-1.06 1.06l3.04 3.04a.75.75 0 1 0 1.06-1.06l-3.04-3.04z" />
                </svg>
                <input
                  className={css.searchInputField}
                  placeholder={t('branch.filter')}
                  value={branchFilter}
                  onChange={(e) => { setBranchFilter(e.target.value) }}
                />
              </div>
              <button
                type="button"
                className={css.primaryPillBtn}
                onClick={() => { setCreatingBranch(prev => !prev) }}
              >
                + 新建分支
              </button>
            </div>

            {creatingBranch && (
              <div style={{ display: 'flex', gap: '6px' }}>
                <input
                  autoFocus
                  className={css.formInput}
                  style={{ flex: 1 }}
                  placeholder="新分支名称..."
                  value={newBranchName}
                  onChange={(e) => { setNewBranchName(e.target.value) }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      const trimmed = newBranchName.trim()
                      if (trimmed) void handleCheckoutBranch(trimmed, true)
                    }
                  }}
                />
                <button
                  type="button"
                  className={css.commitBtn}
                  onClick={() => {
                    const trimmed = newBranchName.trim()
                    if (trimmed) void handleCheckoutBranch(trimmed, true)
                  }}
                >
                  创建并检出
                </button>
              </div>
            )}

            {/* Local Branches */}
            <div className={css.section}>
              <div className={css.sectionHeader}>
                <span>本地分支 ({filteredLocalBranches.length})</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', padding: '2px 0' }}>
                {filteredLocalBranches.map(b => (
                  <div
                    key={b.name}
                    className={`${css.branchItem} ${b.isCurrent ? css.branchItemActive : ''}`}
                  >
                    <div className={css.branchLeft}>
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" style={{ flexShrink: 0, marginTop: '2px', opacity: b.isCurrent ? 1 : 0.65 }}>
                        <path d="M11.75 2.5a1.75 1.75 0 1 0-2.45 1.606V6.5a1.5 1.5 0 0 1-1.5 1.5H5.8A2.75 2.75 0 0 0 3.5 6.25V4.106a1.75 1.75 0 1 0-1.5 0v7.788a1.75 1.75 0 1 0 1.5 0V8.25A1.25 1.25 0 0 1 4.75 7h3a3 3 0 0 0 3-3V4.106a1.75 1.75 0 0 0 1-1.606z" />
                      </svg>
                      <div className={css.branchInfoStack}>
                        <span className={css.branchNameText} style={{ fontWeight: b.isCurrent ? 600 : 400 }} title={b.name}>
                          {b.name}
                        </span>
                        {(b.upstream || (b.ahead ?? 0) > 0 || (b.behind ?? 0) > 0) && (
                          <div className={css.branchMetaLine}>
                            {b.upstream && (
                              <span className={css.branchUpstreamText} title={`上游: ${b.upstream}`}>
                                → {b.upstream}
                              </span>
                            )}
                            {((b.ahead ?? 0) > 0 || (b.behind ?? 0) > 0) && (
                              <span className={css.statusAheadBehind}>
                                {(b.ahead ?? 0) > 0 && <span className={css.aheadText}>↑{b.ahead}</span>}
                                {(b.behind ?? 0) > 0 && <span className={css.behindText}>↓{b.behind}</span>}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className={css.branchItemActions}>
                      <button
                        type="button"
                        className={css.actionTextBtn}
                        title="复制分支名"
                        onClick={() => { copyText(b.name) }}
                      >
                        复制
                      </button>
                      {b.isCurrent ? (
                        <span className={css.branchCurrentTag}>当前检出</span>
                      ) : (
                        <button
                          type="button"
                          className={css.primaryPillBtnSmall}
                          onClick={() => { void handleCheckoutBranch(b.name) }}
                        >
                          {t('detail.checkout').split(' ')[0]}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Remote Branches */}
            {filteredRemoteBranches.length > 0 && (
              <div className={css.section}>
                <div className={css.sectionHeader}>
                  <span>远程分支 ({filteredRemoteBranches.length})</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', padding: '2px 0' }}>
                  {filteredRemoteBranches.map(b => (
                    <div
                      key={b.name}
                      className={css.branchItem}
                    >
                      <div className={css.fileLeft}>
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" style={{ flexShrink: 0, opacity: 0.6 }}>
                          <path d="M10.25 10a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5a.75.75 0 0 1 .75-.75zm-4.5 0a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5a.75.75 0 0 1 .75-.75zM13.5 6.5A4.496 4.496 0 0 0 9 2.062a4.5 4.5 0 0 0-4.382 3.447A4.002 4.002 0 0 0 1 9.5a4 4 0 0 0 4 4h7a3.5 3.5 0 0 0 1.5-6.67z" />
                        </svg>
                        <span className={css.branchNameText} title={b.name}>{b.name}</span>
                      </div>
                      <div className={css.branchItemActions}>
                        <button
                          type="button"
                          className={css.actionTextBtn}
                          title="复制分支名"
                          onClick={() => { copyText(b.name) }}
                        >
                          复制
                        </button>
                        <button
                          type="button"
                          className={css.primaryPillBtnSmall}
                          onClick={() => { void handleCheckoutBranch(b.name) }}
                        >
                          检出
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 4: Tags (GitHub Releases/Tags Style) */}
        {activeTab === 'tags' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {/* Search and New Tag bar */}
            <div className={css.searchToolbar}>
              <div className={css.searchInputWrapper}>
                <svg className={css.searchIcon} viewBox="0 0 16 16" fill="currentColor">
                  <path d="M11.5 7a4.499 4.499 0 1 1-8.998 0A4.499 4.499 0 0 1 11.5 7zm-.82 4.74a6 6 0 1 0-1.06 1.06l3.04 3.04a.75.75 0 1 0 1.06-1.06l-3.04-3.04z" />
                </svg>
                <input
                  className={css.searchInputField}
                  placeholder={t('tag.filter')}
                  value={tagFilter}
                  onChange={(e) => { setTagFilter(e.target.value) }}
                />
              </div>
              <button
                type="button"
                className={css.primaryPillBtn}
                onClick={() => { setCreatingTag(prev => !prev) }}
              >
                + {t('tag.newPrompt')}
              </button>
            </div>

            {/* Create Tag Form */}
            {creatingTag && (
              <div className={css.tagForm}>
                <div className={css.tagFormTitle}>{t('tag.newPrompt')}</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }}>
                    {t('tag.nameLabel')} *
                  </label>
                  <input
                    autoFocus
                    className={css.formInput}
                    placeholder={t('tag.namePlaceholder')}
                    value={newTagName}
                    onChange={(e) => { setNewTagName(e.target.value) }}
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }}>
                    {t('tag.targetCommitLabel')}
                  </label>
                  <input
                    className={css.formInput}
                    placeholder="例如 687f282 或留空为 HEAD"
                    value={newTagCommit}
                    onChange={(e) => { setNewTagCommit(e.target.value) }}
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }}>
                    {t('tag.messageLabel')}
                  </label>
                  <input
                    className={css.formInput}
                    placeholder={t('tag.messagePrompt')}
                    value={newTagMessage}
                    onChange={(e) => { setNewTagMessage(e.target.value) }}
                  />
                </div>
                <div className={css.tagFormActions}>
                  <button
                    type="button"
                    className={css.actionTextBtn}
                    onClick={() => { setCreatingTag(false) }}
                  >
                    {t('tag.cancelBtn')}
                  </button>
                  <button
                    type="button"
                    className={css.commitBtn}
                    onClick={() => { void handleCreateTag() }}
                  >
                    {t('tag.createBtn')}
                  </button>
                </div>
              </div>
            )}

            {/* Tags Cards List */}
            {filteredTags.length === 0 ? (
              <div className={css.emptyState}>
                <svg viewBox="0 0 16 16" fill="currentColor">
                  <path d="M1 7.775V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.026 5.026a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.752 1.752 0 0 1 1 7.775zm1.5 0c0 .066.026.13.073.177l6.25 6.25a.25.25 0 0 0 .354 0l5.025-5.025a.25.25 0 0 0 0-.354l-6.25-6.25a.25.25 0 0 0-.177-.073H2.75a.25.25 0 0 0-.25.25v5.025zM6 4.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z" />
                </svg>
                <div>{t('tag.empty')}</div>
              </div>
            ) : (
              <div className={css.tagList}>
                {filteredTags.map(tag => {
                  const avatar = getAuthorAvatar(tag.author)
                  const parsedMsg = tag.message ? parseConventionalCommit(tag.message) : undefined
                  const isConfirmingDelete = confirmDeleteTag === tag.name
                  const isMsgExpanded = Boolean(expandedTagMessages[tag.name])
                  const hasLongMsg = Boolean(tag.message && (tag.message.includes('\n') || tag.message.length > 60))

                  return (
                    <div key={tag.name} className={css.tagCard}>
                      {/* Row 1: Tag Name, SHA, Annotated Badge & Author / Actions on Right */}
                      <div className={css.tagCardHeader}>
                        <div className={css.tagTitleRow}>
                          <svg className={css.tagIcon} viewBox="0 0 16 16" fill="currentColor">
                            <path d="M1 7.775V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.026 5.026a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.752 1.752 0 0 1 1 7.775zm1.5 0c0 .066.026.13.073.177l6.25 6.25a.25.25 0 0 0 .354 0l5.025-5.025a.25.25 0 0 0 0-.354l-6.25-6.25a.25.25 0 0 0-.177-.073H2.75a.25.25 0 0 0-.25.25v5.025zM6 4.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z" />
                          </svg>
                          <span
                            className={css.tagName}
                            title={`${tag.name} (点击在图谱中定位)`}
                            onClick={() => { void handleLocateCommit(tag.commitHash, tag.name) }}
                          >
                            {tag.name}
                          </span>
                          <span
                            className={css.tagShaPill}
                            title={`Commit: ${tag.commitHash} (点击在图谱中定位)`}
                            onClick={() => { void handleLocateCommit(tag.commitHash, tag.name) }}
                          >
                            {tag.shortHash}
                          </span>
                          {tag.isAnnotated && (
                            <span className={css.tagAnnotatedBadge}>{t('tag.annotated')}</span>
                          )}
                        </div>

                        <div className={css.tagRightHeader}>
                          {tag.author && (
                            <div className={css.tagAuthorSnippet} title={tag.author}>
                              <span className={css.authorAvatar} style={{ background: avatar.color }}>
                                {avatar.initial}
                              </span>
                              <span>{tag.author}</span>
                            </div>
                          )}
                          {tag.relativeDate && (
                            <>
                              <span className={css.tagDotSeparator}>·</span>
                              <span className={css.tagDateSnippet} title={tag.date}>
                                {formatRelativeDate(tag.date, tag.relativeDate)}
                              </span>
                            </>
                          )}
                          <div className={css.tagActions}>
                            <button
                              type="button"
                              className={`${css.tagActionIconBtn} ${css.tagActionLocate}`}
                              title={t('tag.locateBtn')}
                              onClick={() => { void handleLocateCommit(tag.commitHash, tag.name) }}
                            >
                              <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor">
                                <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" fill="none" />
                                <circle cx="8" cy="8" r="2" fill="currentColor" />
                                <path d="M8 0v3M8 13v3M0 8h3M13 8h3" stroke="currentColor" strokeWidth="1.5" />
                              </svg>
                            </button>
                            <button
                              type="button"
                              className={css.tagActionIconBtn}
                              title={t('tag.copyName')}
                              onClick={() => { copyText(tag.name) }}
                            >
                              <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                                <path d="M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 0 1 0 1.5h-1.5a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-1.5a.75.75 0 0 1 1.5 0v1.5A1.75 1.75 0 0 1 9.25 16h-7.5A1.75 1.75 0 0 1 0 14.25v-7.5z" />
                                <path d="M5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0 1 14.25 11h-7.5A1.75 1.75 0 0 1 5 9.25v-7.5zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25h-7.5z" />
                              </svg>
                            </button>
                            {isConfirmingDelete ? (
                              <>
                                <button
                                  type="button"
                                  className={`${css.actionTextBtn} ${css.dangerTextBtn}`}
                                  onClick={() => { void handleDeleteTag(tag.name) }}
                                >
                                  {t('common.confirm')}
                                </button>
                                <button
                                  type="button"
                                  className={css.actionTextBtn}
                                  onClick={() => { setConfirmDeleteTag(null) }}
                                >
                                  {t('common.cancel')}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className={`${css.tagActionIconBtn} ${css.tagActionDelete}`}
                                title={t('tag.deleteBtn')}
                                onClick={() => { setConfirmDeleteTag(tag.name) }}
                              >
                                <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                                  <path d="M11 1.75V3h3.25a.75.75 0 0 1 0 1.5h-.878l-.78 10.138A1.75 1.75 0 0 1 10.846 16H5.154a1.75 1.75 0 0 1-1.746-1.612L2.628 4.5H1.75a.75.75 0 0 1 0-1.5H5V1.75C5 .784 5.784 0 6.75 0h2.5C10.216 0 11 .784 11 1.75zM6.5 1.5a.25.25 0 0 0-.25.25V3h3.5V1.75a.25.25 0 0 0-.25-.25h-3zM4.133 4.5l.76 9.877a.25.25 0 0 0 .249.23h5.716a.25.25 0 0 0 .249-.23l.76-9.877H4.133z" />
                                </svg>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Row 2: Tag Message with Optional Conventional Badge & Expand Toggle */}
                      {tag.message && (
                        <div className={css.tagMessageRow}>
                          {parsedMsg?.type && (
                            <span className={`${css.typeBadge} ${getTypeBadgeClass(parsedMsg.type)}`}>
                              {parsedMsg.type}
                            </span>
                          )}
                          <span
                            className={`${css.tagMessageText} ${isMsgExpanded ? css.tagMessageTextExpanded : ''}`}
                            title={tag.message}
                          >
                            {parsedMsg?.type ? parsedMsg.cleanSubject : tag.message}
                          </span>
                          {hasLongMsg && (
                            <button
                              type="button"
                              className={css.tagExpandBtn}
                              onClick={() => {
                                setExpandedTagMessages(prev => ({ ...prev, [tag.name]: !prev[tag.name] }))
                              }}
                            >
                              {isMsgExpanded ? t('diff.collapse') : '展开'}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Expanded Diff Modal */}
      {diffModalOpen && selectedFileDiff && (
        <DiffModal
          file={selectedFileDiff}
          wrapLines={diffWrapLines}
          onToggleWrap={() => { setDiffWrapLines(w => !w) }}
          onClose={() => { setDiffModalOpen(false) }}
          t={t}
        />
      )}
    </div>
  )
})
