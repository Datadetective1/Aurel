import 'server-only'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { logger } from '@/lib/logger'
import { brand } from '@/lib/brand'
import { extractDocument } from './document'
import { parseUrl } from './url'

// Re-exported so existing server callers keep a single import site.
export { parseUrl } from './url'

/**
 * SAFE OUTBOUND FETCH
 * =============================================================================
 * Ingesting a user-supplied URL turns this server into a confused deputy: it
 * will fetch whatever it is told, from inside our network, with our egress
 * privileges. Everything below exists to constrain that.
 *
 * Defences implemented here:
 *   - scheme allowlist (http/https only — no file:, gopher:, data:)
 *   - DNS resolution + private/reserved/link-local IP blocking, which covers
 *     cloud metadata endpoints (169.254.169.254) and internal services
 *   - manual redirect following, re-validating the host at EVERY hop, because a
 *     public hostname can redirect to 127.0.0.1
 *   - response size cap enforced while streaming, so a multi-gigabyte body
 *     cannot exhaust memory before Content-Length is checked
 *   - content-type allowlist
 *   - request timeout
 *   - no cookies, no credentials, no user session material of any kind
 *
 * This never executes page JavaScript. Extraction is done on raw markup.
 * =============================================================================
 */

const MAX_BYTES = 3 * 1024 * 1024 // 3 MB of markup is far more than any article
const TIMEOUT_MS = 12_000
const MAX_REDIRECTS = 4

const ALLOWED_CONTENT_TYPES = [
  'text/html',
  'application/xhtml+xml',
  'text/plain',
  'application/json',
  'text/markdown',
  'application/pdf',
]

/** Presented to the site being fetched. Honest about what this is. */
// Says what it is and where to ask about it. It made no robots.txt claim it
// did not enforce, and no longer links a /bot page that did not exist.
const USER_AGENT = `${brand.slug}bot/1.0 (+https://${brand.domain}/privacy; professional context research)`

export type FetchFailure =
  | 'invalid_url'
  | 'blocked_scheme'
  | 'blocked_host'
  | 'dns_failure'
  | 'too_many_redirects'
  | 'timeout'
  | 'http_error'
  | 'unsupported_content_type'
  | 'too_large'
  | 'network_error'

export interface FetchSuccess {
  ok: true
  finalUrl: string
  status: number
  contentType: string
  body: string
  bytes: number
  truncated: boolean
}

export interface FetchFailureResult {
  ok: false
  reason: FetchFailure
  status?: number
  detail?: string
}

export type SafeFetchResult = FetchSuccess | FetchFailureResult

/**
 * True for addresses that must never be reachable from a user-supplied URL:
 * loopback, private ranges, link-local (including the cloud metadata address),
 * CGNAT, and unspecified.
 */
export function isBlockedAddress(address: string): boolean {
  const version = isIP(address)

  if (version === 4) {
    const parts = address.split('.').map(Number)
    const [a, b] = parts as [number, number, number, number]
    if (parts.some((n) => Number.isNaN(n))) return true
    if (a === 0) return true // 0.0.0.0/8
    if (a === 10) return true // private
    if (a === 127) return true // loopback
    if (a === 169 && b === 254) return true // link-local + cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true // private
    if (a === 192 && b === 168) return true // private
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    if (a === 192 && b === 0) return true // IETF protocol assignments + TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true // benchmarking 198.18.0.0/15
    if (a === 198 && b === 51 && parts[2] === 100) return true // TEST-NET-2
    if (a === 203 && b === 0 && parts[2] === 113) return true // TEST-NET-3
    if (a === 192 && b === 88 && parts[2] === 99) return true // 6to4 relay anycast
    if (a >= 224) return true // multicast + reserved
    return false
  }

  if (version === 6) {
    // Judged on the expanded form, so every spelling of the same address
    // gets the same answer. A DNS AAAA answer arrives as `::ffff:7f00:1`, not
    // `::ffff:127.0.0.1`, and a check on the dotted spelling alone let it by.
    const h = expandIPv6(address.toLowerCase().replace(/^\[|\]$/g, ''))
    if (!h) return true
    const embedded = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`

    const firstFiveZero = h.slice(0, 5).every((x) => x === 0)
    // ::/96 (unspecified, loopback, IPv4-compatible) and ::ffff:0:0/96 (mapped)
    if (firstFiveZero && (h[5] === 0 || h[5] === 0xffff))
      return isBlockedAddress(embedded(h[6]!, h[7]!))
    // 64:ff9b::/96 NAT64 carries an IPv4 address; 64:ff9b:1::/48 is local use.
    if (h[0] === 0x64 && h[1] === 0xff9b) {
      if (h[2] === 1) return true
      return isBlockedAddress(embedded(h[6]!, h[7]!))
    }
    if (h[0] === 0x2002) return isBlockedAddress(embedded(h[1]!, h[2]!)) // 6to4
    if (h[0] === 0x2001 && h[1] === 0) return true // Teredo
    if (h[0] === 0x2001 && h[1] === 0xdb8) return true // documentation
    if ((h[0]! & 0xffc0) === 0xfe80) return true // link-local fe80::/10
    if ((h[0]! & 0xfe00) === 0xfc00) return true // unique local fc00::/7
    if ((h[0]! & 0xff00) === 0xff00) return true // multicast
    return false
  }

  // Not a literal IP — caller resolves it first.
  return true
}

/**
 * An IPv6 literal as eight 16-bit groups, or null if it is not one. Handles
 * `::` compression and a trailing dotted IPv4 (`::ffff:1.2.3.4`).
 */
function expandIPv6(address: string): number[] | null {
  let text = address.split('%')[0]!
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/)
  if (dotted) {
    const parts = dotted[1]!.split('.').map(Number)
    if (parts.some((n) => Number.isNaN(n) || n > 255)) return null
    text =
      text.slice(0, -dotted[1]!.length) +
      `${((parts[0]! << 8) | parts[1]!).toString(16)}:${((parts[2]! << 8) | parts[3]!).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail]
  const values = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN))
  return values.some((v) => Number.isNaN(v)) ? null : values
}

/** Resolve a hostname and reject if ANY resolved address is blocked. */
async function assertPublicHost(hostname: string): Promise<{ ok: true } | FetchFailureResult> {
  // A literal IP in the URL skips DNS entirely.
  if (isIP(hostname)) {
    return isBlockedAddress(hostname) ? { ok: false, reason: 'blocked_host' } : { ok: true }
  }

  // Reject obvious internal names before paying for DNS.
  const lower = hostname.toLowerCase()
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.internal')) {
    return { ok: false, reason: 'blocked_host' }
  }

  try {
    const results = await lookup(hostname, { all: true, verbatim: true })
    if (results.length === 0) return { ok: false, reason: 'dns_failure' }
    // ALL resolved addresses must be public: a DNS rebinding attack returns one
    // public and one private answer.
    for (const { address } of results) {
      if (isBlockedAddress(address)) return { ok: false, reason: 'blocked_host' }
    }
    return { ok: true }
  } catch {
    return { ok: false, reason: 'dns_failure' }
  }
}

/**
 * Fetch a public URL safely. Follows redirects manually so each hop is
 * re-validated, and streams the body so the size cap is enforced as bytes
 * arrive rather than trusting Content-Length.
 */
export async function safeFetch(
  rawUrl: string,
  options: {
    /** Checked on the first URL and every redirect hop; false refuses the fetch. */
    allowHost?: (hostname: string) => boolean
  } = {},
): Promise<SafeFetchResult> {
  const parsed = parseUrl(rawUrl)
  if (!parsed) return { ok: false, reason: 'invalid_url' }

  let current = parsed
  let redirects = 0

  while (true) {
    if (options.allowHost && !options.allowHost(current.hostname)) {
      return { ok: false, reason: 'blocked_host' }
    }
    const hostCheck = await assertPublicHost(current.hostname)
    if ('reason' in hostCheck) return hostCheck

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)

    let response: Response
    try {
      response = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml,text/plain,application/pdf;q=0.9,*/*;q=0.5',
          'accept-language': 'en',
        },
        // Never attach ambient credentials to an outbound research request.
        credentials: 'omit',
        cache: 'no-store',
      })
    } catch (error) {
      clearTimeout(timer)
      const aborted = error instanceof Error && error.name === 'AbortError'
      logger.warn('source.fetch_failed', { aborted })
      return { ok: false, reason: aborted ? 'timeout' : 'network_error' }
    }
    clearTimeout(timer)

    // Manual redirect handling: validate the next hop before following it.
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) return { ok: false, reason: 'http_error', status: response.status }
      if (redirects >= MAX_REDIRECTS) return { ok: false, reason: 'too_many_redirects' }

      let next: URL
      try {
        next = new URL(location, current)
      } catch {
        return { ok: false, reason: 'invalid_url' }
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        return { ok: false, reason: 'blocked_scheme' }
      }
      current = next
      redirects++
      continue
    }

    if (!response.ok) {
      return { ok: false, reason: 'http_error', status: response.status }
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    const baseType = contentType.split(';')[0]?.trim() ?? ''
    if (!ALLOWED_CONTENT_TYPES.includes(baseType)) {
      return { ok: false, reason: 'unsupported_content_type', detail: baseType }
    }

    // Reject early when the server is honest about an oversized body.
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (declared > MAX_BYTES) return { ok: false, reason: 'too_large' }

    // PDF readers can recover text from incomplete files. Only pass complete
    // documents to extraction, and never treat binary markup as evidence.
    if (baseType === 'application/pdf') {
      const data = await readCappedBytes(response, MAX_BYTES)
      if (data === 'too_large') return { ok: false, reason: 'too_large' }
      if (!data) return { ok: false, reason: 'network_error' }
      const bytes = data.byteLength
      if (
        response.status === 206 ||
        (!response.headers.has('content-encoding') && declared > 0 && bytes !== declared) ||
        new TextDecoder().decode(data.subarray(0, 5)) !== '%PDF-' ||
        !/%%EOF\s*$/.test(new TextDecoder().decode(data.subarray(-1024)))
      ) {
        return {
          ok: false,
          reason: 'unsupported_content_type',
          detail: 'incomplete or invalid PDF',
        }
      }
      const document = await extractDocument(
        {
          name: 'source.pdf',
          type: baseType,
          size: bytes,
          arrayBuffer: async () => data.slice().buffer,
        },
        { enforcePdfPageLimit: true },
      )
      if (!document.ok) {
        return {
          ok: false,
          reason: document.reason === 'too_large' ? 'too_large' : 'unsupported_content_type',
          detail: document.reason,
        }
      }
      if (document.truncated) return { ok: false, reason: 'too_large' }
      return {
        ok: true,
        finalUrl: current.toString(),
        status: response.status,
        contentType: baseType,
        body: document.text,
        bytes,
        truncated: false,
      }
    }

    const read = await readCapped(response, MAX_BYTES)
    if (!read) return { ok: false, reason: 'network_error' }

    return {
      ok: true,
      finalUrl: current.toString(),
      status: response.status,
      contentType: baseType,
      body: read.text,
      bytes: read.bytes,
      truncated: read.truncated,
    }
  }
}

/** Stream a response body, stopping once the cap is reached. */
async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytes: number; truncated: boolean } | null> {
  if (!response.body) {
    const text = await response.text().catch(() => null)
    if (text === null) return null
    return { text: text.slice(0, maxBytes), bytes: text.length, truncated: text.length > maxBytes }
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        chunks.push(value.slice(0, value.byteLength - (total - maxBytes)))
        truncated = true
        break
      }
      chunks.push(value)
    }
  } catch {
    return null
  } finally {
    await reader.cancel().catch(() => {})
  }

  const merged = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  return {
    text: new TextDecoder('utf-8', { fatal: false }).decode(merged),
    bytes: Math.min(total, maxBytes),
    truncated,
  }
}

// =============================================================================
// IMAGES
// =============================================================================

/**
 * Raster types only. SVG is refused outright: served from Atturel's own
 * origin it is a document that can carry script, and no logo or portrait is
 * worth that.
 */
const IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]

/** Content sniffed from the first bytes. A declared type is not trusted on its own. */
export function sniffImageType(bytes: Uint8Array): string | null {
  const b = bytes
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38)
    return 'image/gif'
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  )
    return 'image/webp'
  if (b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00)
    return 'image/x-icon'
  return null
}

export type SafeImageResult =
  { ok: true; finalUrl: string; contentType: string; bytes: Uint8Array } | FetchFailureResult

/**
 * Fetch a public raster image with the same defences as `safeFetch`: DNS
 * resolved and private space refused at every redirect hop, no credentials,
 * a timeout, and a size cap enforced while streaming. The returned type is
 * the one the bytes actually are, not the one the server claimed.
 */
export async function safeFetchImage(
  rawUrl: string,
  maxBytes = 1024 * 1024,
  /** Checked on the first URL and every redirect hop; false refuses the fetch. */
  allowHost?: (hostname: string) => boolean,
): Promise<SafeImageResult> {
  const parsed = parseUrl(rawUrl)
  if (!parsed) return { ok: false, reason: 'invalid_url' }

  let current = parsed
  let redirects = 0

  while (true) {
    if (allowHost && !allowHost(current.hostname)) return { ok: false, reason: 'blocked_host' }
    const hostCheck = await assertPublicHost(current.hostname)
    if ('reason' in hostCheck) return hostCheck

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)
    let response: Response
    try {
      response = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': USER_AGENT,
          accept: 'image/png,image/jpeg,image/webp,image/*;q=0.8',
        },
        credentials: 'omit',
        cache: 'no-store',
      })
    } catch (error) {
      clearTimeout(timer)
      const aborted = error instanceof Error && error.name === 'AbortError'
      return { ok: false, reason: aborted ? 'timeout' : 'network_error' }
    }
    clearTimeout(timer)

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) return { ok: false, reason: 'http_error', status: response.status }
      if (redirects >= MAX_REDIRECTS) return { ok: false, reason: 'too_many_redirects' }
      let next: URL
      try {
        next = new URL(location, current)
      } catch {
        return { ok: false, reason: 'invalid_url' }
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        return { ok: false, reason: 'blocked_scheme' }
      }
      current = next
      redirects++
      continue
    }

    if (!response.ok) return { ok: false, reason: 'http_error', status: response.status }

    const declaredType =
      (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    if (
      declaredType &&
      !IMAGE_TYPES.includes(declaredType) &&
      declaredType !== 'application/octet-stream'
    ) {
      return { ok: false, reason: 'unsupported_content_type', detail: declaredType }
    }
    if (Number(response.headers.get('content-length') ?? '0') > maxBytes) {
      return { ok: false, reason: 'too_large' }
    }

    const buffer = await readCappedBytes(response, maxBytes)
    if (buffer === 'too_large') return { ok: false, reason: 'too_large' }
    if (!buffer || buffer.byteLength === 0) return { ok: false, reason: 'network_error' }

    const sniffed = sniffImageType(buffer)
    if (!sniffed)
      return { ok: false, reason: 'unsupported_content_type', detail: 'unrecognised image' }

    return { ok: true, finalUrl: current.toString(), contentType: sniffed, bytes: buffer }
  }
}

/** Stream a binary body, refusing it outright once it passes the cap. */
async function readCappedBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | 'too_large' | null> {
  if (!response.body) return null
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) return 'too_large'
      chunks.push(value)
    }
  } catch {
    return null
  } finally {
    await reader.cancel().catch(() => {})
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}
