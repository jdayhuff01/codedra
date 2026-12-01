from fastapi import APIRouter

from app.deps import CurrentUser

router = APIRouter(prefix="/users")


@router.get("/me")
async def read_me(user: CurrentUser):
    return {"id": user.id}
