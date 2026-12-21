import { QzoneValidationError } from '../errors.js'
import { CursorStore } from '../internal/cursor.js'
import type { ProtocolFeedPage, ProtocolPost } from '../protocol/types.js'
import { postIdentity, toPublicPost } from '../protocol/types.js'
import type { SessionState } from '../session/session.js'
import { throwIfAborted } from '../transport/abort.js'
import type { FeedPage, FeedScope, ListFeedsOptions } from '../types.js'
import { normalizeAccountId } from './post.js'
import { PostCache } from './post-cache.js'
import {
    QzoneReadApi,
    shouldFallbackRead,
    type LegacyPagePosition
} from './read.js'

const DEFAULT_FEED_LIMIT = 10
const MAX_FEED_LIMIT = 20
const MAX_PAGE_ROUNDS = 6

type FeedSource = 'feed.index' | 'feed.profile' | 'feed.legacy' | 'feed.recent'

export interface BackendPosition extends LegacyPagePosition {
    readonly source: FeedSource
    readonly backendCursor: string
}

interface FeedState {
    readonly position: BackendPosition | null
    readonly pending: readonly ProtocolPost[]
    readonly seenItems: ReadonlySet<string>
    readonly visitedCursors: ReadonlySet<string>
}

export class FeedOperations {
    readonly #cursors = new CursorStore<FeedState>()

    constructor(
        private readonly session: SessionState,
        private readonly read: QzoneReadApi,
        private readonly cache: PostCache
    ) {}

    async listFeeds(options: ListFeedsOptions): Promise<FeedPage> {
        const limit = normalizeLimit(options.limit)
        const { scope, signal, cursor, userId } = options
        const targetId = this.#targetId(scope, userId)
        throwIfAborted(signal)
        const context = `${scope}:${targetId}`
        const state = cursor ? this.#cursors.read(cursor, context) : undefined
        const items = state ? [...state.pending] : []
        const seenItems = new Set(state?.seenItems)
        const visitedCursors = new Set(state?.visitedCursors)
        let position = state ? state.position : initialPosition(scope, limit)

        for (
            let round = 0;
            position && items.length < limit && round < MAX_PAGE_ROUNDS;
            round++
        ) {
            const page = await this.#fetchPage(
                position,
                scope,
                targetId,
                signal
            )
            const before = items.length
            for (const post of page.items) {
                const identity = postIdentity(post)
                if (seenItems.has(identity)) continue
                seenItems.add(identity)
                items.push(post)
            }
            position = page.nextCursor
            if (page.items.length && before === items.length) position = null
            if (position?.backendCursor) {
                if (visitedCursors.has(position.backendCursor)) position = null
                else visitedCursors.add(position.backendCursor)
            }
            if (position?.source === 'feed.recent') break
        }

        const pending = items.splice(limit)
        return Object.freeze({
            items: Object.freeze(items.map(toPublicPost)),
            nextCursor:
                pending.length || position
                    ? this.#cursors.create(context, {
                          position,
                          pending,
                          seenItems,
                          visitedCursors
                      })
                    : null
        })
    }

    /** 监听按后端自然页回看，遇到已处理的动态即可停止。 */
    async friendPage(
        position: BackendPosition | undefined,
        signal: AbortSignal
    ) {
        const page = await this.#fetchPage(
            position ?? initialPosition('friends', DEFAULT_FEED_LIMIT),
            'friends',
            this.#targetId('friends'),
            signal
        )
        return {
            items: page.items.map(toPublicPost),
            nextCursor: page.nextCursor
        }
    }

    clear(): void {
        this.#cursors.clear()
    }

    #targetId(scope: FeedScope, userId?: string): string {
        const accountId = this.session.accountId
        if (!accountId) throw new QzoneValidationError('当前 Session 缺少账号')
        if (!['self', 'profile', 'friends'].includes(scope))
            throw new QzoneValidationError('动态列表 scope 无效')
        if (scope !== 'profile' && userId !== undefined)
            throw new QzoneValidationError(`${scope} scope 不能提供 userId`)
        return scope === 'profile'
            ? normalizeAccountId(userId, '目标账号')
            : accountId
    }

    async #fetchPage(
        position: BackendPosition,
        scope: FeedScope,
        targetId: string,
        signal?: AbortSignal
    ): Promise<{
        items: readonly ProtocolPost[]
        nextCursor: BackendPosition | null
    }> {
        const { source, backendCursor } = position
        // 只有首屏可以切换数据源，后续位置只对原接口有效。
        const fallback =
            !backendCursor && position.page === 1
                ? fallbackSource(source, scope)
                : undefined
        const options = {
            signal,
            fallback: fallback ? (true as const) : undefined
        }
        let page: ProtocolFeedPage
        try {
            switch (source) {
                case 'feed.index':
                    page = backendCursor
                        ? await this.read.active(
                              targetId,
                              backendCursor,
                              signal
                          )
                        : await this.read.index(targetId, options)
                    break
                case 'feed.profile':
                    page = backendCursor
                        ? await this.read.profileMore(
                              targetId,
                              backendCursor,
                              signal
                          )
                        : await this.read.profile(targetId, options)
                    break
                case 'feed.legacy':
                    page = await this.read.legacyFeeds(
                        targetId,
                        position,
                        options
                    )
                    break
                case 'feed.recent':
                    page = await this.read.recentFeeds(
                        targetId,
                        position,
                        signal
                    )
                    break
            }
        } catch (error) {
            if (!fallback || !shouldFallbackRead(error)) throw error
            this.read.logReadFallback(source, fallback, error)
            return this.#fetchPage(
                { ...position, source: fallback },
                scope,
                targetId,
                signal
            )
        }
        this.cache.setPage(page)
        return {
            items: page.items,
            nextCursor: nextBackendPosition(position, page)
        }
    }
}

function fallbackSource(
    source: FeedSource,
    scope: FeedScope
): FeedSource | undefined {
    if (source === 'feed.index')
        return scope === 'friends' ? 'feed.recent' : 'feed.legacy'
    if (source === 'feed.profile') return 'feed.legacy'
    if (source === 'feed.legacy' && scope === 'self') return 'feed.recent'
}

function initialPosition(scope: FeedScope, pageSize: number): BackendPosition {
    return {
        source: scope === 'profile' ? 'feed.profile' : 'feed.index',
        backendCursor: '',
        page: 1,
        beginTime: 0,
        pageSize
    }
}

function nextBackendPosition(
    position: BackendPosition,
    page: ProtocolFeedPage
): BackendPosition | null {
    if (
        position.source === 'feed.index' ||
        position.source === 'feed.profile'
    ) {
        if (
            !page.hasMore ||
            !page.cursor ||
            page.cursor === position.backendCursor
        ) {
            return null
        }
        return { ...position, backendCursor: page.cursor }
    }
    if (position.source === 'feed.legacy') {
        const hasMore =
            page.items.length > 0 &&
            (page.hasMore || page.items.length >= position.pageSize)
        return hasMore ? { ...position, page: position.page + 1 } : null
    }

    const timestamps = page.items.flatMap((post) => {
        const timestamp = post.createdAt ? Date.parse(post.createdAt) : 0
        return timestamp > 0 ? [Math.floor(timestamp / 1_000)] : []
    })
    if (timestamps.length === 0) {
        return null
    }
    const beginTime = Math.min(...timestamps)
    return beginTime === position.beginTime
        ? null
        : { ...position, page: position.page + 1, beginTime }
}

function normalizeLimit(value: number | undefined): number {
    const limit = value ?? DEFAULT_FEED_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FEED_LIMIT) {
        throw new QzoneValidationError(
            `动态列表 limit 必须是 1 到 ${MAX_FEED_LIMIT} 的整数`
        )
    }
    return limit
}
