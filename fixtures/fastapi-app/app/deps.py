from typing import Annotated

from fastapi import Depends, Header, HTTPException
from sqlalchemy import select

from app.database import SessionDep
from app.models import User


# A dependency with its own dependency (through the SessionDep alias): get_current_user → get_db.
async def get_current_user(db: SessionDep, x_api_key: str = Header()) -> User:
    result = await db.execute(select(User).where(User.api_key == x_api_key))
    user = result.scalar_one_or_none()
    if user is None:
        raise HTTPException(status_code=401)
    return user


CurrentUser = Annotated[User, Depends(get_current_user)]


def verify_client(x_client: str = Header()) -> None:
    if not x_client:
        raise HTTPException(status_code=400)
