import { expect, it } from 'vitest'
import {
    parseCommentSnapshot,
    serializeReplyDisplayMarker
} from '../../src/protocol/comment.js'

it('deduplicates nested replies per root while counting only first-level comments', () => {
    const root = {
        tid: 'c',
        uin: '10',
        replynum: 2,
        replyList: [
            {
                commentId: 'c',
                commentUin: '10',
                replies: [{ id: 'r', uin: '12' }]
            }
        ]
    }
    const snapshot = parseCommentSnapshot({
        cmtnum: 1,
        comment: { comments: [root] },
        commentlist: [root]
    })
    const threadRoot = { id: 'c', authorId: '10' }
    expect(snapshot).toMatchObject({
        rootCount: 1,
        complete: true,
        items: [
            { kind: 'comment', id: 'c', parentId: null, threadRoot: null },
            {
                kind: 'reply',
                id: 'c',
                parentId: 'c',
                threadRoot,
                replyTo: null
            },
            { kind: 'reply', id: 'r', parentId: 'c', threadRoot, replyTo: null }
        ]
    })
    expect(
        parseCommentSnapshot({
            cmtnum: 1,
            commentlist: [root, { ...root, replynum: 3 }]
        }).complete
    ).toBe(false)
})

it('distinguishes empty placeholders from an orphaned reply', () => {
    expect(
        parseCommentSnapshot({
            cmtnum: 0,
            commentlist: [null, {}, { list_3: [] }]
        }).complete
    ).toBe(true)
    const orphan = { tid: 'bad', list_3: [{ tid: 'r', uin: '10' }] }
    expect(
        parseCommentSnapshot({ cmtnum: 0, commentlist: [orphan] })
    ).toMatchObject({
        complete: false,
        items: [{ id: 'r', kind: 'reply', threadRoot: null }]
    })
})

it('accepts single, keyed and legacy root containers without inferring completeness', () => {
    const snapshot = parseCommentSnapshot({
        comments: { commentid: 'a', user: { uin: '10' } },
        commentlist: { other: { tid: 'b', uin: '10' } },
        list_3: [{ tid: 'c', uin: '11' }]
    })
    expect(snapshot).toMatchObject({
        rootCount: 3,
        reportedCount: null,
        complete: false
    })
    expect(snapshot.items.map((item) => item.id)).toEqual(['a', 'b', 'c'])
})

it('decodes a leading reply marker once, keeping mentions in the root text', () => {
    const target = { id: '10', nickname: 'A%2C,:{}' }
    const marker = serializeReplyDisplayMarker(target)
    expect(marker).toBe('@{uin:10,nick:A%252C%2C%3A%7B%7D,auto:1}')
    const { items } = parseCommentSnapshot({
        commentlist: [
            {
                tid: 'c',
                uin: '10',
                content: marker,
                list_3: [
                    { tid: '1', uin: '12', content: marker + ' ' + marker },
                    {
                        tid: '2',
                        uin: '12',
                        content: '@{uin:10,nick:旧昵称,who:1,auto:1}正文'
                    },
                    { tid: '3', uin: '12', content: '正文 ' + marker }
                ]
            }
        ]
    })
    expect(items).toMatchObject([
        { content: marker, replyToUser: null },
        { content: marker, replyToUser: target },
        { content: '正文', replyToUser: { id: '10', nickname: '旧昵称' } },
        { content: '正文 ' + marker, replyToUser: null }
    ])
})
