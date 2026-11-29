import { QzoneValidationError } from '../errors.js'
import { FeedCursorStore } from '../internal/cursor.js'
import { commentKey } from '../protocol/comment.js'
import type { SessionState } from '../session/session.js'
import type {
    CommentPage,
    ListCommentsOptions,
    QzoneComment
} from '../types.js'
import { PostOperations } from './post.js'
import { postIdentity } from './post-cache.js'
import { QzoneReadApi } from './read.js'

const COMMENT_PAGE_SIZE = 20
const DEFAULT_COMMENT_LIMIT = 50
const MAX_COMMENT_LIMIT = 100

interface CommentState {
    readonly start: number
    readonly offset: number
    readonly items: readonly QzoneComment[]
    readonly finished: boolean
    readonly rootCount: number
    readonly total: number | null
    readonly combined: number | null
}

const EMPTY_STATE: CommentState = Object.freeze({
    start: 0,
    offset: 0,
    items: Object.freeze([]),
    finished: false,
    rootCount: 0,
    total: null,
    combined: null
})

export class CommentOperations {
    readonly #session: SessionState
    readonly #read: QzoneReadApi
    readonly #posts: PostOperations
    readonly #cursors = new FeedCursorStore<CommentState>()

    constructor(
        session: SessionState,
        read: QzoneReadApi,
        posts: PostOperations
    ) {
        this.#session = session
        this.#read = read
        this.#posts = posts
    }

    async listComments({
        post,
        limit,
        cursor,
        signal
    }: ListCommentsOptions): Promise<CommentPage> {
        const normalizedLimit = normalizeLimit(limit)
        const detail = await this.#posts.resolvePost(post, signal)
        const target = detail.action.albumComments
        if (detail.action.appId !== 4 || !target) {
            throw new QzoneValidationError(
                '评论分页仅支持具有评论定位的相册动态，其他动态请读取 getPost 返回的评论快照',
                { context: { operation: 'post.comments' } }
            )
        }
        const context = {
            accountId: this.#session.accountId ?? '',
            scope: 'comments' as const,
            targetId: postIdentity(detail)
        }
        let state = cursor
            ? this.#cursors.read(cursor, context, normalizedLimit)
            : EMPTY_STATE
        let complete = state.finished
        let failed = false
        while (
            state.items.length - state.offset < normalizedLimit &&
            !complete &&
            !failed
        ) {
            const page = await this.#read.albumComments(
                detail.authorId,
                target,
                state.start,
                signal
            )
            const items = [...state.items]
            let addedRoots = 0
            for (const comment of page.items) {
                const key = commentKey(comment)
                if (items.some((item) => commentKey(item) === key)) continue
                items.push(comment)
                if (comment.kind === 'comment') addedRoots++
            }
            const total = state.total ?? page.reportedCount
            const combined = state.combined ?? page.combined
            const rootCount = state.rootCount + addedRoots
            failed =
                total === null ||
                total !== page.reportedCount ||
                combined !== page.combined ||
                rootCount > total ||
                page.rowCount !== page.rootCount ||
                addedRoots !== page.rootCount
            complete =
                !failed &&
                rootCount === total &&
                (items.length === combined ||
                    (total === 0 && items.length === 0 && combined === null))
            failed ||= !complete && page.rowCount < COMMENT_PAGE_SIZE
            state = {
                start: state.start + COMMENT_PAGE_SIZE,
                offset: state.offset,
                items,
                finished: complete,
                rootCount,
                total,
                combined
            }
        }
        const items = state.items.slice(
            state.offset,
            state.offset + normalizedLimit
        )
        const offset = state.offset + items.length
        complete &&= offset === state.items.length
        return Object.freeze({
            items: Object.freeze(items),
            commentCount: state.total ?? state.rootCount,
            complete,
            nextCursor:
                !complete && !failed && items.length > 0
                    ? this.#cursors.create(
                          context,
                          {
                              source: 'album-comments',
                              backendCursor: '',
                              page: state.start / COMMENT_PAGE_SIZE,
                              beginTime: 0,
                              pageSize: normalizedLimit
                          },
                          { ...state, offset }
                      )
                    : null
        })
    }

    clear(): void {
        this.#cursors.clear()
    }
}

function normalizeLimit(value: number | undefined): number {
    const limit = value ?? DEFAULT_COMMENT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_COMMENT_LIMIT) {
        throw new QzoneValidationError(
            `评论列表 limit 必须是 1 到 ${MAX_COMMENT_LIMIT} 的整数`
        )
    }
    return limit
}
