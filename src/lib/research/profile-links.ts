import { foldText, matchName, matchOrganization } from './matching'
import type { SearchResultItem } from './providers'
import type { PersonSubject } from './queries'

export function isLinkedInHost(host: string): boolean {
  return /(^|\.)linkedin\.com\.*$/i.test(host)
}

// Never fetch member pages. Preserve only a normal, direct HTTPS profile
// address, without tracking parameters, redirects, credentials or fragments.
export function linkedInProfileUrl(value: string): string | null {
  try {
    const u = new URL(value)
    if (
      u.protocol !== 'https:' ||
      u.port ||
      u.username ||
      u.password ||
      !/^(?:(?:www|[a-z]{2})\.)?linkedin\.com$/i.test(u.hostname)
    )
      return null
    const slug = decodeURIComponent(u.pathname).match(/^\/in\/([\p{L}\p{N}_-]{2,160})\/?$/u)?.[1]
    return slug ? 'https://www.linkedin.com/in/' + encodeURIComponent(slug.toLowerCase()) : null
  } catch {
    return null
  }
}

export function isProfileLinkOnly(signals: unknown): boolean {
  return (
    !!signals &&
    typeof signals === 'object' &&
    'profileLinkOnly' in signals &&
    signals.profileLinkOnly === true
  )
}

export const emptyProfileHold = { facts: [], observations: [], asOf: null }

// Evaluate only index metadata. The title and the snippet are discarded.
// Never guess the profile address or use an employer match on its own.
export function chooseProfileLink(
  results: SearchResultItem[],
  subject: PersonSubject,
): string | null {
  const name = subject.name.trim()
  if (!subject.organization?.trim() || name.split(/\s+/).length < 2) return null
  const scores = new Map<string, number>()
  for (const result of results) {
    const url = linkedInProfileUrl(result.url)
    if (!url) continue
    const title = typeof result.title === 'string' ? result.title.slice(0, 300) : ''
    const slug = decodeURIComponent(url.split('/').at(-1)!).replace(/[-_]+/g, ' ')
    const onTitle = matchName(name, title)
    const onUrl = matchName(name, slug)
    const match = onTitle ?? onUrl
    if (!match) continue
    const org = matchOrganization(subject.organization, title)
    // Titles like "Alex Example - Other Co" conflict with a name-only
    // match. Only a unique exact slug may stand in for missing metadata.
    const plain = foldText(title)
      .replace(/\s*[-|–—]\s*linkedin\s*$/, '')
      .trim()
    const nameOnly = !plain || plain === 'linkedin' || plain === foldText(name)
    if (org !== 'full' && !(nameOnly && onUrl === 'exact')) continue
    if (match !== 'exact' && !onTitle) continue
    const score = (org === 'full' ? 4 : 0) + (match === 'exact' ? 2 : 1)
    scores.set(url, Math.max(score, scores.get(url) ?? 0))
  }
  const [best, next] = [...scores].sort((a, b) => b[1] - a[1])
  return best && best[1] !== next?.[1] ? best[0] : null
}
