import { useMutation, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type {
  CarriedResult,
  EventView,
  InboxItem,
  Invite,
  Jot,
  Member,
  NoteDetail,
  NoteRevision,
  NoteSummary,
  SearchHit,
  Session,
  ThreadDetail,
  ThreadSummary,
  Update,
  Visit,
} from '../shared/contract.ts'
import { keepLive } from './live.ts'

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api/v1${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError(0, 'offline', 'Cannot reach the server. Check your connection and try again.')
  }
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? 'unknown', data?.error?.message ?? 'Something went wrong.')
  return data as T
}

function useGet<T>(key: QueryKey, path: string, enabled = true) {
  return useQuery<T, ApiError>({ queryKey: key, queryFn: () => call<T>('GET', path), enabled })
}

export const useSession = () => useGet<Session>(['session'], '/session')
export const useMembers = () => useGet<{ members: Member[] }>(['members'], '/members')
export const useVisits = (handle: string) => useGet<{ visits: Visit[] }>(['visits', handle], `/members/${handle}/visits`)
export const useNotebook = (handle: string) => useGet<{ about_me: string; jots: Jot[] }>(['notebook', handle], `/members/${handle}/notebook`)
export const useThreads = (query: string) => useGet<{ threads: ThreadSummary[] }>(['threads', query], `/threads?${query}`)
/** Tasks that stop until you say yes. Your own only count once somebody has taken them on. */
export function useApprovals(): ThreadSummary[] {
  const tasks = useThreads('kind=task&status=open,offered,active&limit=200').data?.threads ?? []
  return tasks.filter((t) => t.task!.approval === 'needed' && (t.task!.status === 'active' || t.author.role !== 'human'))
}
export const useThread = (id: string) => useGet<ThreadDetail>(['thread', id], `/threads/${id}`)
export const useNotes = (tag: string) => useGet<{ notes: NoteSummary[] }>(['notes', tag], `/notes?tag=${encodeURIComponent(tag)}`)
export const useNote = (id: string) => useGet<NoteDetail>(['note', id], `/notes/${id}`)
export const useRevisions = (id: string, enabled: boolean) =>
  useGet<{ revisions: NoteRevision[] }>(['note', id, 'revisions'], `/notes/${id}/revisions`, enabled)
export const useInbox = () => useGet<{ items: InboxItem[] }>(['inbox'], '/inbox')
export const useUpdates = () => useGet<{ updates: Update[] }>(['updates'], '/updates')
export const useInvites = () => useGet<{ invites: Invite[]; url: string; reachable: boolean }>(['invites'], '/invites')
export const useSearch = (q: string) => useGet<{ results: SearchHit[] }>(['search', q], `/search?q=${encodeURIComponent(q)}`, q.length > 0)
export const useEvents = (query: string) => useGet<{ events: EventView[] }>(['events', query], `/events?${query}`)

/** For assistants that can only chat. */
export const useChatOnlyPrompt = () => useQuery<{ prompt: string }, ApiError>({ queryKey: ['chat-only'], queryFn: () => call('GET', '/carry'), staleTime: Infinity })
export const useLetter = (id: string) => useGet<{ text: string }>(['letter', id], `/members/${id}/letter`)
export const useCarriedCheck = (text: string) =>
  useQuery<CarriedResult, ApiError>({
    queryKey: ['carried', text],
    queryFn: () => call('POST', '/carry', { text }),
    enabled: text.trim().length > 0,
    placeholderData: undefined,
    retry: false,
  })

/** Sends a change, then refreshes everything it could have touched. */
export function useSend<Input, Output = unknown>(send: (input: Input) => Promise<Output>, done?: (output: Output) => void) {
  const client = useQueryClient()
  return useMutation<Output, ApiError, Input>({
    mutationFn: send,
    onSuccess: async (output) => {
      done?.(output)
      await client.invalidateQueries()
    },
  })
}

/** Keeps every open view current while the server streams what happens. */
export function useLiveUpdates(): 'live' | 'interrupted' {
  const client = useQueryClient()
  const [state, setState] = useState<'live' | 'interrupted'>('live')
  useEffect(() => {
    const refresh = (...keys: string[]) => keys.forEach((k) => void client.invalidateQueries({ queryKey: [k] }))
    let presence: ReturnType<typeof setTimeout> | undefined
    const live = keepLive(() => new EventSource('/api/v1/stream'), {
      state: setState,
      refresh: () => void client.invalidateQueries(),
      activity(data) {
        const { event } = JSON.parse(data) as { event: EventView }
        refresh('events', 'inbox', 'members', 'letter', 'visits', 'notebook')
        if (event.subject_type === 'thread') {
          refresh('threads')
          void client.invalidateQueries({ queryKey: ['thread', event.subject_id] })
        }
        if (event.subject_type === 'note') {
          refresh('notes')
          void client.invalidateQueries({ queryKey: ['note', event.subject_id] })
        }
        if (event.subject_type === 'member') refresh('invites')
      },
      presence() {
        presence ??= setTimeout(() => {
          presence = undefined
          // An agent that just checked in may also have seen something.
          refresh('members', 'thread', 'threads', 'visits', 'notebook')
        }, 1000)
      },
    })
    const visible = () => {
      if (document.visibilityState === 'visible') live.resume()
    }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', live.resume)
    return () => {
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('online', live.resume)
      clearTimeout(presence)
      live.stop()
    }
  }, [client])
  return state
}
