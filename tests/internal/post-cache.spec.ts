import { postIdentity } from '../../src/protocol/types.js'
import { describe, expect, it } from 'vitest'
import { QzoneValidationError } from '../../src/index.js'
import { PostCache } from '../../src/operations/post-cache.js'
import type {
    AlbumCommentTarget,
    ProtocolPost
} from '../../src/protocol/types.js'

function post(batch: string): ProtocolPost {
    const albumComments: AlbumCommentTarget = {
        kind: 'batch',
        albumId: 'album',
        photoId: `photo-${batch}`,
        batchId: batch
    }
    return {
        id: 'album',
        authorId: '10002',
        authorNickname: '作者',
        content: '',
        createdAt: null,
        likeCount: 0,
        commentCount: 0,
        liked: false,
        media: [],
        comments: [],
        commentsComplete: false,
        commentSnapshotPresent: false,
        action: {
            appId: 4,
            batchId: batch,
            albumComments,
            currentLikeKey: '',
            unlikeKey: '',
            topicId: '',
            businessParameters: {}
        }
    }
}

describe('Post cache', () => {
    it('coexists album batches and requires an exact identity for references', () => {
        const cache = new PostCache()
        const first = post('batch-a')
        const second = post('batch-b')
        cache.set(first)
        cache.set(second)

        expect(cache.get('10002', 'album', postIdentity(first))).toBe(first)
        expect(cache.get('10002', 'album', postIdentity(second))).toBe(second)
        expect(() => cache.get('10002', 'album')).toThrow(QzoneValidationError)
    })

    it('removes only the missing upload batch', () => {
        const cache = new PostCache()
        const first = post('batch-a'),
            second = post('batch-b')
        cache.set(first)
        cache.set(second)
        cache.delete(first)
        expect(
            cache.get(first.authorId, first.id, postIdentity(first))
        ).toBeUndefined()
        expect(cache.get(second.authorId, second.id)).toBe(second)
    })

    it('evicts a complete entry and removes its reference', () => {
        const cache = new PostCache()
        const first = post('batch-0')
        cache.set(first)
        for (let index = 1; index <= 512; index++) {
            cache.set(post(`batch-${index}`))
        }

        expect(cache.get('10002', 'album', postIdentity(first))).toBeUndefined()
        const last = post('batch-512')
        expect(cache.get('10002', 'album', postIdentity(last))).toEqual(last)
    })
})
