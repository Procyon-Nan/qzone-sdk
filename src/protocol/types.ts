import type {
    QzoneComment,
    QzoneId,
    QzoneMedia,
    QzonePost,
    QzoneShareCard
} from '../types.js'

export interface ProtocolPostAction {
    readonly albumBatch?: AlbumBatchTarget
    readonly appId: number
    readonly currentLikeKey: string
    readonly unlikeKey: string
    readonly topicId: string
    readonly businessParameters: Readonly<Record<string, unknown>>
}

export interface AlbumBatchTarget {
    readonly albumId: string
    readonly photoId: string
    readonly batchId: string
}

// Public objects retain their exact batch without exposing protocol fields.
const albumReferences = new WeakMap<object, ProtocolPostAction>()

export function albumActionOf(post: object): ProtocolPostAction | undefined {
    return albumReferences.get(post)
}

export interface ProtocolPost {
    readonly id: QzoneId
    readonly authorId: QzoneId
    readonly authorNickname: string
    readonly authorAvatarUrl?: string
    readonly content: string
    readonly createdAt: string | null
    readonly likeCount: number
    readonly commentCount: number
    readonly liked: boolean
    readonly media: readonly QzoneMedia[]
    readonly share?: Partial<QzoneShareCard>
    readonly comments: readonly QzoneComment[]
    readonly commentsComplete: boolean
    readonly commentSnapshotPresent: boolean
    readonly action: ProtocolPostAction
}

export interface ProtocolFeedPage {
    readonly items: readonly ProtocolPost[]
    readonly cursor: string | null
    readonly hasMore: boolean
}

export function toPublicPost(post: ProtocolPost): QzonePost {
    const result = Object.freeze({
        id: post.id,
        authorId: post.authorId,
        author: Object.freeze({
            id: post.authorId,
            nickname: post.authorNickname,
            ...(post.authorAvatarUrl ? { avatarUrl: post.authorAvatarUrl } : {})
        }),
        content: post.content,
        ...(post.share && Object.values(post.share).some(Boolean)
            ? {
                  share: Object.freeze({
                      title: '',
                      summary: '',
                      ...post.share
                  })
              }
            : {}),
        createdAt: post.createdAt,
        likeCount: post.likeCount,
        commentCount: post.commentCount,
        liked: post.liked,
        media: Object.freeze(
            post.media.filter((m) => m.kind !== 'video' || m.url)
        ),
        comments: Object.freeze([...post.comments]),
        commentsComplete: post.commentsComplete
    })
    if (post.action.albumBatch) albumReferences.set(result, post.action)
    return result
}
