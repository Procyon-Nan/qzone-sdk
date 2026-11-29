import { describe, expect, it } from 'vitest'
import {
    QzoneAuthError,
    QzoneCancelledError,
    QzoneRequestError,
    QzoneValidationError
} from '../../src/index.js'
import { CommentOperations } from '../../src/operations/comments.js'
import { commentKey } from '../../src/protocol/comment.js'
import { PostCache } from '../../src/operations/post-cache.js'
import { PostOperations } from '../../src/operations/post.js'
import { QzoneReadApi } from '../../src/operations/read.js'
import { parseProtocolPost } from '../../src/protocol/post.js'
import { toPublicPost } from '../../src/protocol/types.js'
import { SessionState } from '../../src/session/session.js'
import { FetchTransport } from '../../src/transport/fetch-transport.js'
import { createFakeFetch, type FakeFetchStep } from '../support/fake-fetch.js'
import { jsonResponse, textResponse } from '../support/fixtures.js'

const POST = parseProtocolPost({
    comm: { appid: 4, time: 1_790_000_000 },
    id: { cellid: 'album', subid: 'batch-a' },
    userinfo: { user: { uin: 10002, nickname: '作者' } },
    operation: { busi_param: { 1: 'photo-batch-a', 20: 'album' } }
})
const PUBLIC_POST = toPublicPost(POST)

function root(id: number, replies = 0) {
    return {
        id,
        content: `评论 ${id}`,
        postTime: 1_790_000_001,
        poster: { id: 10003, name: '评论者' },
        replies: Array.from({ length: replies }, (_, n) => ({
            id: n + 1,
            content: `回复 ${n + 1}`,
            postTime: 1_790_000_002,
            poster: { id: 10004, name: '回复者' }
        }))
    }
}

function page(
    comments: ReturnType<typeof root>[],
    total = comments.length,
    combined = total + comments.reduce((n, row) => n + row.replies.length, 0)
) {
    return textResponse(
        `callback(${JSON.stringify({
            code: 0,
            data: {
                total,
                cmt_reply_total: combined,
                ...(comments.length ? { comments } : {})
            }
        })});`
    )
}

function setup(steps: FakeFetchStep[]) {
    const fake = createFakeFetch(steps)
    const session = new SessionState({
        cookies: 'uin=o10001; p_skey=secret',
        tokens: { '10002': 'token' }
    })
    const read = new QzoneReadApi(
        session,
        new FetchTransport({ session, fetch: fake.fetch })
    )
    const cache = new PostCache()
    cache.set(POST)
    const posts = new PostOperations(read, cache)
    const comments = new CommentOperations(session, read, posts)
    return { comments, fake }
}

describe('Comment pagination', () => {
    it('reads all root pages with the combined comment and reply total', async () => {
        const roots = Array.from({ length: 21 }, (_, n) =>
            root(n + 1, n === 0 ? 2 : 0)
        )
        const { comments, fake } = setup([
            page(roots.slice(0, 20), 21, 23),
            page(roots.slice(20), 21, 23)
        ])

        const first = await comments.listComments({
            post: PUBLIC_POST,
            limit: 100
        })
        expect(first.items.map(commentKey)).toHaveLength(23)
        expect(first.complete).toBe(true)
        expect(first.nextCursor).toBeNull()

        expect(fake.calls).toHaveLength(2)
        expect(new URL(fake.calls[0]!.url).searchParams.get('start')).toBe('0')
        expect(new URL(fake.calls[1]!.url).searchParams.get('start')).toBe('20')
    })

    it('accepts a caller page above 100 and follows short server pages by actual row count', async () => {
        const roots = Array.from({ length: 131 }, (_, i) => root(i + 1))
        const { comments, fake } = setup([
            page(roots.slice(0, 7), 131),
            page(roots.slice(7), 131)
        ])
        const result = await comments.listComments({
            post: PUBLIC_POST,
            limit: 150
        })
        expect(result.items).toHaveLength(131)
        expect(result.complete).toBe(true)
        expect(
            fake.calls.map((c) => {
                const query = new URL(c.url).searchParams
                return [query.get('start'), query.get('num')]
            })
        ).toEqual([
            ['0', '150'],
            ['7', '124']
        ])
    })

    it('stops when every root is present but a full server page omits a reply', async () => {
        const roots = Array.from({ length: 20 }, (_, i) => root(i + 1))
        const { comments, fake } = setup([page(roots, 20, 21)])
        const result = await comments.listComments({ post: PUBLIC_POST })
        expect(result.complete).toBe(false)
        expect(result.nextCursor).toBeNull()
        expect(fake.calls).toHaveLength(1)
    })

    it('drains a completed protocol page through bounded public pages', async () => {
        const { comments, fake } = setup([page([root(1, 2)])])

        const first = await comments.listComments({
            post: PUBLIC_POST,
            limit: 2
        })
        expect(first.items.map((comment) => comment.kind)).toEqual([
            'comment',
            'reply'
        ])
        expect(first.complete).toBe(false)
        expect(first.nextCursor).toEqual(expect.any(String))

        const second = await comments.listComments({
            post: PUBLIC_POST,
            limit: 2,
            cursor: first.nextCursor!
        })
        expect(second.items.map((comment) => comment.kind)).toEqual(['reply'])
        expect(second.complete).toBe(true)
        expect(second.nextCursor).toBeNull()
        expect(fake.calls).toHaveLength(1)
    })

    it.each([
        'repeat',
        'empty',
        'total-change',
        'reply-change',
        'missing-reply'
    ])('keeps %s pagination incomplete and stops', async (scenario) => {
        const roots = Array.from({ length: 20 }, (_, n) => root(n + 1))
        const next =
            scenario === 'repeat'
                ? page(roots, 21, 22)
                : scenario === 'empty'
                  ? page([], 21, 22)
                  : page(
                        [root(21, scenario === 'missing-reply' ? 0 : 1)],
                        scenario === 'total-change' ? 22 : 21,
                        scenario === 'reply-change' ? 23 : 22
                    )
        const { comments, fake } = setup([page(roots, 21, 22), next])

        const result = await comments.listComments({ post: PUBLIC_POST })

        expect(result.complete).toBe(false)
        expect(result.nextCursor).toBeNull()
        expect(fake.calls).toHaveLength(2)
    })

    it('does not treat absent totals as an empty batch', async () => {
        const { comments } = setup([jsonResponse({ code: 0, data: {} })])

        expect(
            await comments.listComments({ post: PUBLIC_POST })
        ).toMatchObject({
            items: [],
            complete: false,
            nextCursor: null
        })
    })

    it('recognizes an explicit empty batch', async () => {
        const { comments } = setup([page([])])

        expect(
            await comments.listComments({ post: PUBLIC_POST })
        ).toMatchObject({
            items: [],
            commentCount: 0,
            complete: true,
            nextCursor: null
        })
    })

    it('binds a cursor to its operation and page size', async () => {
        const roots = Array.from({ length: 20 }, (_, n) => root(n + 1))
        const { comments } = setup([page(roots, 21, 21)])
        const first = await comments.listComments({
            post: PUBLIC_POST,
            limit: 1
        })

        await expect(
            comments.listComments({
                post: PUBLIC_POST,
                limit: 2,
                cursor: first.nextCursor!
            })
        ).rejects.toBeInstanceOf(QzoneValidationError)
        comments.clear()
        await expect(
            comments.listComments({
                post: PUBLIC_POST,
                limit: 1,
                cursor: first.nextCursor!
            })
        ).rejects.toBeInstanceOf(QzoneValidationError)
    })

    it.each([
        [-3000, QzoneAuthError],
        [-4003, QzoneRequestError]
    ] as const)(
        'propagates business error %s with its endpoint',
        async (code, errorType) => {
            const { comments } = setup([
                jsonResponse({ code, message: '读取失败' })
            ])

            const error = await comments
                .listComments({ post: PUBLIC_POST })
                .catch((reason: unknown) => reason)

            expect(error).toBeInstanceOf(errorType)
            expect((error as QzoneRequestError).context).toMatchObject({
                endpoint: 'post.comments.album',
                serviceCode: code
            })
        }
    )

    it('honors cancellation between bounded pages', async () => {
        const controller = new AbortController()
        const roots = Array.from({ length: 20 }, (_, n) => root(n + 1))
        const { comments, fake } = setup([
            () => {
                controller.abort()
                return page(roots, 21, 21)
            }
        ])

        await expect(
            comments.listComments({
                post: PUBLIC_POST,
                limit: 2,
                signal: controller.signal
            })
        ).rejects.toBeInstanceOf(QzoneCancelledError)
        expect(fake.calls).toHaveLength(1)
    })
})
