import { expect, it } from 'vitest'

import { parseFeedPage } from '../../src/protocol/feed.js'
import {
    mergeProtocolPost,
    parseProtocolPost
} from '../../src/protocol/post.js'
import { toPublicPost } from '../../src/protocol/types.js'
import {
    shareCard,
    shareListPost,
    shareDetailPost
} from '../support/fixtures.js'

it('reads both share layouts without promoting the cover or source text', () => {
    const photo = 'https://m.qpic.cn/independent.jpg'
    for (const raw of [shareListPost(), shareDetailPost()]) {
        const post = toPublicPost(
            parseProtocolPost({
                ...raw,
                original: { summary: { summary: '被分享内容' } },
                pic: [{ url3: photo }]
            })
        )
        expect(post).toMatchObject({
            content: '',
            share: shareCard,
            media: [{ kind: 'image', url: photo }]
        })
    }
})

it('merges only supplied share fields, including deliberately empty text', () => {
    const list = parseProtocolPost(shareListPost())
    const cleared = mergeProtocolPost(list, {
        cell_original: { cell_summary: { summary: '' } }
    })
    const renamed = mergeProtocolPost(cleared, {
        cell_original: { cell_title: { title: '新标题' } }
    })
    expect(toPublicPost(renamed).share).toEqual({
        ...shareCard,
        title: '新标题',
        summary: ''
    })
    const invalid = parseProtocolPost({
        appid: 202,
        cell_left_thumb: {
            title: '',
            actionturl: 'javascript:alert(1)',
            summary: '{url:%ZZ,text:网链}'
        }
    })
    expect(toPublicPost(invalid)).not.toHaveProperty('share')
})

it('filters ads from raw arrays and reads escaped legacy markup without leaking action metadata', () => {
    const page = parseFeedPage([
        { appid: 6600, key: 'ad', opuin: '10' },
        {
            key: 'post',
            opuin: '10',
            curkey: 'secret',
            operation: { busi_param: { hidden: true } },
            html: '<div class="x f-info y">A&amp;B<br>&#x4f60;&#22909;</div><a data-islike="1" data-likecnt="5"></a>'
        }
    ])
    expect(page.items).toHaveLength(1)
    const post = toPublicPost(page.items[0]!)
    expect(post).toMatchObject({
        id: 'post',
        authorId: '10',
        content: 'A&B\n你好',
        likeCount: 5,
        liked: true
    })
    expect(JSON.stringify(post)).not.toMatch(/secret|hidden|action/u)
})

it('reads legacy rows alongside main pagination metadata', () => {
    const page = parseFeedPage({
        data: {
            main: { attach: 'next', hasMoreFeeds: 1 },
            data: [{ key: 'post', opuin: '10' }]
        }
    })
    expect(page).toMatchObject({
        cursor: 'next',
        hasMore: true,
        items: [{ id: 'post', authorId: '10' }]
    })
})

it('distinguishes sparse details from explicit zero likes and preserves independent action fields', () => {
    const list = parseProtocolPost({
        id: { cellid: 'p' },
        uin: '10',
        comm: { time: 1690000000, curkey: 'current', unikey: 'unlike' },
        operation: { busi_param: { source: 'feed' } },
        like: { num: 5, isliked: 1 }
    })
    const detail = mergeProtocolPost(list, {
        cell_summary: { summary: '详情' }
    })
    expect(detail).toMatchObject({
        content: '详情',
        likeCount: 5,
        liked: true,
        createdAt: '2023-07-22T04:26:40.000Z'
    })
    expect(
        mergeProtocolPost(detail, {
            like: { num: 0, isliked: 0 },
            html: '<a data-islike="1" data-likecnt="5"></a>',
            curkey: 'changed'
        })
    ).toMatchObject({
        likeCount: 0,
        liked: false,
        action: {
            currentLikeKey: 'changed',
            unlikeKey: 'unlike',
            businessParameters: { source: 'feed' }
        }
    })
})

it('replaces previews on a nonempty or complete detail, retaining a count for missing replies', () => {
    const root = {
        tid: 'root',
        uin: '11',
        replynum: 1,
        list_3: [{ tid: 'r', uin: '12' }]
    }
    const preview = parseProtocolPost({
        fid: 'p',
        uin: '10',
        cmtnum: 1,
        commentlist: [root]
    })
    expect(preview).toMatchObject({ commentCount: 1, commentsComplete: false })
    const complete = mergeProtocolPost(preview, {
        cmtnum: 1,
        commentlist: [root]
    })
    expect(complete.commentsComplete).toBe(true)
    const sparse = mergeProtocolPost(complete, { commentlist: [] })
    expect(sparse.comments).toHaveLength(2)
    expect(sparse.commentsComplete).toBe(false)
    const fresh = mergeProtocolPost(sparse, {
        comment: { num: 2, comments: [{ tid: 'new', uin: '15' }] }
    })
    expect(fresh).toMatchObject({
        comments: [{ id: 'new' }],
        commentCount: 2,
        commentsComplete: false
    })
    expect(
        mergeProtocolPost(fresh, { cmtnum: 0, commentlist: [] })
    ).toMatchObject({
        comments: [],
        commentsComplete: true,
        commentCount: 0
    })
})
