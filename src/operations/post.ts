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
    FeedPage,
    GetPostOptions,
    PostReference,
    PostTarget,
    QzoneId,
    QzonePost
} from '../types.js'
import { PostCache } from './post-cache.js'
import { QzoneReadApi, shouldFallbackRead } from './read.js'

export interface PostLookup {
    readonly base: ProtocolPost
    readonly cached?: ProtocolPost
    readonly key: string | undefined
}

export class PostOperations {
    constructor(
        private readonly read: QzoneReadApi,
        private readonly cache: PostCache
    ) {}

    async getPost({
        post,
        videos,
        comments,
        signal
    }: GetPostOptions): Promise<QzonePost> {
        const detail = await this.resolvePost(this.locate(post), signal)
        const snapshot =
            comments === 'all'
                ? await this.withComments(detail, signal)
                : detail
        if (videos === 'cover') return toPublicPost(snapshot, videos)
        return this.#withVideoUrls(snapshot, signal)
    }

    async withComments(
        post: ProtocolPost,
        signal?: AbortSignal
    ): Promise<ProtocolPost> {
        return post.action.albumComments
            ? readAllAlbumComments(this.read, post, signal)
            : post
    }

    async getPublishedDetail(
        target: PostReference
    ): Promise<ProtocolPost | null> {
        const raw = await this.#readDetail(this.locate(target).base)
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
        const urls = await this.read.videoUrls(post.authorId, missing, signal)
        return toPublicPost({
            ...post,
            media: post.media.map((m) => {
                if (m.kind !== 'video' || m.url || !m.id) return m
                const url = urls.get(m.id)
                return url ? Object.freeze({ ...m, url }) : m
            })
        })
    }

    locate(post: PostTarget): PostLookup {
        const target = normalizePostTarget(post)
        const { authorId, id, key } = target
        const cached = this.cache.get(authorId, id, key)
        if (cached)
            return { base: cached, cached, key: key ?? postIdentity(cached) }
        return { base: protocolPostFromTarget(target), key }
    }

    fromPage({ base, key }: PostLookup, page: FeedPage) {
        const post = this.cache.get(base.authorId, base.id, key)
        if (!post) return
        const identity = key ?? postIdentity(post)
        if (page.items.some((item) => item.key === identity)) return post
    }

    async resolvePost(
        { base, key }: PostLookup,
        signal?: AbortSignal
    ): Promise<ProtocolPost> {
        const merged = mergeProtocolPost(
            base,
            await this.#readDetail(base, signal)
        )
        if (key !== undefined && merged.action.appId !== base.action.appId)
            throw new QzoneParseError('详情返回的动态类型与引用不一致', {
                context: { operation: 'post.detail' }
            })
        this.cache.set(merged)
        return merged
    }

    async #readDetail(post: ProtocolPost, signal?: AbortSignal) {
        if (post.action.appId === 311) {
            try {
                return await this.#detailResponse(
                    post,
                    this.read.legacyDetail(post.authorId, post.id, signal)
                )
            } catch (error) {
                if (!shouldFallbackRead(error)) throw error
                this.read.logReadFallback(
                    'post.detail.legacy',
                    'post.detail.h5',
                    error
                )
            }
        }
        const tokenPage = await this.read.ensureToken(post.authorId, signal)
        if (tokenPage) this.cache.setPage(tokenPage)
        return this.#detailResponse(post, this.read.h5Detail(post, signal))
    }

    async #detailResponse(post: ProtocolPost, request: Promise<unknown>) {
        let value: unknown
        try {
            value = await request
        } catch (error) {
            const context =
                error instanceof QzoneRequestError ? error.context : undefined
            if (context?.statusCode !== 404 && context?.serviceCode !== -8)
                throw error
            this.cache.delete(post)
            const { endpoint, statusCode, serviceCode, retryCount } = context
            throw new QzoneNotFoundError('QQ 空间动态不存在', {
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
        const detail = findPostDetail(value, post)
        if (!detail) {
            throw new QzoneParseError('QQ 空间详情响应缺少目标动态', {
                context: { operation: 'post.detail' }
            })
        }
        return detail
    }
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
    const display = 'author' in post ? post : undefined
    if (display && display.author?.id !== authorId)
        throw new QzoneValidationError('动态作者信息与 authorId 不一致')
    return { id, authorId, location, key: post.key, display }
}

export function normalizeAccountId(value: unknown, label: string): QzoneId {
    const normalized = typeof value === 'string' ? value.trim() : ''
    if (!/^\d+$/u.test(normalized)) {
        throw new QzoneValidationError(`${label}必须是十进制数字字符串`)
    }
    return normalized
}

function protocolPostFromTarget({
    id,
    authorId,
    location,
    key,
    display
}: ReturnType<typeof normalizePostTarget>): ProtocolPost {
    const parsed = parseProtocolPost({
        fid: id,
        hostuin: authorId,
        appid: location?.appId ?? (display?.share ? 202 : 311)
    })
    const base = location
        ? { ...parsed, action: { ...parsed.action, ...location } }
        : parsed
    if (!location && key !== undefined && postIdentity(base) !== key)
        throw new QzoneValidationError('动态标识与定位引用不一致')
    if (!display) return base
    // 跨实例只补展示字段，写入所需的时间、点赞状态和评论必须来自当前实例的读取。
    return Object.freeze({
        ...base,
        authorNickname: display.author.nickname,
        ...(display.author.avatarUrl
            ? { authorAvatarUrl: display.author.avatarUrl }
            : {}),
        content: display.content,
        likeCount: display.likeCount,
        commentCount: display.commentCount,
        media: Object.freeze([...display.media]),
        ...(display.share ? { share: Object.freeze({ ...display.share }) } : {})
    })
}
