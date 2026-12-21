import { expect, it } from 'vitest'
import { QzoneParseError } from '../../src/errors.js'
import { parseAlbumCommentPage } from '../../src/protocol/album-comments.js'

it('rejects invalid album containers and keeps malformed rows visible to pagination', () => {
    expect(() => parseAlbumCommentPage({})).toThrow(QzoneParseError)
    expect(() =>
        parseAlbumCommentPage({ data: { comments: 'invalid' } })
    ).toThrow(QzoneParseError)
    expect(parseAlbumCommentPage({ data: { comments: [null] } })).toMatchObject(
        {
            items: [],
            rowCount: 1,
            reportedCount: null,
            combined: null
        }
    )
})
