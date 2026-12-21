import { QzoneRequestError, QzoneValidationError } from '../errors.js'
import { serializeReplyDisplayMarker } from '../protocol/comment.js'
import {
    postIdentity,
    toPostReference,
    toPublicPost,
    type ProtocolPost
} from '../protocol/types.js'
import type { SessionState } from '../session/session.js'
import type {
    CommentMutationResult,
    CommentOptions,
    CommentReference,
    DeleteOwnPostOptions,
    LikeMutationResult,
    LikeOptions,
    PostMutationResult,
    PostTarget,
    QzoneComment,
    ReplyOptions
} from '../types.js'
import type { FeedOperations } from './feed.js'
import { normalizeAccountId, type PostOperations } from './post.js'
import { shouldFallbackRead } from './read.js'
import {
    mutationStatus,
    verifyComment,
    verifyDeleted,
    verifyLike
} from './verification.js'
import type { QzoneWriteApi } from './write.js'

export class MutationOperations {
    constructor(
        private readonly session: SessionState,
        private readonly write: QzoneWriteApi,
        private readonly posts: PostOperations,
        private readonly feeds: FeedOperations
    ) {}

    async comment(options: CommentOptions): Promise<CommentMutationResult> {
        const { post, content, signal } = checkedOptions(options)
        assertContent(content, '评论')
        const target = await this.#resolvePost(post, signal)
        return this.#writeComment(target, content, signal)
    }

    async reply(options: ReplyOptions): Promise<CommentMutationResult> {
        const { post, content, comment, signal } = checkedOptions(options)
        assertContent(content, '回复')
        const expected = normalizeReplyTarget(comment)
        const cached = this.posts.getCachedPost(post)
        if (
            cached &&
            cached.action.appId !== 4 &&
            expected.postKey === undefined
        ) {
            const matches = findComments(cached, expected)
            if (matches.length === 1)
                return this.#writeComment(cached, content, signal, matches[0])
        }
        let target =
            cached?.action.appId === 4
                ? cached
                : await this.#resolvePost(post, signal, true)
        if (target.action.appId === 4) {
            if (target.action.albumComments?.kind !== 'batch')
                throw new QzoneValidationError(
                    '当前仅支持回复已定位上传批次的相册评论'
                )
            if (expected.postKey !== postIdentity(target))
                throw new QzoneValidationError('请传入此上传批次返回的完整评论')
            target = await this.posts.withComments(target, signal)
            if (!target.commentsComplete)
                throw new QzoneValidationError(
                    '上传批次评论读取不完整，无法核实回复目标'
                )
        } else if (expected.postKey !== undefined) {
            throw new QzoneValidationError('评论不属于目标动态')
        }
        const matches = findComments(target, expected)
        if (matches.length > 1)
            throw new QzoneValidationError(
                '评论引用同时匹配多个层级，请传入完整 QzoneComment'
            )
        const matched = matches[0]
        if (!matched)
            throw new QzoneValidationError('无法从动态详情确认目标评论')
        return this.#writeComment(target, content, signal, matched)
    }

    async #writeComment(
        target: ProtocolPost,
        content: string,
        signal?: AbortSignal,
        reply?: QzoneComment
    ): Promise<CommentMutationResult> {
        let threadRoot: CommentReference | undefined
        let wireContent = content
        let replyToUserId: string | undefined
        if (reply?.kind === 'comment') {
            threadRoot = { id: reply.id, authorId: reply.author.id }
        } else if (reply) {
            if (!reply.threadRoot)
                throw new QzoneValidationError('二级评论缺少所属一级评论')
            if (!reply.author.nickname)
                throw new QzoneValidationError('二级评论目标缺少作者昵称')
            threadRoot = reply.threadRoot
            replyToUserId = reply.author.id
            wireContent = `${serializeReplyDisplayMarker(reply.author)} ${content}`
        }
        const sentAt = Date.now()
        const receipt = await this.write.comment(
            target,
            wireContent,
            threadRoot,
            signal
        )
        const authorId = this.session.accountId
        const comment = await verifyComment(
            this.posts,
            toPostReference(target),
            {
                authorId,
                content: content.trim(),
                threadRoot,
                replyToUserId,
                id: receipt?.id,
                sentAt
            }
        )
        const status = mutationStatus(receipt, Boolean(comment))
        if (comment) return Object.freeze({ ...status, comment })
        return Object.freeze({
            ...status,
            ...(receipt?.id
                ? { reference: Object.freeze({ id: receipt.id, authorId }) }
                : {})
        })
    }

    async setLike(
        options: LikeOptions,
        liked: boolean
    ): Promise<LikeMutationResult> {
        const { post, signal } = checkedOptions(options)
        const current = await this.#resolvePost(post, signal, true)
        if (current.liked === liked)
            return Object.freeze({
                outcome: 'already-applied',
                liked,
                post: toPublicPost(current)
            })
        const receipt = await this.write.setLike(current, liked, signal)
        const verified = await verifyLike(
            this.posts,
            this.feeds,
            toPostReference(current),
            liked
        )
        return Object.freeze({
            ...mutationStatus(receipt, Boolean(verified)),
            liked,
            ...(verified ? { post: verified } : {})
        })
    }

    async deleteOwnPost(
        options: DeleteOwnPostOptions
    ): Promise<PostMutationResult> {
        const { post, signal } = checkedOptions(options)
        const accountId = this.session.accountId
        const cached = this.posts.getCachedPost(post)
        if (post.authorId.trim() !== accountId)
            throw new QzoneValidationError('只能删除当前账号发布的动态')
        const target = cached?.createdAt
            ? cached
            : await this.#resolvePost(post, signal, true)
        if (target.authorId !== accountId)
            throw new QzoneValidationError('只能删除当前账号发布的动态')
        if (!target.createdAt)
            throw new QzoneValidationError('无法确认动态真实创建时间，拒绝删除')
        const createdAt = Math.floor(Date.parse(target.createdAt) / 1_000)
        const receipt = await this.write.deletePost(target, createdAt, signal)
        const reference = toPostReference(target)
        const deleted = await verifyDeleted(this.posts, reference)
        return Object.freeze({
            ...mutationStatus(receipt, Boolean(deleted)),
            reference
        })
    }

    async #resolvePost(
        post: PostTarget,
        signal?: AbortSignal,
        refresh = false
    ): Promise<ProtocolPost> {
        try {
            return await this.posts.resolvePost(post, signal, refresh)
        } catch (error) {
            if (
                !shouldFallbackRead(error) &&
                !(
                    error instanceof QzoneRequestError &&
                    error.context?.statusCode === 404
                )
            )
                throw error
            const userId = post.authorId.trim()
            const page = await this.feeds.listFeeds(
                userId === this.session.accountId
                    ? { scope: 'self', limit: 20, signal }
                    : { scope: 'profile', userId, limit: 20, signal }
            )
            const resolved = this.posts.getCachedPost(post)
            if (resolved) {
                const key = postIdentity(resolved)
                if (page.items.some((item) => item.key === key)) return resolved
            }
            throw error
        }
    }
}

function checkedOptions<T extends object>(options: T): T {
    if (!options || typeof options !== 'object')
        throw new QzoneValidationError('操作参数必须是对象')
    return options
}

function assertContent(value: string, label: string): void {
    if (typeof value !== 'string' || !value.trim())
        throw new QzoneValidationError(`${label}内容不能为空`)
}

function commentReference(
    value: CommentReference | QzoneComment
): CommentReference {
    if (!value || typeof value !== 'object')
        throw new QzoneValidationError('评论引用不能为空')
    const id = typeof value.id === 'string' ? value.id.trim() : ''
    if (!id) throw new QzoneValidationError('评论 ID 不能为空')
    return {
        id,
        authorId: normalizeAccountId(
            'author' in value ? value.author?.id : value.authorId,
            '评论作者账号'
        )
    }
}

interface ReplyTarget extends CommentReference {
    postKey?: string
    threadRoot?: CommentReference | null
}

function normalizeReplyTarget(value: ReplyOptions['comment']): ReplyTarget {
    const reference = commentReference(value)
    if (!('author' in value)) return reference
    const { kind, postKey, threadRoot } = value
    if (kind === 'comment') {
        if (threadRoot !== null)
            throw new QzoneValidationError('一级评论不能包含线程根引用')
        return { ...reference, postKey, threadRoot }
    }
    if (kind !== 'reply') throw new QzoneValidationError('评论节点类型无效')
    if (!threadRoot) throw new QzoneValidationError('二级评论缺少线程根引用')
    return { ...reference, postKey, threadRoot: commentReference(threadRoot) }
}

function findComments(
    post: ProtocolPost,
    { id, authorId, threadRoot }: ReplyTarget
) {
    return post.comments.filter((item) => {
        if (item.id !== id || item.author.id !== authorId) return false
        if (threadRoot === undefined) return true
        if (threadRoot === null) return item.kind === 'comment'
        return (
            item.threadRoot?.id === threadRoot.id &&
            item.threadRoot.authorId === threadRoot.authorId
        )
    })
}
