import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { calcDeadline } from '@/lib/sla'
import { sendBulkReviewNotificationsAsync, sendApproverHeadsUpEmail, sendDocControllerNotification } from '@/lib/email'
import { createNotification } from '@/lib/notify'
import { emitDocStatusChange, emitReviewAssigned } from '@/lib/realtime'

export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params
  const document = await prisma.document.findUnique({
    where: { id },
    select: {
      id: true, title: true, status: true, version: true,
      fileUrl: true, fileName: true, fileType: true, fileSize: true,
      uploadedById: true, sharePointUrl: true, reviewDeadlineDays: true,
      uploadedBy: { select: { id: true, name: true, email: true } },
      originatorUser: { select: { id: true, name: true, email: true } },
      reviews: {
        include: { reviewer: { select: { id: true, name: true, email: true } } },
        orderBy: { order: 'asc' },
      },
    },
  })

  console.log(`[submit] id=${id} document=${document ? 'found' : 'NOT FOUND'}`)
  if (!document) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  if (document.uploadedById !== session.userId && session.role !== 'ADMIN') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const submittableStatuses = ['REGISTERED', 'DRAFT', 'CHANGES_REQUESTED', 'REJECTED']
  if (!submittableStatuses.includes(document.status)) {
    return NextResponse.json({ error: 'Document cannot be submitted in its current status' }, { status: 400 })
  }

  if (!document.reviews.length) {
    return NextResponse.json({ error: 'No reviewers or approvers assigned' }, { status: 400 })
  }

  const reviewerReviews = document.reviews.filter((r) => !r.isApprover && !r.isAuthorizer && r.status !== 'REMOVED')
  const approverReviews = document.reviews.filter((r) => r.isApprover && r.status !== 'REMOVED')
  const authorizerReviews = document.reviews.filter((r) => r.isAuthorizer && r.status !== 'REMOVED')

  const now = new Date()
  let newVersion = document.version

  // Snapshot current file as a version when resubmitting after changes or rejection
  if (document.status === 'CHANGES_REQUESTED' || document.status === 'REJECTED' || document.status === 'UPDATING' || document.status === 'REVIEW_COMPLETE') {
    await prisma.documentVersion.create({
      data: {
        documentId: id,
        versionNumber: document.version,
        fileUrl: document.fileUrl,
        fileName: document.fileName,
        fileType: document.fileType,
        fileSize: document.fileSize,
        uploadedById: document.uploadedById,
      },
    })
    newVersion = document.version + 1
  }

  // Deadline for each review (startedAt + reviewDeadlineDays)
  const deadlineDays = document.reviewDeadlineDays
  const deadline = deadlineDays ? calcDeadline(now, deadlineDays) : null

  // Reset all non-REMOVED reviews to PENDING (keep REMOVED records as-is for audit trail)
  // Comments are intentionally preserved so reviewers can see their previous feedback history
  await prisma.documentReview.updateMany({
    where: { documentId: id, status: { not: 'REMOVED' } },
    data: { status: 'PENDING', startedAt: null, reviewedAt: null, deadline: null },
  })

  // Activate the first group in priority order: reviewers → approvers → authorizers
  const activateReviewers = reviewerReviews.length > 0
  const activateApprovers = !activateReviewers && approverReviews.length > 0
  const groupToActivate = activateReviewers ? reviewerReviews
    : activateApprovers ? approverReviews
    : authorizerReviews
  const activateIds = groupToActivate.map((r) => r.id)
  const newDocStatus: string = activateReviewers ? 'IN_REVIEW'
    : activateApprovers ? 'PENDING_APPROVAL'
    : 'PENDING_AUTHORIZATION'

  // Activate all members of the first group with startedAt + deadline (use explicit IDs)
  await prisma.$transaction([
    prisma.documentReview.updateMany({
      where: { id: { in: activateIds } },
      data: { status: 'IN_PROGRESS', startedAt: now, deadline },
    }),
    prisma.document.update({
      where: { id },
      data: { status: newDocStatus as never, version: newVersion },
    }),
  ])

  // In-app notifications for all activated reviewers/approvers
  groupToActivate.forEach((r) => {
    createNotification(
      r.reviewer.id,
      'REVIEW_ASSIGNED',
      `Review Assigned: ${document.title}`,
      `${session.name} has assigned you to review "${document.title}".`,
      id,
    )
  })

  // In-app notification for the originator (if different from the uploader/DC)
  // so they can track the document through the workflow in their notification bell
  if (document.originatorUser && document.originatorUser.id !== session.userId) {
    createNotification(
      document.originatorUser.id,
      'STATUS_CHANGE',
      `Document submitted: ${document.title}`,
      `"${document.title}" has been submitted for ${newDocStatus === 'IN_REVIEW' ? 'review' : newDocStatus === 'PENDING_APPROVAL' ? 'approval' : 'authorization'} by ${session.name}.`,
      id,
    )
  }

  // Email all activated reviewers/approvers — awaited so Cloud Run doesn't cut it short
  const appUrl = process.env.APP_URL || 'http://localhost:3000'
  try {
    const notifications = groupToActivate.map((r) => ({
      toEmail: r.reviewer.email,
      toName: r.reviewer.name,
      documentTitle: document.title,
      documentUrl: `${appUrl}/documents/${id}`,
      sharePointUrl: document.sharePointUrl,
      deadline: deadline?.toISOString() ?? null,
      isApprover: activateApprovers,
      uploaderName: session.name,
    }))
    await sendBulkReviewNotificationsAsync(notifications)
  } catch (err) {
    console.error('[submit] reviewer email error:', err)
  }

  // Await all secondary notifications together so Cloud Run doesn't kill them
  const secondaryEmails: Promise<void>[] = []

  // S11: Heads-up to approvers when reviewers were activated first
  if (activateReviewers && approverReviews.length > 0) {
    for (const a of approverReviews) {
      secondaryEmails.push(
        sendApproverHeadsUpEmail({
          toEmail: a.reviewer.email,
          toName: a.reviewer.name,
          documentTitle: document.title,
          documentUrl: `${appUrl}/documents/${id}`,
          uploaderName: session.name,
        })
      )
    }
  }

  // S12: Notify Document Controller that workflow has started
  secondaryEmails.push(
    sendDocControllerNotification({
      toEmail: document.uploadedBy.email,
      toName: document.uploadedBy.name,
      documentTitle: document.title,
      documentUrl: `${appUrl}/documents/${id}`,
      stage: 'SUBMITTED',
    })
  )
  // Mirror to originator if set and different from uploader
  if (document.originatorUser && document.originatorUser.id !== document.uploadedBy.id) {
    secondaryEmails.push(
      sendDocControllerNotification({
        toEmail: document.originatorUser.email,
        toName: document.originatorUser.name,
        documentTitle: document.title,
        documentUrl: `${appUrl}/documents/${id}`,
        stage: 'SUBMITTED',
      })
    )
  }

  await Promise.all(secondaryEmails.map((p) => p.catch((e) => console.error('[submit] secondary email error:', e))))

  // Real-time: broadcast status change + notify each assigned reviewer/approver
  emitDocStatusChange(id, document.title, newDocStatus)
  groupToActivate.forEach((r) => emitReviewAssigned(r.reviewer.id, id, document.title))

  prisma.documentActivity.create({
    data: {
      documentId: id,
      userId: session.userId,
      action: 'SUBMITTED',
      details: (document.status === 'CHANGES_REQUESTED' || document.status === 'REJECTED') ? `Resubmitted as v${newVersion}` : undefined,
    },
  }).catch(() => {})

  const updated = await prisma.document.findUnique({
    where: { id },
    include: {
      uploadedBy: { select: { id: true, name: true, email: true, role: true } },
      metadata: true,
      reviews: {
        include: { reviewer: { select: { id: true, name: true, email: true, role: true } } },
        orderBy: { order: 'asc' },
      },
      comments: {
        include: { author: { select: { id: true, name: true, email: true, role: true } } },
        orderBy: { createdAt: 'asc' },
      },
    },
  })

  return NextResponse.json(updated)
}
