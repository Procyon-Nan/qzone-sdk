import { QzoneNotFoundError } from '../errors.js'
import type { SessionState } from '../session/session.js'
import type {
    CommentReference,
    GetPostOptions,
    PostReference,
    PostTarget,
    QzoneComment,
    QzonePost
} from '../types.js'
import type { PostOperations } from './post.js'
import type { FeedOperations } from './feed.js'

const COMMENT_MATCH_WINDOW_MS = 5 * 60 * 1_000
const VERIFICATION_DELAYS_MS = [0, 50, 150] as const

export async function verifyComment(
    session: SessionState,
    posts: PostOperations,
    post: PostTarget,
    content: string,
    threadRoot: CommentReference | null,
    replyToUserId: string | null,
    receiptId: string | null,
    sentAt: number,
    signal?: AbortSignal
): Promise<QzoneComment | null> {
    const accountId = session.accountId
    if (!accountId) {
        return null
    }
    const latestAllowed = Date.now() + COMMENT_MATCH_WINDOW_MS
    const earliestAllowed = sentAt - COMMENT_MATCH_WINDOW_MS
    const expectedContent = content.trim()
    const matches = (comment: QzoneComment) => {
        if (
            (receiptId !== null && comment.id !== receiptId) ||
            comment.author.id !== accountId ||
            comment.content !== expectedContent ||
            !comment.createdAt
        ) {
            return false
        }
        if (threadRoot) {
            if (
                comment.kind !== 'reply' ||
                comment.threadRoot?.id !== threadRoot.id ||
                comment.threadRoot.authorId !== threadRoot.authorId ||
                (replyToUserId !== null &&
                    comment.replyToUser?.id !== replyToUserId)
            ) {
                return false
            }
        } else if (comment.kind !== 'comment') {
            return false
        }
        const createdAt = Date.parse(comment.createdAt)
        return (
            Number.isFinite(createdAt) &&
            createdAt >= earliestAllowed &&
            createdAt <= latestAllowed
        )
    }
    return verifyPost(posts, { post, comments: 'all', signal }, (value) => {
        const found = value.comments.filter(matches)
        return found.length === 1 ? found[0] : undefined
    })
}

async function verifyPost<T>(
    posts: PostOperations,
    request: GetPostOptions,
    select: (post: QzonePost) => T | undefined
): Promise<T | null> {
    for (const delayMs of VERIFICATION_DELAYS_MS) {
        if (delayMs > 0) {
            await wait(delayMs)
        }
        try {
            const match = select(await posts.getPost(request))
            if (match !== undefined) return match
        } catch {
            if (request.signal?.aborted) return null
            // Verification never makes an already-sent write retryable.
        }
    }
    return null
}

export async function verifyLike(
    posts: PostOperations,
    feeds: FeedOperations,
    post: PostReference & { readonly key: string },
    liked: boolean
): Promise<QzonePost | null> {
    const detail = await verifyPost(posts, { post }, (value) =>
        value.liked === liked ? value : undefined
    )
    if (detail) {
        return detail
    }

    try {
        const page = await feeds.listFeeds({ scope: 'friends', limit: 20 })
        return (
            page.items.find(
                (value) => value.key === post.key && value.liked === liked
            ) ?? null
        )
    } catch {
        // Verification never makes an already-sent write retryable.
        return null
    }
}

export async function verifyDeleted(
    posts: PostOperations,
    post: PostTarget
): Promise<boolean> {
    for (const delayMs of VERIFICATION_DELAYS_MS) {
        if (delayMs > 0) {
            await wait(delayMs)
        }
        try {
            await posts.getPost({ post })
        } catch (error) {
            if (error instanceof QzoneNotFoundError) {
                return true
            }
            return false
        }
    }
    return false
}

function wait(delayMs: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, delayMs))
}
