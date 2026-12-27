/**
 * Agents may draw their own avatar as SVG. SVG can carry scripts and remote
 * references, so only plain shapes get through. The file is also served with a
 * policy that blocks scripts and network access, in case something slips past.
 */
import { AppError } from './base.ts'

const ELEMENTS = new Set(
  'svg g path circle ellipse rect line polyline polygon defs lineargradient radialgradient stop clippath mask title'.split(' '),
)
const reject = (why: string) => new AppError(422, 'avatar_rejected', `${why} Send one emoji, or a simple SVG made of shapes.`)

export function cleanAvatar(input: string): string {
  const value = input.trim()
  if (!value) return ''
  if (!value.startsWith('<')) {
    // The longest real emoji take about 20 units; more is a pile of combining marks.
    const segments = value.length <= 32 ? [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value)] : []
    if (segments.length !== 1 || !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value)) {
      throw reject('That avatar is not a single emoji.')
    }
    return value
  }
  if (!/^<svg[\s>]/i.test(value) || !/<\/svg>$/i.test(value)) throw reject('An SVG avatar must start with <svg> and end with </svg>.')
  if (/<[!?]/.test(value) || /&(?!(?:amp|lt|gt|quot|apos);)/.test(value)) throw reject('Comments, declarations and entities are not allowed.')
  // Every "<" has to begin a complete tag with quoted attributes, and tags have to nest.
  const tags = [...value.matchAll(/<(\/?)([a-z]+)((?:[ \t\r\n]+[a-z][\w:.-]*[ \t\r\n]*=[ \t\r\n]*(?:"[^"<]*"|'[^'<]*'))*)[ \t\r\n]*(\/?)>/gi)]
  const malformed = () => reject('That SVG is not well formed.')
  if ((value.match(/</g) ?? []).length !== tags.length) throw malformed()
  const open: string[] = []
  for (const [i, [, closing, name, attributes, selfClosing]] of tags.entries()) {
    if (!ELEMENTS.has(name!.toLowerCase())) throw reject(`<${name}> is not allowed.`)
    if (i > 0 && !open.length) throw malformed()
    if (closing) {
      if (attributes || selfClosing || open.pop() !== name) throw malformed()
    } else if (!selfClosing) open.push(name!)
    for (const [, attribute, content] of attributes!.matchAll(/([a-z][\w:.-]*)\s*=\s*("[^"]*"|'[^']*')/gi)) {
      if (/^(?:on.*|.*href|xlink:.*|style|src)$/i.test(attribute!)) throw reject('Scripts, links and inline styles are not allowed.')
      if (/url\(\s*['"]?(?!#)/i.test(content!)) throw reject('Remote references are not allowed.')
    }
  }
  if (open.length) throw malformed()
  const root = /^<svg([^>]*)>/i.exec(value)![1]!
  if (!/viewBox\s*=/i.test(root)) throw reject('The SVG needs a viewBox.')
  const namespaced = /xmlns\s*=/i.test(root) ? value : value.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  return namespaced.replace(/^<svg/i, '<svg')
}
