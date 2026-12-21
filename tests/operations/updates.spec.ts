import { afterEach, expect, it, vi } from 'vitest'
import { QzoneClient, QzoneParseError } from '../../src/index.js'
import { createFakeFetch, type FakeFetchStep } from '../support/fake-fetch.js'
import { jsonResponse, textResponse } from '../support/fixtures.js'

const counts = (active_cnt: number, passive_cnt: number) =>
    jsonResponse({ data: { active_cnt, passive_cnt } })

function setup(steps: FakeFetchStep[]) {
    const { fetch, calls } = createFakeFetch(steps)
    const client = new QzoneClient({
        session: { cookies: 'uin=o10001; p_skey=test' },
        fetch
    })
    return { client, calls }
}

it('reads only counts and rejects a missing counter', async () => {
    const { client, calls } = setup([
        counts(2, 1),
        jsonResponse({ data: { active_cnt: 0 } })
    ])
    await expect(client.getUpdateCounts()).resolves.toEqual({
        friendPosts: 2,
        interactions: 1
    })
    expect(new URL(calls[0]!.url).pathname).toBe('/feeds/mfeeds_get_count')
    await expect(client.getUpdateCounts()).rejects.toBeInstanceOf(
        QzoneParseError
    )
    await client.close()
})

const time = 1_790_000_000
const post = (fid: string, age = 0, hostuin = '10002') => ({
    fid,
    time: time + age,
    hostuin
})
const page = (vFeeds: unknown[], attachinfo = '') => ({
    vFeeds,
    attachinfo,
    hasmore: attachinfo ? 1 : 0
})
const index = (items: unknown[], cursor = '') =>
    textResponse(`<script>
    window.shine0callback = function () { return "abc123"; };
    var FrontPage = { data: ${JSON.stringify({ feedpage: page(items, cursor) })} };
</script>`)

afterEach(() => vi.useRealTimers())

it('reconciles across pages without replaying old, duplicate or own posts', async () => {
    vi.useFakeTimers()
    const old = post('old')
    const { client, calls } = setup([
        index([old], 'unused'),
        counts(0, 0),
        index([post('self', 2, '10001'), post('b', 1)], 'more'),
        jsonResponse({ data: page([post('b', 1), post('a'), old]) }),
        counts(1, 0),
        index([post('b', 1), old])
    ])
    const ids: string[] = []
    const off = client.on('friend-post', ({ post }) => {
        ids.push(post.id)
    })
    const running = client.watchUpdates({
        intervalMs: 100,
        reconcileIntervalMs: 200
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toHaveLength(2)
    expect(ids).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(ids).toEqual(['a', 'b'])
    off()
    await running
    await client.close()
})

function notice(feedskey: string, reply: number, age: number, actor = 10002) {
    return {
        comm: { feedskey, time: time + age, reply },
        id: { cellid: 'root' },
        userinfo: { user: { uin: actor } },
        original: {
            cell_id: { cellid: 'mood' },
            cell_comm: { appid: 311 },
            cell_userinfo: { user: { uin: 10001 } },
            cell_comment: { main_comment: { user: { uin: 10002 } } }
        }
    }
}

it('retries consumed notifications and verifies each comment once from a shared detail', async () => {
    vi.useFakeTimers()
    const latest = notice('reply', 6, 2, 10003)
    const first = jsonResponse({
        data: page([latest, notice('like', 4, 2)], 'next')
    })
    const next = jsonResponse({ data: page([latest, notice('comment', 5, 1)]) })
    const root = {
        tid: 'root',
        uin: 10002,
        create_time: time + 1,
        replynum: 2,
        list_3: [
            { tid: 'older', uin: 10003, create_time: time },
            { tid: 'reply', uin: 10003, create_time: time + 2 }
        ]
    }
    const { client, calls } = setup([
        jsonResponse({ data: page([notice('old', 4, 0)]) }),
        counts(0, 2),
        first,
        next,
        jsonResponse({ code: -3000 }),
        first,
        next,
        jsonResponse({
            data: [
                { ...post('mood', -1, '10001'), cmtnum: 1, commentlist: [root] }
            ]
        })
    ])
    const ids: string[] = []
    client.on('post-comment', ({ comment }) => {
        ids.push(comment.id)
    })
    client.on('comment-reply', async ({ comment }) => {
        ids.push(comment.id)
        await client.close()
    })
    const onError = vi.fn()
    const running = client.watchUpdates({ intervalMs: 100, onError })
    await vi.advanceTimersByTimeAsync(200)
    expect(ids).toEqual(['root', 'reply'])
    expect(onError).toHaveBeenCalledOnce()
    expect(new URL(calls[3]!.url).searchParams.get('res_attach')).toBe('next')
    expect(calls).toHaveLength(8)
    await running
})
