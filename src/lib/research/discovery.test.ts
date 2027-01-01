import { describe, it, expect, vi } from 'vitest'
import { discoverPages, researchSummary } from './discovery'
import { chooseProfileLink, linkedInProfileUrl } from './profile-links'
import { holdProfileLink } from './profile-links.server'
import { fakeClient } from '../../../tests/stubs/fake-supabase'

const subject = { name: 'Taylor Jean Bell', organization: 'Northwind' }
const pages = () => ({
  known: new Set<string>(),
  setAside: new Set<string>(),
  hasProfile: false,
  waiting: false,
  kept: false,
})
const url = 'https://www.linkedin.com/in/taylor-jean-bell-009'
const hit = (url: string, title = '') => ({ url, title, snippet: '', rank: 0 })
const result = (...hits: ReturnType<typeof hit>[]) => ({ ok: true, results: hits, costUnits: 1 })
const bio = 'https://northwind.example/team/taylor-jean-bell'

describe('combined discovery', () => {
  it('lets a real bio from the second query outrank five unrelated links from the first', async () => {
    const search = vi
      .fn()
      .mockResolvedValueOnce(
        result(...Array.from({ length: 5 }, (_, i) => hit('https://example.org/' + i, 'Team'))),
      )
      .mockResolvedValueOnce(
        result(hit(bio, 'Taylor Bell, Northwind'), hit(bio + '?utm_medium=social')),
      )
      .mockResolvedValueOnce(result(hit(url)))
    const response = await discoverPages(
      { id: 'exa', configured: true, search },
      subject,
      pages(),
      null,
    )
    expect(response.urls[0]).toBe(bio)
    expect(response.urls).toHaveLength(6)
    expect(response.urls).not.toContain(url)
    expect(response.profile).toBe(url)
    expect(response.requests).toBe(3)
    expect(search.mock.calls[1]![0].name).toBe('Taylor Bell')
    expect(search.mock.calls[2]![0].profileLinksOnly).toBe(true)
  })
  it('does not ask for previously settled profiles or retry a rate limit', async () => {
    const search = vi.fn().mockResolvedValue({ ok: false, reason: 'rate_limited' })
    const response = await discoverPages(
      { id: 'exa', configured: true, search },
      subject,
      pages(),
      null,
    )
    expect(response.requests).toBe(1)
    const prior = pages()
    prior.known.add('https://linkedin.com/in/taylor-jean-bell-009')
    const retry = await discoverPages(
      { id: 'exa', configured: true, search },
      subject,
      prior,
      url + '?trk=example',
    )
    expect(retry.profile).toBeNull()
    expect(retry.urls).toEqual([])
  })
  it('reports hits, attempts and reads separately', () => {
    expect(researchSummary(26, 5, 0)).toBe(
      '26 search results. Read 0 of 5 pages attempted. 5 could not be read.',
    )
  })
})
describe('private profile bookmarks', () => {
  it('rejects non-profile links, unsafe URLs, unrelated and ambiguous results', () => {
    for (const u of [
      'http://linkedin.com/in/jay',
      'https://linkedin.com@other.example/in/jay',
      'https://linkedin.com.evil.example/in/jay',
      'https://www.linkedin.com/company/sample',
      'https://linkedin.com/in/ab%2Fcd',
      'https://linkedin.com/in/ab/posts',
    ])
      expect(linkedInProfileUrl(u)).toBeNull()
    expect(chooseProfileLink([hit(url, 'Taylor Jean Bell - Other Company')], subject)).toBeNull()
    expect(chooseProfileLink([hit(url), hit(url + '1')], subject)).toBeNull()
    expect(
      chooseProfileLink(
        [hit('https://www.linkedin.com/in/other-person', 'Jordan Ave - Northwind')],
        subject,
      ),
    ).toBeNull()
    expect(chooseProfileLink([hit(url + '?trk=abc')], subject)).toBe(url)
  })
  it('does not write for an absent, archived or unrelated person', async () => {
    const db = fakeClient({
      people: [{ id: 'p', workspace_id: 'w', user_id: 'other', archived_at: null }],
    })
    expect(
      await holdProfileLink(db.client, {
        userId: 'me',
        workspaceId: 'w',
        personId: 'p',
        url,
        supplied: false,
      }),
    ).toBe('failed')
    expect(db.calls.map((c) => c.table)).toEqual(['people'])
  })
})
