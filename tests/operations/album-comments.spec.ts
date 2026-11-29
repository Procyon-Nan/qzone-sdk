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

    it('keeps the batch scope when video detail only identifies its material', async () => {
        const video = album('', true)
        video.operation.busi_param[1] = 'photo-batch-a'
        const { client, listed, fake } = await setup(
            [album('batch-a', true)],
            [jsonResponse({ code: 0, data: video })]
        )
        try {
            await client.getPost({ post: listed.items[0]! })
            expect(new URL(fake.calls[1]!.url).searchParams.get('subid')).toBe(
                'batch-a'
            )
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
