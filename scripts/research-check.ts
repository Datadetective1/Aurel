/**
 * Operator-only, read-only smoke test for a pair of explicitly selected
 * research jobs on an owner's account. No HTTP endpoint, writes, ingestion
 * or quota usage. Runs only when invoked with two job UUIDs. Up to six
 * real search requests. Never log names, provider results or URLs.
 *
 * Bundle using the same server-only stub as Vitest:
 * node_modules/.bin/esbuild scripts/research-check.ts --bundle --platform=node --packages=external --alias:server-only=./tests/stubs/server-only.ts --outfile=.research-check.cjs
 * node .research-check.cjs <job-id> <job-id>
 */
import { createClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { publicEnv, serverEnv } from '../src/lib/env'
import { resolveSearchProvider } from '../src/lib/research/providers'
import { discoverPages } from '../src/lib/research/discovery'
import { linkedInProfileUrl } from '../src/lib/research/profile-links'

async function run() {
  const ids = z.array(z.uuid()).length(2).parse(process.argv.slice(2))
  const key = serverEnv.SUPABASE_SERVICE_ROLE_KEY
  const provider = resolveSearchProvider()
  if (!key || provider.id !== 'exa' || ids[0] === ids[1]) throw new Error()
  const db = createClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data: jobs } = await db
    .from('research_jobs')
    .select('id,user_id,person_id,workspace_id')
    .in('id', ids)
  if (
    jobs?.length !== 2 ||
    !jobs[0] ||
    !jobs[1] ||
    jobs[0].user_id !== jobs[1].user_id ||
    jobs[0].person_id === jobs[1].person_id
  )
    throw new Error()
  const owner = jobs[0].user_id
  const { data: grant } = await db
    .from('access_grants')
    .select('tier')
    .eq('user_id', owner)
    .eq('tier', 'owner')
    .is('revoked_at', null)
    .maybeSingle()
  if (!grant) throw new Error()
  for (const [i, id] of ids.entries()) {
    const job = jobs.find((j) => j.id === id)!
    const { data: p } = await db
      .from('people')
      .select('full_name,organizations(name)')
      .eq('user_id', owner)
      .eq('workspace_id', job.workspace_id)
      .eq('id', job.person_id)
      .is('archived_at', null)
      .eq('is_demo', false)
      .maybeSingle()
    const { data: previous } = await db
      .from('source_person_links')
      .select('sources(source_url)')
      .eq('user_id', owner)
      .eq('workspace_id', job.workspace_id)
      .eq('person_id', job.person_id)
      .eq('identity_match_status', 'unreviewed')
    const {
      full_name: name,
      organizations: { name: organization },
    } = z
      .object({
        full_name: z.string().min(1),
        organizations: z.object({ name: z.string().min(1) }),
      })
      .parse(p)
    const knownLinks = z
      .array(z.object({ sources: z.object({ source_url: z.string().nullable() }).nullable() }))
      .parse(previous)
      .map((row) => linkedInProfileUrl(row.sources?.source_url ?? ''))
      .filter(Boolean)
    let profiles = 0,
      expectedReturned = false,
      profileStatus = 'skipped'
    const found = await discoverPages(
      {
        ...provider,
        async search(query) {
          const res = await provider.search(query)
          if (query.profileLinksOnly) {
            profileStatus = res.ok ? 'ok' : res.reason
            if (res.ok) {
              const urls = res.results.map((r) => linkedInProfileUrl(r.url)).filter(Boolean)
              profiles = urls.length
              expectedReturned = urls.some((url) => knownLinks.includes(url))
            }
          }
          return res
        },
      },
      { name, organization },
      { known: new Set(), setAside: new Set(), waiting: false, kept: false, hasProfile: false },
      null,
    )
    console.log(
      'Research check',
      JSON.stringify({
        case: i + 1,
        requests: found.requests,
        hits: found.hits,
        eligible: found.urls.length,
        profiles,
        expectedReturned,
        profileStatus,
        profile: !!found.profile,
        agrees: !!found.profile && knownLinks.includes(found.profile),
        error: found.failure,
      }),
    )
  }
}
run().catch(() => {
  console.error(
    'Research check unavailable. Verify input, owner access and provider configuration.',
  )
  process.exitCode = 1
})
