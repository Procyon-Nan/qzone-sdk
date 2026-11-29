import { readAllAlbumComments } from './comments.js'
import {
    QzoneNotFoundError,
    QzoneParseError,
    QzoneRequestError,
    QzoneValidationError
} from '../errors.js'
import {
    findPostDetail,
    mergeProtocolPost,
    parseProtocolPost
} from '../protocol/post.js'
import type { ProtocolPost } from '../protocol/types.js'
import { postIdentity, readLocator, toPublicPost } from '../protocol/types.js'
import type {
    GetPostOptions,
    PostReference,
    PostTarget,
    QzoneId,
    QzonePost
} from '../types.js'
import { PostCache } from './post-cache.js'
import { QzoneReadApi, shouldFallbackRead } from './read.js'

export class PostOperations {
    readonly #read: QzoneReadApi
    readonly #cache: PostCache

    constructor(read: QzoneReadApi, cache: PostCache) {
        this.#read = read
        this.#cache = cache
    }

    async getPost({
        post,
        comments,
        signal
    }: GetPostOptions): Promise<QzonePost> {
        const detail = await this.resolvePost(post, signal, true)
        const snapshot =
            comments === 'all'
                ? await this.withComments(detail, signal)
                : detail
        return this.#withVideoUrls(snapshot, signal)
    }

    async withComments(
        post: ProtocolPost,
        signal?: AbortSignal
    ): Promise<ProtocolPost> {
        return post.action.albumComments
            ? readAllAlbumComments(this.#read, post, signal)
            : post
    }

    async getPublishedDetail(
        target: PostReference
    ): Promise<ProtocolPost | null> {
        const base =
            this.#cache.get(target.authorId, target.id) ??
            protocolPostFromTarget(target, normalizePostTarget(target))
        const raw = await this.#readDetail(base)
        const detail = parseProtocolPost(raw, '', 'detail')
        if (detail.id !== target.id || detail.authorId !== target.authorId)
            return null
        return detail
    }

    async #withVideoUrls(
        post: ProtocolPost,
        signal?: AbortSignal
    ): Promise<QzonePost> {
        const missing = post.media.flatMap((m) =>
            m.kind === 'video' && !m.url && m.id ? [m.id] : []
        )
        if (!missing.length) return toPublicPost(post)
        const urls = await this.#read.videoUrls(post.authorId, missing, signal)
        return toPublicPost({
            ...post,
            media: post.media.map((m) => {
                if (m.kind !== 'video' || m.url || !m.id) return m
                const url = urls.get(m.id)
                return url ? Object.freeze({ ...m, url }) : m
            })
        })
    }

    getCachedPost(post: PostTarget): ProtocolPost | undefined {
        const target = normalizePostTarget(post)
        return this.#cache.get(target.authorId, target.id, post.key)
    }

    async resolvePost(
        post: PostTarget,
        signal?: AbortSignal,
        refresh = false
    ): Promise<ProtocolPost> {
        const target = normalizePostTarget(post)
        const cached = this.#cache.get(target.authorId, target.id, post.key)
        if (cached && !refresh) {
            return cached
        }
        const base = cached ?? protocolPostFromTarget(post, target)
        const merged = mergeProtocolPost(
            base,
            await this.#readDetail(base, signal)
        )
        this.#cache.set(merged)
        return merged
    }

    async #readDetail(base: ProtocolPost, signal?: AbortSignal) {
        if (base.action.appId === 311) {
            try {
                return await this.#legacyDetail(base, signal)
            } catch (error) {
                if (!shouldFallbackRead(error)) throw error
                this.#read.logReadFallback(
                    'post.detail.legacy',
                    'post.detail.h5',
                    error
                )
            }
        }
        return this.#h5Detail(base, signal)
    }

    deleteCachedPost(post: ProtocolPost): void {
        this.#cache.delete(post)
    }

    async #legacyDetail(
        target: ProtocolPost,
        signal?: AbortSignal
    ): Promise<NonNullable<ReturnType<typeof findPostDetail>>> {
        try {
            const detail = await this.#read.legacyDetail(
                target.authorId,
                target.id,
                {
                    signal,
                    fallback: true
                }
            )
            return requirePostDetail(detail, target)
        } catch (error) {
            throw this.#mapDetailError(error, target)
        }
    }

    async #h5Detail(
        post: ProtocolPost,
        signal?: AbortSignal
    ): Promise<NonNullable<ReturnType<typeof findPostDetail>>> {
        const tokenPage = await this.#read.ensureToken(post.authorId, signal)
        if (tokenPage) {
            this.#cache.setPage(tokenPage)
        }
        try {
            const detail = await this.#read.h5Detail(post, signal)
            return requirePostDetail(detail, post)
        } catch (error) {
            throw this.#mapDetailError(error, post)
        }
    }

    #mapDetailError(error: unknown, target: ProtocolPost): unknown {
        if (!isNotFoundResponse(error)) {
            return error
        }
        this.#cache.delete(target)
        const { endpoint, statusCode, serviceCode, retryCount } =
            error.context ?? {}
        return new QzoneNotFoundError('QQ 空间动态不存在', {
            cause: error,
            context: {
                operation: 'post.detail',
                endpoint,
                statusCode,
                serviceCode,
                retryCount
            }
        })
    }
}

function isNotFoundResponse(error: unknown): error is QzoneRequestError {
    return (
        error instanceof QzoneRequestError &&
        (error.context?.statusCode === 404 || error.context?.serviceCode === -8)
    )
}

function normalizePostTarget(post: PostTarget) {
    if (!post || typeof post !== 'object') {
        throw new QzoneValidationError('动态引用不能为空')
    }
    const id = typeof post.id === 'string' ? post.id.trim() : ''
    if (!id) {
        throw new QzoneValidationError('动态 ID 不能为空')
    }
    const authorId = normalizeAccountId(post.authorId, '动态作者账号')
    const location = readLocator(post)
    if (
        location &&
        postIdentity({ id, authorId, action: location }) !== post.key
    )
        throw new QzoneValidationError('动态标识与定位引用不一致')
    if (isPublicPost(post) && post.author.id !== authorId)
        throw new QzoneValidationError('动态作者信息与 authorId 不一致')
    return { id, authorId, location }
}

function normalizeAccountId(value: unknown, label: string): QzoneId {
    const normalized = typeof value === 'string' ? value.trim() : ''
    if (!/^\d+$/u.test(normalized)) {
        throw new QzoneValidationError(`${label}必须是十进制数字字符串`)
    }
    return normalized
}

function protocolPostFromTarget(
    post: PostTarget,
    target: ReturnType<typeof normalizePostTarget>
): ProtocolPost {
    const { location } = target
    const parsed = parseProtocolPost({
        fid: target.id,
        hostuin: target.authorId,
        appid: location?.appId ?? (isPublicPost(post) && post.share ? 202 : 311)
    })
    const base = location
        ? { ...parsed, action: { ...parsed.action, ...location } }
        : parsed
    if (!location && post.key !== undefined && postIdentity(base) !== post.key)
        throw new QzoneValidationError('动态标识与定位引用不一致')
    if (!isPublicPost(post)) {
        return base
    }
    return Object.freeze({
        ...base,
        authorNickname: post.author.nickname,
        ...(post.author.avatarUrl
            ? { authorAvatarUrl: post.author.avatarUrl }
            : {}),
        content: post.content,
        createdAt: post.createdAt,
        likeCount: post.likeCount,
        commentCount: post.commentCount,
        liked: post.liked,
        media: Object.freeze([...post.media]),
        ...(post.share ? { share: Object.freeze({ ...post.share }) } : {}),
        comments: Object.freeze([...post.comments]),
        commentsComplete: post.commentsComplete,
        commentSnapshotPresent: true
    })
}

function isPublicPost(post: PostTarget): post is QzonePost {
    return (
        'author' in post &&
        typeof post.author === 'object' &&
        post.author !== null
    )
}

function requirePostDetail(
    value: unknown,
    target: { readonly id: QzoneId; readonly authorId: QzoneId }
): NonNullable<ReturnType<typeof findPostDetail>> {
    const record = findPostDetail(value, target)
    if (!record) {
        throw new QzoneParseError('QQ 空间详情响应缺少目标动态', {
            context: { operation: 'post.detail' }
        })
    }
    return record
}
