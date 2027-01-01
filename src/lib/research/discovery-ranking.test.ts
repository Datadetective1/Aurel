import { describe, expect, it } from 'vitest'
import { assessIdentity, shouldAutoLink } from './identity'
import { matchName, shortenedName } from './matching'
import { MAX_SEARCH_REQUESTS, planQueries, rankCandidates } from './queries'

const subject = { name: 'Jordan Patrick Avery', organization: 'Meridian Systems' }
const person = { fullName: subject.name, organization: subject.organization }
const hit = (url: string, title: string, rank = 0) => ({ url, title, rank, snippet: '' })

describe('public directory discovery', () => {
  it('searches the full name, a supported variant and directories within the request budget', () => {
    const plan = planQueries(subject).slice(0, MAX_SEARCH_REQUESTS)
    expect(plan.map((p) => p.stage)).toEqual(['anchored', 'variant', 'directory'])
    expect(plan[0]?.query.name).toBe(subject.name)
    expect(plan[1]?.query.name).toBe('Jordan Avery')
    expect(plan[1]?.query.qualifiers?.join(' ')).toContain('directory')
    expect(plan[2]?.query.qualifiers?.join(' ')).toContain('directory')
    expect(plan.every((p) => p.query.organization === subject.organization)).toBe(true)
  })

  it('uses surname-first directories for two-part names and never strips the only anchor', () => {
    const plan = planQueries({ ...subject, name: 'Jordan Avery' })
    expect(plan[1]?.query.name).toBe('Avery, Jordan')
    expect(plan[1]?.query.organization).toBe(subject.organization)
    expect(planQueries({ name: subject.name }).some((p) => p.stage === 'variant')).toBe(false)
  })

  it('only shortens plausible first, middle and surname combinations', () => {
    expect(shortenedName('José T. O’Neill')).toBe('José O’Neill')
    expect(shortenedName('Jordan Avery Jr.')).toBeNull()
    expect(shortenedName('Maya de la Cruz')).toBeNull()
    expect(shortenedName('Avery, Jordan Patrick')).toBeNull()
    expect(shortenedName('Jordan Avery')).toBeNull()
  })

  it('does not accept conflicting initials, middle names or partial surnames', () => {
    expect(matchName(subject.name, 'Jordan Avery')).toBe('shortened')
    expect(matchName(subject.name, 'Jordan P. Avery')).toBe('variant')
    expect(matchName(subject.name, 'Jordan Q. Avery')).toBeNull()
    expect(matchName(subject.name, 'Jordan Peter Avery')).toBeNull()
    expect(matchName(subject.name, 'Jordan Averyson')).toBeNull()
  })

  it('requires corroboration for the shorter name and always asks for confirmation', () => {
    const evidence = { title: 'Jordan Avery' }
    expect(assessIdentity(person, evidence).status).toBe('no_match')
    const result = assessIdentity(person, {
      ...evidence,
      url: 'https://meridiansystems.example/team',
      text: 'Jordan Avery works at Meridian Systems.',
    })
    expect(result.status).toBe('ambiguous')
    expect(result.signals.shortenedName).toBe(true)
    expect(result.signals.exactNameInText).toBeUndefined()
    expect(shouldAutoLink(result)).toBe(false)
    const conflict = assessIdentity(person, {
      ...evidence,
      text: 'Jordan Avery is an engineer at Northwind Logistics.',
    })
    expect(conflict.status).toBe('conflicting')
    expect(shouldAutoLink(conflict)).toBe(false)
  })

  it('keeps the full name in the body when the title uses a shorter form', () => {
    const assessment = assessIdentity(person, {
      title: 'Jordan Avery',
      text: 'Jordan Patrick Avery works at Meridian Systems.',
    })
    expect(assessment.signals.exactNameInText).toBe(true)
    expect(assessment.signals.shortenedName).toBeUndefined()
  })
})

describe('pooled candidate ranking', () => {
  it('prefers late, employer-backed results and uses one slot for canonical duplicates', () => {
    const weak = Array.from({ length: 10 }, (_, rank) =>
      hit('https://events' + rank + '.example.org/speakers', 'Speakers', rank),
    )
    const url = 'https://guild.example/directory/12'
    const ranked = rankCandidates(
      [
        ...weak,
        hit(url + '/?utm_source=ad', 'Members'),
        hit(url, 'Jordan Avery, Meridian Systems', 7),
      ],
      subject,
    )
    expect(ranked).toHaveLength(11)
    expect(ranked[0]).toMatchObject({ url, likelyThem: true })
  })

  it('keeps corroborated overflow ahead of unrelated material from fresh domains', () => {
    const official = [1, 2, 3].map((n) =>
      hit('https://meridiansystems.example/team/' + n, 'Jordan Patrick Avery'),
    )
    const other = hit('https://guild.example/people', 'Jordan Patrick Avery, Meridian Systems')
    const weak = hit('https://news.example/blog', 'Holidays')
    const ranked = rankCandidates([...official, other, weak], subject)
    expect(ranked.slice(0, 3).map((r) => r.url)).toContain(other.url)
    expect(ranked.at(-1)?.url).toBe(weak.url)
  })

  it('does not stop discovery for a company landing page or a shortened name alone', () => {
    const ranked = rankCandidates(
      [
        hit('https://meridiansystems.example/team', 'Our company'),
        hit('https://guild.example/member', 'Jordan Avery'),
      ],
      subject,
    )
    expect(ranked.every((r) => !r.likelyThem)).toBe(true)
  })

  it('excludes restricted hosts, profile mirrors and malformed URLs from page reads', () => {
    const hosts = [
      'aeroleads.com',
      'contactout.com',
      'theorg.com',
      'iconconnect.org',
      'exa.ai',
      'www.linkedin.com',
    ]
    const results = hosts.map((h) => hit('https://' + h + '/p', subject.name))
    results.push(hit('invalid URL', 'a'), hit('ftp://example.org/b', 'b'))
    expect(rankCandidates(results, subject)).toEqual([])
  })
})
