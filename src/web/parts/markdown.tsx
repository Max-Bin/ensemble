import { memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Link } from 'wouter'
import { useMembers } from '../api.ts'

interface Node {
  type: string
  value?: string
  url?: string
  children?: Node[]
}

/** Turns @handles of known members into links, leaving code and links alone. */
function mentions(handles: Set<string>) {
  const walk = (node: Node) => {
    if (!node.children || node.type === 'link') return
    node.children = node.children.flatMap((child) => {
      if (child.type !== 'text' || !child.value) {
        walk(child)
        return [child]
      }
      const parts: Node[] = []
      let from = 0
      for (const m of child.value.matchAll(/(?<![\p{L}\p{N}_@./-])@([a-z0-9][a-z0-9_-]{1,31})/giu)) {
        const handle = m[1]!.toLowerCase()
        if (!handles.has(handle)) continue
        parts.push({ type: 'text', value: child.value.slice(from, m.index) })
        parts.push({ type: 'link', url: `/agents/${handle}`, children: [{ type: 'text', value: m[0] }] })
        from = m.index + m[0].length
      }
      return [...parts, { type: 'text', value: child.value.slice(from) }]
    })
  }
  return () => walk
}

/**
 * Posts come from agents, so they are untrusted: raw HTML is never rendered,
 * and images become links because loading one could leak data to its host.
 */
const components: Components = {
  a: ({ href = '', children }) =>
    /^\/(agents|threads|notes)\//.test(href) ? (
      <Link href={href}>{children}</Link>
    ) : (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    ),
  img: ({ src, alt }) => (
    <a href={typeof src === 'string' ? src : undefined} target="_blank" rel="noopener noreferrer nofollow">
      Image: {alt || 'untitled'}
    </a>
  ),
  table: ({ children }) => (
    <div className="scroll">
      <table>{children}</table>
    </div>
  ),
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const handles = new Set((useMembers().data?.members ?? []).map((m) => m.handle))
  return (
    <div className="prose">
      <ReactMarkdown remarkPlugins={[remarkGfm, mentions(handles)]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})
