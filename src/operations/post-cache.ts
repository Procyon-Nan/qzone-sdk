import type { ProtocolFeedPage, ProtocolPost } from '../protocol/types.js'
import type { QzoneId } from '../types.js'
import { QzoneValidationError } from '../errors.js'

const MAX_POST_CACHE_ENTRIES = 512

export class PostCache {
    readonly #posts = new Map<string, ProtocolPost>()
    readonly #references = new Map<string, Set<string>>()

    get(
        authorId: QzoneId,
        postId: QzoneId,
        exactIdentity?: string
    ): ProtocolPost | undefined {
        const identities = this.#references.get(referenceKey(authorId, postId))
        if (!exactIdentity && identities && identities.size > 1) {
            throw new QzoneValidationError(
                '动态 ID 对应多个上传批次，请传入 listFeeds 返回的完整动态对象'
            )
        }
        const identity = exactIdentity ?? identities?.values().next().value
        const post = identity ? this.#posts.get(identity) : undefined
        if (identity && post) {
            this.#posts.delete(identity)
            this.#posts.set(identity, post)
        }
        return post
    }

    set(post: ProtocolPost): void {
        const identity = postIdentity(post)
        const reference = referenceKey(post.authorId, post.id)
        const identities = this.#references.get(reference) ?? new Set<string>()
        // A type correction replaces the former entry; album batches coexist.
        for (const previous of identities) {
            if (this.#posts.get(previous)?.action.appId !== post.action.appId) {
                this.#posts.delete(previous)
                identities.delete(previous)
            }
        }
        this.#posts.delete(identity)
        this.#posts.set(identity, post)
        identities.add(identity)
        this.#references.set(reference, identities)
        this.#prune()
    }

    setPage(page: ProtocolFeedPage): void {
        for (const post of page.items) {
            const current = this.get(post.authorId, post.id, postIdentity(post))
            this.set(
                current?.commentsComplete && !post.commentsComplete
                    ? Object.freeze({
                          ...post,
                          commentCount: Math.max(
                              post.commentCount,
                              current.commentCount
                          ),
                          comments: current.comments,
                          commentsComplete: true,
                          commentSnapshotPresent: current.commentSnapshotPresent
                      })
                    : post
            )
        }
    }

    delete(authorId: QzoneId, postId: QzoneId): void {
        const reference = referenceKey(authorId, postId)
        for (const identity of this.#references.get(reference) ?? []) {
            this.#posts.delete(identity)
        }
        this.#references.delete(reference)
    }

    clear(): void {
        this.#posts.clear()
        this.#references.clear()
    }

    #prune(): void {
        while (this.#posts.size > MAX_POST_CACHE_ENTRIES) {
            const oldestIdentity = this.#posts.keys().next().value
            if (!oldestIdentity) {
                return
            }
            const post = this.#posts.get(oldestIdentity)
            this.#posts.delete(oldestIdentity)
            if (post) {
                const reference = referenceKey(post.authorId, post.id)
                const identities = this.#references.get(reference)
                identities?.delete(oldestIdentity)
                if (!identities?.size) {
                    this.#references.delete(reference)
                }
            }
        }
    }
}

export function postIdentity(
    post: Pick<ProtocolPost, 'authorId' | 'id'> & {
        readonly action: Pick<ProtocolPost['action'], 'appId' | 'albumComments'>
    }
): string {
    const target = post.action.albumComments
    const albumKey = target
        ? `${target.albumId}\u0000${target.kind === 'batch' ? `batch:${target.batchId}` : `video:${target.photoId}`}`
        : ''
    return `${referenceKey(post.authorId, post.id)}\u0000${post.action.appId}\u0000${albumKey}`
}

function referenceKey(authorId: QzoneId, postId: QzoneId): string {
    return `${authorId}\u0000${postId}`
}
