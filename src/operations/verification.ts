import { QzoneNotFoundError } from '../errors.js'
import { commentKey } from '../protocol/comment.js'
import { postIdentity, type ProtocolPost } from '../protocol/types.js'
import type { MutationReceipt } from '../protocol/payload.js'
import { delay } from '../transport/abort.js'
import type {
    CommentReference,
    PostReference,
    QzoneComment,
    QzonePost
} from '../types.js'
import type { PostLookup, PostOperations } from './post.js'
import type { FeedOperations } from './feed.js'

const MATCH_WINDOW_MS = 5 * 60 * 1_000

export function mutationStatus(
    receipt: MutationReceipt | undefined,
    verified: boolean
) {
    if (!verified && !receipt) return { outcome: 'unknown' } as const
    return {
        outcome: verified ? 'verified' : 'accepted',
        ...(receipt?.message ? { message: receipt.message } : {})
    } as const
}

export function recentWrite(sentAt: number) {
    const earliest = sentAt - MATCH_WINDOW_MS
    const latest = Date.now() + MATCH_WINDOW_MS
    return (createdAt: string | null) => {
        if (!createdAt) return false
        const time = Date.parse(createdAt)
        return time >= earliest && time <= latest
    }
}

export function verifyComment(
    posts: PostOperations,
    target: ProtocolPost,
    expected: {
        authorId: string
        content: string
        threadRoot?: CommentReference
        replyToUserId?: string
        id?: string | null
        sentAt: number
    }
) {
    const recent = recentWrite(expected.sentAt)
    const { authorId, content, threadRoot, replyToUserId, id } = expected
    const lookup = { base: target, key: postIdentity(target) }
    const existing = id ? undefined : new Set(target.comments.map(commentKey))
    function matches(comment: QzoneComment) {
        if (
            (id && comment.id !== id) ||
            comment.author.id !== authorId ||
            comment.content !== content ||
            !recent(comment.createdAt) ||
            existing?.has(commentKey(comment))
        )
            return false
        if (!threadRoot) return comment.kind === 'comment'
        return (
            comment.kind === 'reply' &&
            comment.threadRoot?.id === threadRoot.id &&
            comment.threadRoot.authorId === threadRoot.authorId &&
            (!replyToUserId || comment.replyToUser?.id === replyToUserId)
        )
    }
    return verify(async () => {
        const detail = await posts.resolvePost(lookup)
        const snapshot = await posts.withComments(detail)
        const found = snapshot.comments.filter(matches)
        if (found.length === 1) return found[0]
    })
}

export async function verifyLike(
    posts: PostOperations,
    feeds: FeedOperations,
    post: PostReference & { readonly key: string },
    liked: boolean
): Promise<QzonePost | undefined> {
    const detail = await verify(async () => {
        const value = await posts.getPost({ post })
        if (value.liked === liked) return value
    })
    if (detail) return detail
    try {
        const page = await feeds.listFeeds({ scope: 'friends', limit: 20 })
        return page.items.find(
            (value) => value.key === post.key && value.liked === liked
        )
    } catch {
        return undefined
    }
}

export function verifyDeleted(posts: PostOperations, lookup: PostLookup) {
    return verify(async () => {
        try {
            await posts.resolvePost(lookup)
        } catch (error) {
            return error instanceof QzoneNotFoundError
        }
    })
}

// 最终写请求已经发出。只重试读取，保留回执供调用方判断结果。
async function verify<T>(
    read: () => Promise<T | undefined>
): Promise<T | undefined> {
    for (const ms of [0, 50, 150]) {
        if (ms) await delay(ms)
        try {
            const match = await read()
            if (match !== undefined) return match
        } catch {
            continue
        }
    }
}
