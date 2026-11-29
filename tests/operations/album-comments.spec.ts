import { describe, expect, it } from 'vitest'
import {
    QzoneClient,
    QzoneParseError,
    QzoneValidationError
} from '../../src/index.js'
import { createFakeFetch, type FakeFetchStep } from '../support/fake-fetch.js'
import { jsonResponse, textResponse } from '../support/fixtures.js'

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

function commentPage() {
    return textResponse(
        `callback(${JSON.stringify({
            code: 0,
            data: {
                total: 1,
                cmt_reply_total: 1,
                comments: [
                    {
                        id: 1,
                        content: '评论',
                        postTime: 1_790_000_001,
                        poster: { id: 10003, name: '评论者' },
                        replies: []
                    }
                ]
            }
        })});`
    )
}

function profile(rows: readonly Record<string, unknown>[]) {
    return textResponse(`<script>window.shine0callback=function(){return "abc123";};
        var FrontPage={data:${JSON.stringify([{ data: {} }, { data: { vFeeds: rows, hasmore: 0 } }])}};</script>`)
}

async function setup(
    rows: readonly Record<string, unknown>[],
    steps: FakeFetchStep[]
) {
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
    return { client, fake, listed }
}

describe('Album comment targets', () => {
    it('keeps getPost limited to the detail request', async () => {
        const { client, listed, fake } = await setup([album()], [detail()])

        try {
            const detailPost = await client.getPost({ post: listed.items[0]! })
            expect(detailPost.commentsComplete).toBe(false)
            expect(fake.calls).toHaveLength(2)
        } finally {
            await client.close()
        }
    })

    it('retains an unbatched video target in another client', async () => {
        const { client, listed } = await setup([album('', true)], [])
        const fake = createFakeFetch([
            profile([]),
            detail('', true),
            commentPage()
        ])
        const other = new QzoneClient({
            session: { cookies: 'uin=o10001; p_skey=secret' },
            fetch: fake.fetch
        })
        try {
            const result = await other.listComments({
                post: listed.items[0]!
            })
            expect(result.complete).toBe(true)
            expect(result.items).toHaveLength(1)
            expect(
                Object.fromEntries(new URL(fake.calls[2]!.url).searchParams)
            ).toMatchObject({
                topicId: 'album_photo-_0_0',
                cmtType: '0',
                albumId: 'album'
            })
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
                [jsonResponse({ code: 0, data: { ...wrong, id } })]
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

    it('rejects a detail response for a different upload batch', async () => {
        const { client, listed, fake } = await setup(
            [album()],
            [jsonResponse({ code: 0, data: album('batch-b') })]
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

    it('restores exact batch details and comments from JSON in a fresh client', async () => {
        const { client, listed } = await setup([album(), album('batch-b')], [])
        const fake = createFakeFetch([
            profile([]),
            detail('batch-b'),
            commentPage(),
            detail(),
            commentPage()
        ])
        const fresh = new QzoneClient({
            session: { cookies: 'uin=o10001; p_skey=test' },
            fetch: fake.fetch
        })
        try {
            expect(new Set(listed.items.map((post) => post.key)).size).toBe(2)
            for (const index of [1, 0]) {
                const { id, authorId, key, locator } = listed.items[index]!
                const post = JSON.parse(
                    JSON.stringify({ id, authorId, key, locator })
                )
                const detail = await fresh.getPost({ post, comments: 'all' })
                expect(detail).toMatchObject({
                    id,
                    authorId,
                    key,
                    commentsComplete: true,
                    commentCount: 1
                })
                expect(detail.comments.map((c) => c.content)).toEqual(['评论'])
                const request = new URL(fake.calls.at(-2)!.url)
                const batch = index ? 'batch-b' : 'batch-a'
                expect(request.searchParams.get('subid')).toBe(batch)
                expect(request.searchParams.get('busi_param')).toBe(
                    `1=photo-${batch}&20=album`
                )
                const read = new URL(fake.calls.at(-1)!.url)
                expect(read.searchParams.get('batchId')).toBe(batch)
                expect(read.searchParams.has('num')).toBe(false)
            }
        } finally {
            await client.close()
            await fresh.close()
        }
    })

    it('uses the protocol locator when the video record carries an empty material field', async () => {
        const item = album('', true)
        const row = {
            ...item,
            video: {
                videoid: 'vid',
                videourl: 'https://video.qq.com/list.mp4',
                lloc: ''
            }
        }
        const { client, listed } = await setup(
            [row],
            [detail('', true), commentPage()]
        )
        try {
            const post = listed.items[0]!
            const fresh = await client.getPost({ post, comments: 'all' })
            expect(fresh.key).toBe(post.key)
            expect(fresh.commentsComplete).toBe(true)
        } finally {
            await client.close()
        }
    })

    it('keeps distinct batch references when the list omits material locators', async () => {
        const rows = ['batch-a', 'batch-b'].map((batch) => {
            const { id, comm, userinfo } = album(batch)
            return { id, comm, userinfo }
        })
        const { client, listed, fake } = await setup(rows, [detail('batch-b')])
        try {
            expect(new Set(listed.items.map((p) => p.key)).size).toBe(2)
            const post = listed.items[1]!
            const result = await client.getPost({ post, comments: 'all' })
            expect(result.key).toBe(post.key)
            expect(result.commentsComplete).toBe(false)
            expect(new URL(fake.calls[1]!.url).searchParams.get('subid')).toBe(
                'batch-b'
            )
            expect(fake.calls).toHaveLength(2)
        } finally {
            await client.close()
        }
    })

    it('rejects a conflicting batch id even if detail omits the material fields', async () => {
        const { client, listed } = await setup([album()], [detail('batch-b')])
        try {
            await expect(
                client.getPost({ post: listed.items[0]! })
            ).rejects.toBeInstanceOf(QzoneParseError)
        } finally {
            await client.close()
        }
    })

    it('rejects cross-batch comments and unbatched video replies before writing', async () => {
        const { client, listed, fake } = await setup(
            [album(), album('batch-b'), album('', true)],
            [commentPage()]
        )
        try {
            const first = await client.listComments({ post: listed.items[0]! })
            for (const post of listed.items.slice(1)) {
                await expect(
                    client.reply({
                        post,
                        comment: first.items[0]!,
                        content: '回复'
                    })
                ).rejects.toBeInstanceOf(QzoneValidationError)
            }
            expect(fake.calls).toHaveLength(2)
            expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(
                0
            )
        } finally {
            await client.close()
        }
    })

    it('verifies a reply to a comment read through the separate album endpoint', async () => {
        const now = Math.floor(Date.now() / 1000)
        const root = {
            id: 1,
            content: '评论',
            postTime: now,
            poster: { id: 10003, name: '评论者' },
            replies: [
                {
                    id: 2,
                    content: '回复成功',
                    postTime: now,
                    poster: { id: 10001, name: '本人' }
                }
            ]
        }
        const { client, listed, fake } = await setup(
            [album()],
            [
                commentPage(),
                commentPage(),
                jsonResponse({ code: 0 }),
                detail(),
                jsonResponse({
                    code: 0,
                    data: { total: 1, cmt_reply_total: 2, comments: [root] }
                })
            ]
        )
        try {
            const post = listed.items[0]!
            const page = await client.listComments({ post })
            const result = await client.reply({
                post,
                comment: page.items[0]!,
                content: '回复成功'
            })
            expect(result.outcome).toBe('verified')
            const writes = fake.calls.filter((c) => c.method === 'POST')
            expect(writes).toHaveLength(1)
            expect(new URL(writes[0]!.url).pathname).toMatch(
                /cgi_add_icreply_v2$/u
            )
        } finally {
            await client.close()
        }
    })

    it('preserves the batch when detail omits its locating fields', async () => {
        const { client, listed, fake } = await setup([album()], [detail('')])
        try {
            await client.getPost({ post: listed.items[0]! })
            const request = new URL(fake.calls[1]!.url)
            expect(request.searchParams.get('subid')).toBe('batch-a')
        } finally {
            await client.close()
        }
    })

    it.each([true, false])(
        'checks the material when detail omits the batch (matches=%s)',
        async (matches) => {
            const video = album('', true)
            video.operation.busi_param[1] = matches
                ? 'photo-batch-a'
                : 'photo-batch-b'
            const { client, listed, fake } = await setup(
                [album('batch-a', true)],
                [jsonResponse({ code: 0, data: video })]
            )
            try {
                const post = listed.items[0]!
                const read = client.getPost({ post })
                if (matches)
                    await expect(read).resolves.toMatchObject({ key: post.key })
                else await expect(read).rejects.toBeInstanceOf(QzoneParseError)
                expect(
                    new URL(fake.calls[1]!.url).searchParams.get('subid')
                ).toBe('batch-a')
            } finally {
                await client.close()
            }
        }
    )

    it.each([
        ['batch-a', 'verified'],
        ['batch-b', 'accepted']
    ])(
        'matches the exact batch when verifying likes (%s)',
        async (batchId, outcome) => {
            const sibling = { ...album(batchId), like: { isliked: 1 } }
            const { client, listed, fake } = await setup(
                [album()],
                [
                    detail(),
                    jsonResponse({ ret: 0 }),
                    detail(),
                    detail(),
                    detail(),
                    textResponse('', {
                        status: 302,
                        headers: { location: 'https://user.qzone.qq.com/10001' }
                    }),
                    jsonResponse([sibling])
                ]
            )
            try {
                const result = await client.like({ post: listed.items[0]! })
                expect(result.outcome).toBe(outcome)
                expect(
                    fake.calls.filter((c) => c.method === 'POST')
                ).toHaveLength(1)
                expect(new URL(fake.calls.at(-1)!.url).pathname).toContain(
                    'feeds'
                )
            } finally {
                await client.close()
            }
        }
    )

    it('rejects a saved key paired with another cached batch locator before writing', async () => {
        const { client, listed, fake } = await setup(
            [album(), album('batch-b')],
            []
        )
        try {
            const [a, b] = listed.items
            const post = { ...a!, locator: b!.locator }
            await expect(
                client.comment({ post, content: '评论' })
            ).rejects.toBeInstanceOf(QzoneValidationError)
            expect(fake.calls).toHaveLength(1)
        } finally {
            await client.close()
        }
    })

    it('keeps two batches of the same album separate in cache and pagination', async () => {
        const { client, listed, fake } = await setup(
            [album(), album('batch-b')],
            [commentPage(), commentPage(), commentPage()]
        )
        try {
            expect(listed.items).toHaveLength(2)
            await client.listComments({ post: listed.items[0]! })
            await client.listComments({ post: listed.items[1]! })
            await client.listComments({ post: listed.items[0]! })
            expect(
                [1, 2, 3].map((i) =>
                    new URL(fake.calls[i]!.url).searchParams.get('batchId')
                )
            ).toEqual(['batch-a', 'batch-b', 'batch-a'])
            await expect(
                client.getPost({ post: { id: 'album', authorId: '10002' } })
            ).rejects.toBeInstanceOf(QzoneValidationError)
            expect(fake.calls).toHaveLength(4)
        } finally {
            await client.close()
        }
    })

    it('rejects comment pagination without an album comment target', async () => {
        const { client, listed, fake } = await setup(
            [album('')],
            [jsonResponse({ code: 0, data: album('') })]
        )
        try {
            await expect(
                client.listComments({ post: listed.items[0]! })
            ).rejects.toBeInstanceOf(QzoneValidationError)
            expect(fake.calls).toHaveLength(1)
        } finally {
            await client.close()
        }
    })
})
