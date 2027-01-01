import { afterEach, describe, expect, it, vi } from 'vitest'
import { safeFetch } from './fetch'

// Built in memory to exercise the real parser without network requests or a binary fixture.
function makePdf(count = 1) {
  const content = 'BT /F1 12 Tf 30 50 Td (Jordan Avery leads civil engineering.) Tj ET'
  const pages = Array.from({ length: count }, (_, index) => `${index + 5} 0 R`)
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${count} /Kids [${pages.join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ...pages.map(
      () =>
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 100] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>',
    ),
  ]
  let pdf = '%PDF-1.4\n'
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  objects.forEach((body, index) => {
    xref += `${String(pdf.length).padStart(10, '0')} 00000 n \n`
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  return (
    pdf +
    xref +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`
  )
}

function fetchPdf(data: string, status = 200) {
  const response = new Response(data, {
    status,
    headers: { 'content-type': 'application/pdf' },
  })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
  return safeFetch('https://93.184.216.34/bio.pdf')
}

describe('safeFetch PDF extraction', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('returns extracted text instead of PDF markup and counts the original bytes', async () => {
    const pdf = makePdf()
    expect(await fetchPdf(pdf)).toMatchObject({
      ok: true,
      contentType: 'application/pdf',
      body: 'Jordan Avery leads civil engineering.',
      bytes: pdf.length,
      truncated: false,
    })
  })

  it('rejects partial, truncated, malformed and mislabeled responses', async () => {
    expect((await fetchPdf(makePdf(), 206)).ok).toBe(false)
    expect((await fetchPdf(makePdf().slice(0, -6))).ok).toBe(false)
    expect((await fetchPdf('%PDF-1.4\nbroken\n%%EOF')).ok).toBe(false)
    expect((await fetchPdf('<html>Sign in to view this page</html>')).ok).toBe(false)
  })

  it('refuses excessive page counts and oversized responses without a length header', async () => {
    expect(await fetchPdf(makePdf(81))).toMatchObject({ ok: false, reason: 'too_large' })
    expect(await fetchPdf('x'.repeat(3 * 1024 * 1024 + 1))).toMatchObject({
      ok: false,
      reason: 'too_large',
    })
  })
})
