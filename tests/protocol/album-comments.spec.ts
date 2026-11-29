import { describe, expect, it } from 'vitest'
import { QzoneParseError } from '../../src/index.js'
import { parseAlbumCommentPage } from '../../src/protocol/album-comments.js'

const COMMENT = {
    id: 1,
    content: '评论',
    postTime: 1_790_000_001,
    poster: { id: 10003, name: '评论者' },
    replies: [
        {
            id: 2,
            content: '回复',
            postTime: 1_790_000_002,
            poster: { id: 10004, name: '回复者' }
        }
    ]
}

describe('Album comment protocol', () => {
    it('normalizes root comments, replies and separate totals', () => {
        const result = parseAlbumCommentPage({
            data: { total: 1, cmt_reply_total: 2, comments: [COMMENT] }
        })

        expect(result).toMatchObject({
            rootCount: 1,
            reportedCount: 1,
            combined: 2,
            rowCount: 1
        })
        expect(result.items).toMatchObject([
            { id: '1', kind: 'comment', content: '评论' },
            {
                id: '2',
                kind: 'reply',
                threadRoot: { id: '1', authorId: '10003' }
            }
        ])
    })

    it('keeps absent totals available for completeness validation', () => {
        expect(parseAlbumCommentPage({ data: {} })).toMatchObject({
            reportedCount: null,
            combined: null
        })
    })

    it.each([undefined, { data: { comments: 'invalid' } }])(
        'rejects an invalid response container %#',
        (value) => {
            expect(() => parseAlbumCommentPage(value)).toThrow(QzoneParseError)
        }
    )

    it('keeps malformed rows visible to completeness validation', () => {
        expect(
            parseAlbumCommentPage({
                data: { total: 0, cmt_reply_total: 0, comments: [null] }
            })
        ).toMatchObject({ items: [], rootCount: 0, rowCount: 1 })
    })
})
