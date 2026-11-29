import { describe, expect, it } from 'vitest'
import {
    QzoneClient,
    QzoneCancelledError,
    QzoneAuthError,
    QzoneRequestError,
    QzoneParseError,
    QzoneValidationError
} from '../../src/index.js'
import { createFakeFetch, type FakeFetchStep } from '../support/fake-fetch.js'
import { jsonResponse, textResponse } from '../support/fixtures.js'
import { PostCache } from '../../src/operations/post-cache.js'
import { PostOperations } from '../../src/operations/post.js'
import { QzoneReadApi } from '../../src/operations/read.js'
import { parseProtocolPost } from '../../src/protocol/post.js'
import { toPublicPost } from '../../src/protocol/types.js'
import { SessionState } from '../../src/session/session.js'
import { FetchTransport } from '../../src/transport/fetch-transport.js'

// Shapes observed in the mobile feed and PC batch-comments response.
function album(batch = 'batch-a', video = false) {
    return {
        comm: { appid: 4, time: 1_790_000_000 },
        id: { cellid: 'album', subid: batch },
        userinfo: { user: { uin: 10002, nickname: '作者' } },
        operation: { busi_param: { 1: `photo-${batch}`, 20: 'album' } },
        ...(video
            ? {
                  video: {
                      videoid: 'vid',
                      videourl: 'https://video.qq.com/list.mp4'
                  }
              }
            : {
                  pic: {
                      albumid: 'album',
                      picdata: {
                          pic: [
                              {
                                  lloc: `photo-${batch}`,
                                  photourl: {
                                      1: { url: 'https://qpic.cn/list.jpg' }
                                  }
                              }
                          ]
                      }
                  }
              })
    }
}

function detail(batch = 'batch-a', video = false) {
    return jsonResponse({
        code: 0,
        data: {
            cell_id: { cellid: 'album', subid: batch },
            cell_comm: { appid: 4 },
            cell_userinfo: { user: { uin: 10002 } },
            ...(video
                ? {
                      cell_video: {
                          videoid: 'vid',
                          videourl: 'https://video.qq.com/detail.mp4'
                      }
                  }
                : {}),
            // Unrelated H5 preview must not be merged into batch comments.
            comment: {
                num: 153,
                comments: [{ id: 'wrong', uin: '10003', content: '相册留言' }]
            }
        }
    })
}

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

function profile(rows: ReturnType<typeof album>[]) {
    return textResponse(`<script>window.shine0callback=function(){return "abc123";};
        var FrontPage={data:${JSON.stringify([{ data: {} }, { data: { vFeeds: rows, hasmore: 0 } }])}};</script>`)
}

async function setup(rows: ReturnType<typeof album>[], steps: FakeFetchStep[]) {
    const fake = createFakeFetch([profile(rows), ...steps])
    const client = new QzoneClient({
        session: { cookies: 'uin=o10001; p_skey=secret' },
        fetch: fake.fetch
    })
    const listed = await client.listFeeds({
        scope: 'profile',
        userId: '10002',
        limit: 20
    })
    expect(fake.calls).toHaveLength(1)
    return { client, fake, listed }
}

describe('Album upload comments', () => {
    it.each([0, 2])(
        'reads an unbatched video card with %s comments',
        async (count) => {
            const { client, listed, fake } = await setup(
                [album('', true)],
                [
                    detail('', true),
                    page(Array.from({ length: count }, (_, n) => root(n, 1)))
                ]
            )
            try {
                const post = await client.getPost({ post: listed.items[0]! })
                expect(post.commentsComplete).toBe(true)
                expect(post.commentCount).toBe(count)
                expect(post.comments).toHaveLength(count * 2)
                expect(post.media).toMatchObject([
                    { kind: 'video', url: 'https://video.qq.com/detail.mp4' }
                ])
                const query = new URL(fake.calls[2]!.url).searchParams
                expect(Object.fromEntries(query)).toMatchObject({
                    topicId: 'album_photo-_0_0',
                    cmtType: '0',
                    albumId: 'album'
                })
                expect(query.has('batchId')).toBe(false)
                expect(fake.calls.every((c) => c.method === 'GET')).toBe(true)
            } finally {
                await client.close()
            }
        }
    )

    it('retains an unbatched video target in another client', async () => {
        const { client, listed } = await setup([album('', true)], [])
        const fake = createFakeFetch([
            profile([]),
            detail('', true),
            page([root(1, 1)])
        ])
        const other = new QzoneClient({
            session: { cookies: 'uin=o10001; p_skey=secret' },
            fetch: fake.fetch
        })
        try {
            expect(
                (await other.getPost({ post: listed.items[0]! }))
                    .commentsComplete
            ).toBe(true)
            expect(
                new URL(fake.calls[2]!.url).searchParams.get('cmtType')
            ).toBe('0')
        } finally {
            await client.close()
            await other.close()
        }
    })

    it.each([true, false])(
        'rejects mismatched video details (subid present=%s)',
        async (withSubid) => {
            const wrong = album('', true)
            wrong.operation.busi_param[1] = 'different-video'
            const id = withSubid ? wrong.id : { cellid: wrong.id.cellid }
            const { client, listed, fake } = await setup(
                [album('', true)],
                [jsonResponse({ code: 0, data: { ...wrong, id } }), page([])]
            )
            try {
                await expect(
                    client.getPost({ post: listed.items[0]! })
                ).rejects.toBeInstanceOf(QzoneParseError)
                expect(fake.calls).toHaveLength(2)
            } finally {
                await client.close()
            }
        }
    )

    it('clears cached data while retaining only batch metadata for target resolution', async () => {
        const row = album()
        const protocol = parseProtocolPost(row)
        const post = toPublicPost(protocol)
        const cache = new PostCache()
        cache.set(protocol)
        const fake = createFakeFetch([profile([row]), detail()])
        const session = new SessionState({
            cookies: 'uin=o10001; p_skey=secret'
        })
        const read = new QzoneReadApi(
            session,
            new FetchTransport({ session, fetch: fake.fetch })
        )
        const operations = new PostOperations(read, cache)
        expect(operations.getCachedPost(post)).toBe(protocol)
        cache.clear()
        expect(operations.getCachedPost(post)).toBeUndefined()
        const resolved = await operations.resolvePost(post)
        expect(resolved.action.albumComments).toEqual(
            protocol.action.albumComments
        )
        expect(resolved.commentsComplete).toBe(false)
        expect(fake.calls.map((call) => new URL(call.url).pathname)).toEqual([
            '/mqzone/profile',
            '/webapp/json/mqzone_detail/photo'
        ])
    })

    it('rejects a malformed list instead of treating it as zero comments', async () => {
        const { client, listed } = await setup(
            [album()],
            [
                detail(),
                jsonResponse({
                    code: 0,
                    data: { total: 0, cmt_reply_total: 0, comments: 'invalid' }
                })
            ]
        )
        try {
            await expect(
                client.getPost({ post: listed.items[0]! })
            ).rejects.toBeInstanceOf(QzoneParseError)
        } finally {
            await client.close()
        }
    })

    it('does not hide malformed rows behind a zero total', async () => {
        const { client, listed } = await setup(
            [album()],
            [
                detail(),
                jsonResponse({
                    code: 0,
                    data: { total: 0, cmt_reply_total: 0, comments: [null] }
                })
            ]
        )
        try {
            expect(
                (await client.getPost({ post: listed.items[0]! }))
                    .commentsComplete
            ).toBe(false)
        } finally {
            await client.close()
        }
    })
    it('rejects a detail response for a different upload batch', async () => {
        const other = album('batch-b')
        const { client, listed, fake } = await setup(
            [album()],
            [jsonResponse({ code: 0, data: other })]
        )
        try {
            await expect(
                client.getPost({ post: listed.items[0]! })
            ).rejects.toBeInstanceOf(QzoneParseError)
            expect(fake.calls).toHaveLength(2)
        } finally {
            await client.close()
        }
    })

    it('retains the original batch when its list cache entry has been evicted', async () => {
        const rows = Array.from({ length: 513 }, (_, i) => album(`batch-${i}`))
        const { client, listed, fake } = await setup(rows, [
            detail('batch-0'),
            page([root(1)])
        ])
        try {
            expect(
                (await client.getPost({ post: listed.items[0]! }))
                    .commentsComplete
            ).toBe(true)
            expect(
                new URL(fake.calls[2]!.url).searchParams.get('batchId')
            ).toBe('batch-0')
        } finally {
            await client.close()
        }
    })

    it('preserves the batch when detail omits its locating fields', async () => {
        const { client, listed, fake } = await setup(
            [album()],
            [detail(''), page([root(1)])]
        )
        try {
            expect(
                (await client.getPost({ post: listed.items[0]! }))
                    .commentsComplete
            ).toBe(true)
            expect(
                new URL(fake.calls[2]!.url).searchParams.get('batchId')
            ).toBe('batch-a')
        } finally {
            await client.close()
        }
    })

    it('keeps the batch scope when video detail only identifies its material', async () => {
        const video = album('', true)
        video.operation.busi_param[1] = 'photo-batch-a'
        const { client, listed, fake } = await setup(
            [album('batch-a', true)],
            [jsonResponse({ code: 0, data: video }), page([root(1)])]
        )
        try {
            expect(
                (await client.getPost({ post: listed.items[0]! }))
                    .commentsComplete
            ).toBe(true)
            expect(
                Object.fromEntries(new URL(fake.calls[2]!.url).searchParams)
            ).toMatchObject({
                cmtType: '4',
                batchId: 'batch-a'
            })
        } finally {
            await client.close()
        }
    })

    it('does not treat absent totals as an empty batch', async () => {
        const { client, listed } = await setup(
            [album()],
            [detail(), jsonResponse({ code: 0, data: {} })]
        )
        try {
            expect(
                (await client.getPost({ post: listed.items[0]! }))
                    .commentsComplete
            ).toBe(false)
        } finally {
            await client.close()
        }
    })
    it.each([false, true])(
        'reads batch comments and replies (video=%s)',
        async (video) => {
            const { client, listed, fake } = await setup(
                [album('batch-a', video)],
                [detail('batch-a', video), page([root(1, 2)])]
            )
            try {
                const post = await client.getPost({ post: listed.items[0]! })
                expect(post.commentCount).toBe(1)
                expect(post.commentsComplete).toBe(true)
                expect(post.comments.map((c) => c.content)).toEqual([
                    '评论 1',
                    '回复 1',
                    '回复 2'
                ])
                expect(post.comments[1]).toMatchObject({
                    id: '1',
                    kind: 'reply',
                    author: { id: '10004', nickname: '回复者' },
                    parentId: '1',
                    threadRoot: { id: '1', authorId: '10003' },
                    createdAt: new Date(1_790_000_002_000).toISOString()
                })
                const request = new URL(fake.calls[2]!.url)
                expect(request.pathname).toBe(
                    '/proxy/domain/app.photo.qzone.qq.com/cgi-bin/app/cgi_pcomment_xml_v2'
                )
                expect(Object.fromEntries(request.searchParams)).toMatchObject({
                    topicId: 'album_photo-batch-a_batch-a_4',
                    albumId: 'album',
                    batchId: 'batch-a',
                    cmtType: '4',
                    start: '0',
                    num: '20',
                    hostUin: '10002',
                    uin: '10001'
                })
                expect(
                    new URL(fake.calls[1]!.url).searchParams.get('subid')
                ).toBe('batch-a')
                expect(fake.calls.every((call) => call.method === 'GET')).toBe(
                    true
                )
                if (video)
                    expect(post.media).toMatchObject([
                        {
                            kind: 'video',
                            url: 'https://video.qq.com/detail.mp4'
                        }
                    ])
            } finally {
                await client.close()
            }
        }
    )

    it('recognizes an explicit empty batch without using album preview counts', async () => {
        const { client, listed } = await setup([album()], [detail(), page([])])
        try {
            expect(
                await client.getPost({ post: listed.items[0]! })
            ).toMatchObject({
                comments: [],
                commentCount: 0,
                commentsComplete: true
            })
        } finally {
            await client.close()
        }
    })

    it('keeps two batches of the same album separate in lists, cache and refresh', async () => {
        const { client, listed, fake } = await setup(
            [album(), album('batch-b')],
            [
                detail(),
                page([root(1)]),
                detail('batch-b'),
                page([root(2)]),
                detail(),
                page([])
            ]
        )
        try {
            expect(listed.items).toHaveLength(2)
            expect(
                (await client.getPost({ post: listed.items[0]! })).comments[0]!
                    .id
            ).toBe('1')
            expect(
                (await client.getPost({ post: listed.items[1]! })).comments[0]!
                    .id
            ).toBe('2')
            expect(
                (await client.getPost({ post: listed.items[0]! })).comments
            ).toEqual([])
            expect(
                [2, 4, 6].map((i) =>
                    new URL(fake.calls[i]!.url).searchParams.get('batchId')
                )
            ).toEqual(['batch-a', 'batch-b', 'batch-a'])
            await expect(
                client.getPost({ post: { id: 'album', authorId: '10002' } })
            ).rejects.toBeInstanceOf(QzoneValidationError)
            expect(fake.calls).toHaveLength(7)
        } finally {
            await client.close()
        }
    })

    it('reads all root pages with the combined comment and reply total', async () => {
        const roots = Array.from({ length: 21 }, (_, n) =>
            root(n + 1, n === 0 ? 2 : 0)
        )
        const { client, listed, fake } = await setup(
            [album()],
            [
                detail(),
                page(roots.slice(0, 20), 21, 23),
                page(roots.slice(20), 21, 23)
            ]
        )
        try {
            const post = await client.getPost({ post: listed.items[0]! })
            expect(post).toMatchObject({
                commentCount: 21,
                commentsComplete: true
            })
            expect(post.comments).toHaveLength(23)
            expect(
                post.comments
                    .filter((c) => c.kind === 'comment')
                    .map((c) => c.id)
            ).toEqual(roots.map((c) => String(c.id)))
            expect(new URL(fake.calls[3]!.url).searchParams.get('start')).toBe(
                '20'
            )
        } finally {
            await client.close()
        }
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
        const { client, listed, fake } = await setup(
            [album()],
            [detail(), page(roots, 21, 22), next]
        )
        try {
            expect(
                (await client.getPost({ post: listed.items[0]! }))
                    .commentsComplete
            ).toBe(false)
            expect(fake.calls).toHaveLength(4)
        } finally {
            await client.close()
        }
    })

    it('does not request comments when the upload batch is absent', async () => {
        const { client, listed, fake } = await setup(
            [album('')],
            [
                jsonResponse({
                    code: 0,
                    data: {
                        ...album(''),
                        comment: { num: 0, comments: [] }
                    }
                })
            ]
        )
        try {
            expect(
                (await client.getPost({ post: listed.items[0]! }))
                    .commentsComplete
            ).toBe(false)
            expect(fake.calls).toHaveLength(2)
        } finally {
            await client.close()
        }
    })

    it.each([
        [-3000, QzoneAuthError],
        [-4003, QzoneRequestError]
    ] as const)(
        'propagates batch business error %s with its endpoint',
        async (code, errorType) => {
            const { client, listed, fake } = await setup(
                [album()],
                [detail(), jsonResponse({ code, message: '读取失败' })]
            )
            try {
                const error = await client
                    .getPost({ post: listed.items[0]! })
                    .catch((e) => e)
                expect(error).toBeInstanceOf(errorType)
                expect(error.context).toMatchObject({
                    endpoint: 'post.comments.album',
                    serviceCode: code
                })
                expect(fake.calls).toHaveLength(3)
            } finally {
                await client.close()
            }
        }
    )

    it('stops before the next page when cancelled', async () => {
        const controller = new AbortController()
        const { client, listed, fake } = await setup(
            [album()],
            [
                detail(),
                () => {
                    controller.abort()
                    return page(
                        Array.from({ length: 20 }, (_, n) => root(n + 1)),
                        21,
                        21
                    )
                }
            ]
        )
        try {
            await expect(
                client.getPost({
                    post: listed.items[0]!,
                    signal: controller.signal
                })
            ).rejects.toBeInstanceOf(QzoneCancelledError)
            expect(fake.calls).toHaveLength(3)
        } finally {
            await client.close()
        }
    })
})
