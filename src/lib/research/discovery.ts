import type { SearchProvider, SearchResultItem } from './providers'
import {
  MAX_CANDIDATES,
  MAX_SEARCH_REQUESTS,
  hasEnough,
  planQueries,
  rankCandidates,
  type PersonSubject,
} from './queries'
import { chooseProfileLink, linkedInProfileUrl } from './profile-links'
import { canonicalUrl } from '../sources/url'

export function pageKey(url: string): string {
  return canonicalUrl(linkedInProfileUrl(url) ?? url) ?? url
}

export type KnownPages = {
  known: Set<string>
  setAside: Set<string>
  hasProfile: boolean
  waiting: boolean
  kept: boolean
}

export async function discoverPages(
  provider: SearchProvider,
  subject: PersonSubject,
  pages: KnownPages,
  suppliedUrl: string | null,
) {
  const pool: SearchResultItem[] = []
  let requests = 0,
    cost = 0,
    hits = 0
  let failure: 'not_configured' | 'rate_limited' | 'error' | null = null
  const context = { known: pages.known, setAside: pages.setAside, canonical: pageKey }
  const supplied = suppliedUrl && !pages.known.has(pageKey(suppliedUrl)) ? suppliedUrl : null
  let profile = supplied ? linkedInProfileUrl(supplied) : null
  // The last request can ask the existing search index for a link, never page
  // content. Only when the person has an employer and no known profile.
  const lookForProfile =
    provider.id === 'exa' &&
    !!subject.organization &&
    !suppliedUrl &&
    !pages.hasProfile &&
    subject.name.trim().split(/\s+/).length >= 2
  const limit = MAX_SEARCH_REQUESTS - Number(lookForProfile)
  let likely = 0
  for (const planned of planQueries(subject)) {
    if (requests >= limit) break
    requests++
    const response = await provider.search(planned.query)
    if (!response.ok) {
      failure = response.reason
      if (response.reason !== 'error') break
      continue
    }
    cost += response.costUnits
    hits += response.results.length
    pool.push(...response.results)
    // Deduplicate across queries when deciding whether we have enough.
    const total = rankCandidates(pool, subject, context).filter((c) => c.likelyThem).length
    const additional = total - likely
    likely = total
    if (hasEnough(planned, additional, total, MAX_CANDIDATES)) break
  }
  if (
    lookForProfile &&
    failure !== 'rate_limited' &&
    failure !== 'not_configured' &&
    requests < MAX_SEARCH_REQUESTS
  ) {
    requests++
    const links = await provider.search({
      name: subject.name,
      organization: subject.organization,
      jobTitle: subject.jobTitle,
      profileLinksOnly: true,
      limit: 5,
    })
    if (links.ok) {
      hits += links.results.length
      cost += links.costUnits
      const best = chooseProfileLink(links.results, subject)
      if (best && !pages.known.has(pageKey(best))) profile = best
    } else if (!hits) failure = links.reason
  }
  const urls = rankCandidates(pool, subject, context).map((c) => c.url)
  if (supplied && !profile) urls.unshift(supplied)
  return { urls, profile, requests, cost, hits, failure }
}

export function researchSummary(hits: number, attempted: number, read: number) {
  const failed = attempted - read
  const results = hits ? hits + ' search result' + (hits === 1 ? '' : 's') + '. ' : ''
  return (
    results +
    'Read ' +
    read +
    ' of ' +
    attempted +
    ' page' +
    (attempted === 1 ? '' : 's') +
    ' attempted.' +
    (failed ? ' ' + failed + ' could not be read.' : '')
  )
}
