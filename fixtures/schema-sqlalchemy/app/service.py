from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.comment import Comment
from app.models.post import Post
from app.models.user import User


async def add_comment(session: AsyncSession, post_id, body: str) -> Comment:
    comment = Comment(post_id=post_id, body=body)
    session.add(comment)
    await session.commit()
    return comment


async def list_comments(session: AsyncSession, post_id):
    result = await session.execute(select(Comment).where(Comment.post_id == post_id))
    return result.scalars().all()


async def hide_post(session: AsyncSession, post_id) -> None:
    await session.execute(update(Post).where(Post.id == post_id).values(deleted_at=None))


async def top_authors(session: AsyncSession):
    # Reads posts, and users through the join; the filter's model isn't counted.
    rows = await session.execute(
        select(Post.author_id, func.count(Post.id).label("n"))
        .join(User, User.id == Post.author_id)
        .where(Comment.body != "")
        .group_by(Post.author_id)
    )
    return rows.all()
