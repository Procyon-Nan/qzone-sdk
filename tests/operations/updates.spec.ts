import { expect, it } from 'vitest'
import { QzoneClient, QzoneParseError } from '../../src/index.js'
import { createFakeFetch, type FakeFetchStep } from '../support/fake-fetch.js'
import { jsonResponse } from '../support/fixtures.js'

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
