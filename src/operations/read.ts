import {
    type QzoneError,
    QzoneAuthError,
    QzoneParseError,
    QzonePermissionError,
    QzoneRateLimitError,
    QzoneRequestError
} from '../errors.js'
import {
    activeFeedsEndpoint,
    albumCommentsEndpoint,
    videoIndexEndpoint,
    h5DetailEndpoint,
    indexEndpoint,
    legacyDetailEndpoint,
    legacyFeedsEndpoint,
    notificationsEndpoint,
    profileEndpoint,
    profileFeedsEndpoint,
    recentFeedsEndpoint,
    updateCountsEndpoint
} from '../protocol/endpoints.js'
import { isVideoPlayer, normalizeRemoteUrl } from '../protocol/media-url.js'
import { parseFeedPage } from '../protocol/feed.js'
import { parseIndexPageHtml, parseProfilePageHtml } from '../protocol/page.js'
import { assertPayloadSuccess } from '../protocol/payload.js'
import { parseNotifications, parseUpdateCounts } from '../protocol/updates.js'
import {
    albumTopic,
    type AlbumCommentTarget,
    type ProtocolFeedPage,
    type ProtocolPost
} from '../protocol/types.js'
import {
    parseAlbumCommentPage,
    type AlbumCommentPage
} from '../protocol/album-comments.js'
import type { SessionState } from '../session/session.js'
import type { QzoneId } from '../types.js'
import type { FetchTransport } from '../transport/fetch-transport.js'
import { isRedirectStatus } from '../transport/redirect.js'
import type {
    TransportEndpoint,
    TransportParameters,
    TransportRequestOptions
} from '../transport/types.js'
import { asRecords, toText } from '../protocol/value.js'

export interface LegacyPagePosition {
    readonly page: number
    readonly beginTime: number
    readonly pageSize: number
}

type ReadRequestOptions = Pick<
    TransportRequestOptions,
    'signal' | 'suppressFailureLog'
>

export class QzoneReadApi {
    constructor(
        private readonly session: SessionState,
        private readonly transport: FetchTransport
    ) {}

    async #payload(
        endpoint: TransportEndpoint,
        query: TransportParameters,
        options: ReadRequestOptions
    ) {
        const payload = await this.transport.requestData(endpoint, {
            query,
            ...options
        })
        try {
            assertPayloadSuccess(payload, endpoint.id)
            return payload
        } catch (error) {
            if (
                (endpoint.id === 'feed.legacy' ||
                    endpoint.id === 'post.detail.legacy') &&
                error instanceof QzoneAuthError &&
                error.context?.serviceCode === -3000 &&
                !this.session.getCookie('p_skey')
            ) {
                const hint =
                    '当前会话缺少 p_skey，请重新获取包含 p_skey 的 QQ 空间 Cookie。'
                throw new QzoneAuthError(`${error.message}；${hint}`, {
                    cause: error,
                    context: { ...error.context, hint }
                })
            }
            throw error
        }
    }

    async videoUrls(
        author: string,
        ids: readonly string[],
        signal?: AbortSignal
    ) {
        const found = new Map<string, string>()
        const wanted = new Set(ids)
        const endpoint = videoIndexEndpoint(author)
        const count = 50
        const seen = new Set<string>()
        for (let start = 0; found.size < wanted.size; start += count) {
            const payload = await this.transport.requestData(endpoint, {
                query: {
                    uin: this.session.accountId,
                    hostUin: author,
                    appid: 4,
                    getMethod: 2,
                    start,
                    count,
                    need_old: 1,
                    getUserInfo: 1,
                    inCharset: 'utf-8',
                    outCharset: 'utf-8',
                    format: 'json'
                },
                signal
            })
            const { data } = assertPayloadSuccess(payload, endpoint.id)
            const rows = asRecords(data?.Videos)
            const before = seen.size
            for (const row of rows) {
                const id = toText(row.vid)
                seen.add(id)
                if (!wanted.has(id)) continue
                const url = normalizeRemoteUrl(row.url)
                if (url && !isVideoPlayer(url)) found.set(id, url)
            }
            if (rows.length < count || seen.size === before) break
        }
        return found
    }

    async #updateData(
        endpoint: TransportEndpoint,
        query: TransportParameters,
        signal?: AbortSignal
    ) {
        const payload = await this.transport.requestData(endpoint, {
            query,
            signal
        })
        const { data } = assertPayloadSuccess(payload, endpoint.id)
        if (!data)
            throw new QzoneParseError('缺少空间更新数据', {
                context: { endpoint: endpoint.id }
            })
        return data
    }

    async updateCounts(signal?: AbortSignal) {
        const data = await this.#updateData(
            updateCountsEndpoint(),
            { format: 'json' },
            signal
        )
        return parseUpdateCounts(data)
    }

    async notifications(cursor: string | undefined, signal: AbortSignal) {
        const data = await this.#updateData(
            notificationsEndpoint(),
            {
                res_type: 1,
                refresh_type: cursor ? 2 : 1,
                res_attach: cursor,
                format: 'json'
            },
            signal
        )
        return parseNotifications(data)
    }

    async index(
        accountId: QzoneId,
        cursor: string,
        options: ReadRequestOptions
    ) {
        if (cursor) {
            const payload = await this.#payload(
                activeFeedsEndpoint(accountId),
                { attach_info: cursor },
                options
            )
            return parseFeedPage(payload)
        }
        const response = await this.transport.request(
            indexEndpoint(accountId),
            options
        )
        const page = parseIndexPageHtml(response.text)
        await this.session.setToken(accountId, page.token)
        return parseFeedPage(page.feed)
    }

    async profile(
        userId: QzoneId,
        cursor: string,
        options: ReadRequestOptions
    ) {
        if (cursor) {
            const payload = await this.#payload(
                profileFeedsEndpoint(userId),
                {
                    hostuin: userId,
                    res_attach: cursor,
                    res_type: 2,
                    refresh_type: 2,
                    format: 'json'
                },
                options
            )
            return parseFeedPage(payload, userId)
        }
        const response = await this.transport.request(profileEndpoint(userId), {
            query: { hostuin: userId, starttime: 0 },
            ...options
        })
        const page = parseProfilePageHtml(response.text)
        await this.session.setToken(userId, page.token)
        return parseFeedPage(page.feed, userId)
    }

    async legacyFeeds(
        userId: QzoneId,
        position: LegacyPagePosition,
        options: ReadRequestOptions
    ): Promise<ProtocolFeedPage> {
        const payload = await this.#payload(
            legacyFeedsEndpoint(userId),
            {
                uin: userId,
                hostUin: userId,
                pos: (position.page - 1) * position.pageSize,
                num: position.pageSize,
                replynum: 100,
                callback: '_preloadCallback',
                code_version: 1,
                format: 'json',
                need_comment: 1,
                need_private_comment: 1
            },
            options
        )
        return parseFeedPage(payload, userId)
    }

    async recentFeeds(
        accountId: QzoneId,
        position: LegacyPagePosition,
        signal?: AbortSignal
    ): Promise<ProtocolFeedPage> {
        const payload = await this.#payload(
            recentFeedsEndpoint(accountId),
            {
                uin: accountId,
                scope: 0,
                view: 1,
                filter: 'all',
                flag: 1,
                applist: 'all',
                pagenum: position.page,
                aisortEndTime: 0,
                aisortOffset: 0,
                aisortBeginTime: 0,
                begintime: position.beginTime,
                format: 'json',
                useutf8: 1,
                outputhtmlfeed: 1
            },
            { signal }
        )
        return parseFeedPage(payload)
    }

    legacyDetail(
        authorId: QzoneId,
        postId: QzoneId,
        signal?: AbortSignal
    ): Promise<unknown> {
        return this.#payload(
            legacyDetailEndpoint(authorId, postId),
            {
                uin: authorId,
                tid: postId,
                num: 20,
                pos: 0,
                not_trunc_con: 1,
                format: 'json'
            },
            { signal, suppressFailureLog: shouldFallbackRead }
        )
    }

    h5Detail(post: ProtocolPost, signal?: AbortSignal): Promise<unknown> {
        return this.#payload(
            h5DetailEndpoint(post.authorId, post.id, post.action.appId),
            {
                cellid: post.id,
                uin: post.authorId,
                appid: post.action.appId,
                busi_param: serializeBusinessParameters(
                    post.action.businessParameters
                ),
                format: 'json',
                count: 20,
                refresh_type: 31,
                subid: post.action.batchId ?? ''
            },
            { signal }
        )
    }

    async albumComments(
        authorId: QzoneId,
        target: AlbumCommentTarget,
        start: number,
        num: number | undefined,
        signal?: AbortSignal
    ): Promise<AlbumCommentPage> {
        const endpoint = albumCommentsEndpoint(authorId)
        const cmtType = target.kind === 'batch' ? 4 : 0
        const payload = await this.transport.requestData(endpoint, {
            query: {
                uin: this.session.accountId,
                hostUin: authorId,
                topicId: albumTopic(target),
                albumId: target.albumId,
                batchId: target.kind === 'batch' ? target.batchId : undefined,
                cmtType,
                start,
                num,
                order: 1,
                format: 'jsonp',
                plat: 'qzone',
                ref: 'photo',
                inCharset: 'utf-8',
                outCharset: 'utf-8',
                need_private_comment: 1
            },
            signal
        })
        return parseAlbumCommentPage(payload)
    }

    async ensureToken(
        userId: QzoneId,
        signal?: AbortSignal
    ): Promise<ProtocolFeedPage | null> {
        if (this.session.getToken(userId)) {
            return null
        }
        return userId === this.session.accountId
            ? this.index(userId, '', { signal })
            : this.profile(userId, '', { signal })
    }

    logReadFallback(
        endpoint: string,
        fallbackEndpoint: string,
        error: QzoneError
    ): void {
        this.transport.logReadFallback(endpoint, fallbackEndpoint, error)
    }
}

export function shouldFallbackRead(error: unknown): error is QzoneError {
    if (error instanceof QzoneParseError) {
        return true
    }
    if (
        error instanceof QzonePermissionError ||
        error instanceof QzoneRateLimitError
    ) {
        return true
    }
    if (!(error instanceof QzoneRequestError)) {
        return false
    }
    const status = error.context?.statusCode ?? 0
    return isRedirectStatus(status) || status >= 500
}

function serializeBusinessParameters(
    value: Readonly<Record<string, unknown>>
): string {
    // 移动端先拼接原始键值对，再将整串作为一个查询参数编码。
    return Object.entries(value)
        .map(([key, item]) => `${key}=${String(item)}`)
        .join('&')
}
