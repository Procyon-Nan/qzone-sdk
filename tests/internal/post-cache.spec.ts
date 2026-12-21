import { expect, it } from 'vitest'
import { PostCache } from '../../src/operations/post-cache.js'
import { parseProtocolPost } from '../../src/protocol/post.js'
import { postIdentity } from '../../src/protocol/types.js'

it('evicts the least recently used batch and removes its ambiguous reference', () => {
    const cache = new PostCache()
    const batch = (subid: string) =>
        parseProtocolPost({
            appid: 4,
            id: { cellid: 'album', subid },
            hostuin: '10002'
        })
    const first = batch('a')
    const second = batch('b')
    cache.set(first)
    cache.set(second)
    expect(cache.get('10002', 'album', postIdentity(first))).toBe(first)
    for (let i = 0; i < 511; i++) cache.set({ ...first, id: String(i) })

    expect(cache.get('10002', 'album', postIdentity(second))).toBeUndefined()
    expect(cache.get('10002', 'album')).toBe(first)
})
