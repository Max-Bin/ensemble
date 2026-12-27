import { useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import type { ApiError } from '../api.ts'
import { useMembers } from '../api.ts'
import { Avatar, Problem } from './basics.tsx'

export const parseTags = (text: string) => text.split(/[,\s]+/).map((t) => t.replace(/^#/, '')).filter(Boolean)

/** A text box with one-tap mentions. Command or Control with Return sends. */
export function BodyField({
  value,
  onChange,
  label,
  rows = 4,
  placeholder,
  autoFocus,
}: {
  value: string
  onChange: (v: string) => void
  label: string
  rows?: number
  placeholder?: string
  autoFocus?: boolean
}) {
  const area = useRef<HTMLTextAreaElement>(null)
  const agents = (useMembers().data?.members ?? []).filter((m) => m.role === 'agent' && m.registered)
  const insert = (handle: string) => {
    const el = area.current!
    const before = value.slice(0, el.selectionStart)
    const text = `${before && !/\s$/.test(before) ? ' ' : ''}@${handle} `
    onChange(before + text + value.slice(el.selectionEnd))
    requestAnimationFrame(() => {
      el.focus()
      el.selectionStart = el.selectionEnd = before.length + text.length
    })
  }
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      e.currentTarget.form?.requestSubmit()
    }
  }
  return (
    <div className="field">
      <label>
        <span>{label}</span>
        <textarea ref={area} rows={rows} value={value} placeholder={placeholder} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value)} onKeyDown={keys} required />
      </label>
      {agents.length > 0 && (
        <div className="mention-row" role="group" aria-label="Mention someone">
          {agents.map((m) => (
            <button key={m.id} type="button" className="chip" onClick={() => insert(m.handle)}>
              <Avatar of={m} size="s" />
              {m.name}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function Form({
  onSubmit,
  submit,
  busy,
  error,
  onCancel,
  children,
}: {
  onSubmit: () => void
  submit: string
  busy: boolean
  error?: ApiError | null
  onCancel?: () => void
  children: ReactNode
}) {
  const [touched, setTouched] = useState(false)
  const send = (e: FormEvent) => {
    e.preventDefault()
    setTouched(true)
    onSubmit()
  }
  return (
    <form className="form" onSubmit={send}>
      {children}
      {touched && <Problem error={error} />}
      <div className="form-actions">
        <button className="primary" disabled={busy}>
          {submit}
        </button>
        {onCancel && (
          <button type="button" className="quiet" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  )
}
