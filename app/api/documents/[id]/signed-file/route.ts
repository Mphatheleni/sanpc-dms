import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { getFilePath } from '@/lib/file'
import { downloadFromSharePoint, isSharePointConfigured } from '@/lib/sharepoint'
import { readFile } from 'fs/promises'
import { existsSync } from 'fs'
import path from 'path'

/**
 * GET /api/documents/[id]/signed-file
 * Serves the uploaded signed authorisation page for a document.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params

  const document = await prisma.document.findUnique({
    where: { id },
    select: { id: true, signedPageUrl: true, signedPageName: true, status: true },
  })

  if (!document) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (!document.signedPageUrl) return NextResponse.json({ error: 'No signed page uploaded' }, { status: 404 })

  const fileName = document.signedPageName ?? 'signed-page.pdf'
  const ext = path.extname(fileName).toLowerCase()
  const contentType =
    ext === '.pdf'  ? 'application/pdf' :
    ext === '.png'  ? 'image/png' :
    ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' :
    'application/octet-stream'

  const headers = {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
  }

  if (isSharePointConfigured()) {
    try {
      const { body, contentType: ct } = await downloadFromSharePoint(document.signedPageUrl)
      return new NextResponse(body as ReadableStream, {
        headers: { ...headers, 'Content-Type': ct || contentType },
      })
    } catch (err) {
      console.error('[signed-file] SharePoint download failed:', err)
      return NextResponse.json({ error: 'Failed to retrieve signed page from SharePoint' }, { status: 502 })
    }
  }

  // Local storage fallback
  const filePath = getFilePath(document.signedPageUrl)
  if (!existsSync(filePath)) {
    return NextResponse.json({ error: 'Signed page file not found' }, { status: 404 })
  }
  const buffer = await readFile(filePath)
  return new NextResponse(buffer, {
    headers: { ...headers, 'Content-Length': buffer.length.toString() },
  })
}
