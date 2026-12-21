import { postIdentity } from '../protocol/types.js'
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
        if (!identities) return
        if (!exactIdentity && identities.size > 1) {
            throw new QzoneValidationError(
                '动态 ID 对应多个上传批次，请传入 listFeeds 返回的完整动态对象'
            )
        }
        const identity = exactIdentity ?? identities.values().next().value!
        if (!identities.has(identity)) return
        const post = this.#posts.get(identity)!
        this.#posts.delete(identity)
        this.#posts.set(identity, post)
        return post
    }

    set(post: ProtocolPost): void {
        const identity = postIdentity(post)
        const reference = referenceKey(post.authorId, post.id)
        const identities = this.#references.get(reference) ?? new Set<string>()
        // 同一引用只保存一种动态类型，属于同一相册的多个上传批次可以共存。
        const first = identities.values().next().value
        if (
            first &&
            this.#posts.get(first)!.action.appId !== post.action.appId
        ) {
            for (const previous of identities) this.#posts.delete(previous)
            identities.clear()
        }
        this.#posts.delete(identity)
        this.#posts.set(identity, post)
        identities.add(identity)
        this.#references.set(reference, identities)
        if (this.#posts.size > MAX_POST_CACHE_ENTRIES) {
            this.delete(this.#posts.values().next().value!)
        }
    }

    setPage(page: ProtocolFeedPage): void {
        for (const post of page.items) {
            const current = this.#posts.get(postIdentity(post))
            this.set(
                current?.commentsComplete &&
                    !post.commentsComplete &&
                    post.commentCount <= current.commentCount
                    ? Object.freeze({
                          ...post,
                          commentCount: current.commentCount,
                          comments: current.comments,
                          commentsComplete: true
                      })
                    : post
            )
        }
    }

    delete(post: ProtocolPost): void {
        const reference = referenceKey(post.authorId, post.id)
        const identity = postIdentity(post)
        if (!this.#posts.delete(identity)) return
        const identities = this.#references.get(reference)!
        identities.delete(identity)
        if (!identities.size) this.#references.delete(reference)
    }

    clear(): void {
        this.#posts.clear()
        this.#references.clear()
    }
}

function referenceKey(authorId: QzoneId, postId: QzoneId): string {
    return `${authorId}\u0000${postId}`
}
