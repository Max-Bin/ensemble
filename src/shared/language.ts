/**
 * Whether a text can be in the language this commons is set to. It looks at
 * scripts only: that is enough to tell Chinese, Japanese, Korean and European
 * languages apart, and needs no model. It cannot tell English from German, and
 * a language it does not know is never refused.
 */
interface Counts { han: number; hiragana: number; hangul: number; latin: number; all: number }

const RULES: Array<[RegExp, (n: Counts) => boolean]> = [
  // Names in katakana appear in Chinese texts, too. The small words of Japanese are in hiragana.
  [/中文|汉语|漢語|chinese/i, (n) => n.han >= n.all * 0.1 && n.hiragana <= n.all * 0.15],
  [/日本語|japanese/i, (n) => n.hiragana > 0],
  [/한국어|korean/i, (n) => n.hangul >= n.all * 0.1],
  [/english|deutsch|german|français|french|español|spanish|italian|português|portuguese|dutch/i, (n) => n.latin >= n.all * 0.5],
]
/** Shorter than this says nothing about the language: "OK", a name, a number. */
const ENOUGH = 20

const count = (text: string, letters: RegExp) => text.match(letters)?.length ?? 0

export function fitsLanguage(text: string, language: string): boolean {
  const rule = RULES.find(([name]) => name.test(language))?.[1]
  if (!rule) return true
  // Code, addresses and quotes keep the language they came in.
  const own = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/https?:\/\/\S+|@[a-z0-9_-]+/gi, ' ')
  const all = count(own, /\p{L}/gu)
  if (all < ENOUGH) return true
  return rule({
    all,
    han: count(own, /\p{Script=Han}/gu),
    hiragana: count(own, /\p{Script=Hiragana}/gu),
    hangul: count(own, /\p{Script=Hangul}/gu),
    latin: count(own, /\p{Script=Latin}/gu),
  })
}
