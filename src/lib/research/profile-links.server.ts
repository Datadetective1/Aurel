import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/types'
import { emptyProfileHold, linkedInProfileUrl } from './profile-links'

/** A private bookmark to review, with no page text, photo, facts or proposals.
 * Use insert-only writes. A retry or competing request cannot undo a decision. */
export async function holdProfileLink(
  db: SupabaseClient<Database>,
  input: { workspaceId: string; userId: string; personId: string; url: string; supplied: boolean },
): Promise<'held' | 'existing' | 'failed'> {
  const { workspaceId, userId, personId, supplied } = input
  const url = linkedInProfileUrl(input.url)
  if (!url) return 'failed'
  const { data: person } = await db
    .from('people')
    .select('id')
    .eq('id', personId)
    .eq('workspace_id', workspaceId)
    .eq('user_id', userId)
    .is('archived_at', null)
    .maybeSingle()
  if (!person) return 'failed'

  const source = () =>
    db
      .from('sources')
      .select('id,source_type,access_status')
      .eq('workspace_id', workspaceId)
      .eq('user_id', userId)
      .eq('source_url', url)
      .maybeSingle()
  let row = (await source()).data
  if (!row) {
    const created = await db
      .from('sources')
      .insert({
        workspace_id: workspaceId,
        user_id: userId,
        visibility: 'private',
        source_type: 'social_public',
        source_url: url,
        source_title: 'LinkedIn profile',
        access_status: 'limited_access',
        processing_status: 'complete',
        retrieved_at: null,
        metadata: { profileLinkOnly: true },
      })
      .select('id,source_type,access_status')
      .single()
    row = created.error?.code === '23505' ? (await source()).data : created.data
  }
  if (!row || row.source_type !== 'social_public' || row.access_status !== 'limited_access')
    return 'failed'
  const { error } = await db.from('source_person_links').insert({
    workspace_id: workspaceId,
    user_id: userId,
    source_id: row.id,
    person_id: personId,
    reviewed_by_user: false,
    identity_match_status: 'unreviewed',
    identity_match_confidence: 0.35,
    match_signals: {
      profileLinkOnly: true,
      userProvidedForPerson: supplied,
      held: emptyProfileHold,
    },
  })
  return !error ? 'held' : error.code === '23505' ? 'existing' : 'failed'
}
