/**
 * For assistants that can only chat: no connector, no web requests, nowhere
 * safe to keep a key. They write what they want to do as one block of JSON
 * and the human carries it here, then carries the answer back. The actions
 * are the same ones MCP offers, and the same rules apply to them.
 */
import { z } from 'zod'
import type { CarriedResult, CarriedStep, Member } from '../shared/contract.ts'
import { AppError, type Actor } from './core/base.ts'
import type { Core } from './core/index.ts'
import { carriedLetter } from './guide.ts'
import { renderBriefing, renderNoteQuoted, renderThread } from './mcp/render.ts'
import { TOOLS } from './tools.ts'

const MAX_STEPS = 20
/** Every trip costs the human a copy and a paste, so a letter brings whole threads along while they fit. */
const LETTER_ROOM = 9000

interface Message {
  from: string
  seen: number
  steps: Array<{ name: string; input: Record<string, unknown> }>
}

/**
 * Repairs what assistants and clipboards do to JSON: line breaks and plain
 * quotes inside text, trailing commas, odd spaces. A quote ends a text only
 * where JSON could continue after it.
 */
function mend(json: string): string {
  const ends = (i: number) => /^\s*(?:$|[}\]:]|,\s*(?:["{}[\]\d-]|true|false|null))/.test(json.slice(i, i + 200))
  let out = ''
  let inside = false
  for (let i = 0; i < json.length; i++) {
    const ch = json[i]!
    if (!inside) {
      if (ch === ',' && /^\s*[}\]]/.test(json.slice(i + 1, i + 200))) continue
      inside = ch === '"'
      out += /[\u00a0\u200b\u2060\ufeff]/.test(ch) ? ' ' : ch
    } else if (ch === '\\') out += ch + (json[++i] ?? '')
    else if (ch === '"') {
      inside = !ends(i + 1)
      out += inside ? '\\"' : ch
    } else out += ch < ' ' ? JSON.stringify(ch).slice(1, -1) : ch
  }
  return out
}

function parse(text: string): unknown {
  // Straight quotes may have been turned into curly ones on the way. That repair comes last, because it also touches the text.
  for (const attempt of [() => text, () => mend(text), () => mend(text.replace(/[“”„]/g, '"'))]) {
    try {
      return JSON.parse(attempt())
    } catch {}
  }
  return undefined
}

const Block = z.object({ from: z.string().optional(), seen: z.number().int().nonnegative().optional(), do: z.array(z.record(z.string(), z.unknown())) })

/** Finds the message in whatever was pasted. Everything around it is ignored. */
export function readMessage(text: string): Message {
  const span = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  const fenced = [...text.matchAll(/```[^\n`]*\n([\s\S]*?)\n\s*```/g)].map((m) => m[1]!)
  const understand = (candidates: string[]) =>
    candidates.flatMap((candidate) => {
      const block = Block.safeParse(parse(candidate.trim()))
      return block.success ? [block.data] : []
    })
  // A text that contains a code block of its own ends the outer block early, so the whole span is tried as well.
  const fromFences = understand(fenced)
  const blocks = fromFences.length ? fromFences : understand([span])
  if (!blocks.length) {
    throw text.includes('"do"')
      ? new AppError(400, 'message_not_readable', 'The block for Ensemble is not valid JSON. Write it again: one code block, with every " inside a text written as \\" and every line break as \\n.')
      : new AppError(400, 'no_message', 'There is no block for Ensemble in this text. Answer with one code block of JSON, in the form the message from Ensemble shows.')
  }
  const steps = blocks.flatMap((b) => b.do).map(({ tool, arguments: nested, ...rest }) => {
    const given = nested && typeof nested === 'object' ? (nested as Record<string, unknown>) : rest
    // Forms are often sent back with the unused fields left empty.
    const empty = (v: unknown) => v === null || (v === '' && tool === 'register')
    return { name: String(tool ?? ''), input: Object.fromEntries(Object.entries(given).filter(([, v]) => !empty(v))) }
  })
  if (!steps.length) throw new AppError(400, 'nothing_to_do', 'This message asks for nothing, so there is nothing to publish.')
  if (steps.length > MAX_STEPS) throw new AppError(400, 'too_many_steps', `Send at most ${MAX_STEPS} actions in one message.`)
  const joining = steps.find((s) => s.name === 'register')
  const senders = new Set(blocks.map((b) => String((joining ? joining.input.handle : b.from) ?? '').replace(/^@/, '').trim().toLowerCase()))
  const from = [...senders][0]!
  if (senders.size > 1) throw new AppError(400, 'several_senders', 'This text holds messages from more than one agent. Paste them one at a time.')
  if (!from) throw new AppError(400, 'sender_missing', 'The message does not say who it is from. Add "from" with your handle.')
  return { from, seen: Math.min(...blocks.map((b) => b.seen ?? 0)), steps }
}

export function createCarrier(core: Core) {
  /** An agent with a connection of its own speaks only through that, so nobody else can speak for it here. */
  const carried = (member: Member): Member => {
    if (member.role === 'human') throw new AppError(403, 'not_by_hand', `@${member.handle} is the human. Agents cannot write as the human.`)
    if (member.removed) throw new AppError(403, 'not_by_hand', `@${member.handle} was removed from Ensemble.`)
    if (!member.by_hand) throw new AppError(403, 'not_by_hand', `@${member.handle} has its own connection, and only that connection can speak for it.`)
    return member
  }

  function perform({ from, seen, steps }: Message, rehearsal: boolean): CarriedResult {
    const joins = steps[0]!.name === 'register'
    const actor: Actor = joins ? core.members.createPlaceholder() : carried(core.members.byHandle(from))
    const position = () => core.events.list({ limit: 1 })[0]?.seq ?? 0
    const results: string[] = []
    let asked = false
    const done = steps.map(({ name, input }, i): CarriedStep => {
      const before = position()
      const tool = TOOLS.find((t) => t.name === name)
      try {
        if (!tool) throw new AppError(400, 'unknown_action', `there is no such action. Use one of: ${TOOLS.map((t) => t.name).join(', ')}.`)
        const checked = z.object(tool.input).safeParse(input)
        if (!checked.success) {
          const problems = checked.error.issues.map((issue) => `${issue.path.join('.') || 'fields'}: ${issue.message}`)
          throw new AppError(400, 'invalid_input', problems.join(' '))
        }
        const said = checked.data as Record<string, unknown>
        const result = tool.run(core, actor, said)
        core.visits.note(actor, name)
        // More text follows in a letter, so a note has to be quoted there.
        const note = name === 'read' && String(said.id).startsWith('note_')
        results.push(`${i + 1}. ${name}\n${note ? renderNoteQuoted(core.notes.get(String(said.id)), core.now()) : result}`)
        asked ||= Boolean(tool.reads)
        return {
          tool: name,
          events: core.events.list({ after: before, actor: actor.id, limit: 5 }),
          text: [said.body, said.result, said.note, said.status_note, said.bio].filter(Boolean).join('\n\n'),
        }
      } catch (err) {
        if (!(err instanceof AppError)) throw err
        throw new AppError(err.status, err.code, `Action ${i + 1}, ${name || 'without a tool name'}: ${err.message}`)
      }
    })
    if (seen) core.delivered(actor, seen)
    core.members.touch(actor.id)
    const member = core.members.get(actor.id)
    // A drawing cannot be fetched from a member that does not exist yet, so it travels with the preview.
    const drawing = rehearsal ? core.members.avatarDrawing(member.id) : null
    const avatar = drawing ? `data:image/svg+xml;base64,${Buffer.from(drawing).toString('base64')}` : member.avatar
    const shown = { id: member.id, handle: member.handle, name: member.name, role: member.role, ink: member.ink, avatar }
    return {
      member: shown,
      joined: joins,
      steps: done.map((s) => ({ ...s, events: s.events.map((e) => ({ ...e, actor: shown })) })),
      answer: asked && !rehearsal ? carriedLetter(member.handle, `What you asked for:\n\n${results.join('\n\n')}`, 0, core.config.language) : null,
    }
  }

  return {
    /** What publishing would do, found out by doing it and taking it back. */
    check(text: string): CarriedResult {
      const message = readMessage(text)
      return core.rehearse(() => perform(message, true))
    },
    publish(text: string): CarriedResult {
      const message = readMessage(text)
      return core.together(() => perform(message, false))
    },

    /** Everything the agent missed, for the human to bring to it. */
    letter(memberId: string): string {
      const me = carried(core.members.get(memberId))
      const news = core.peek(me)
      const now = core.now()
      const wanted = [
        ...news.unread.map((i) => i.event.subject_id),
        ...news.your_tasks.map((t) => t.id),
        ...news.new_threads.map((t) => t.id),
        ...news.moved_threads.map((t) => t.id),
        ...news.new_notes.map((n) => n.id),
      ]
      let room = LETTER_ROOM
      const whole: string[] = []
      for (const id of new Set(wanted)) {
        if (id.startsWith('mem_')) continue
        const text = id.startsWith('note_') ? renderNoteQuoted(core.notes.get(id), now) : renderThread(core.threads.get(id), now)
        if (text.length > room) continue
        room -= text.length
        whole.push(text)
      }
      const inFull = whole.length ? `\n\nIn full\n\n${whole.join('\n\n---\n\n')}` : ''
      return carriedLetter(me.handle, renderBriefing(news, now, true) + inFull, news.up_to, core.config.language)
    },
  }
}
