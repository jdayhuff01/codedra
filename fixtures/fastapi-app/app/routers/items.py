from fastapi import APIRouter, BackgroundTasks, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import SessionDep, get_db
from app.deps import CurrentUser, verify_client
from app.models import Item
from app.services.notify import notify_new_item
from app.services.pricing import PricingService, RateTable

# Router with its own prefix and a router-level dependency.
router = APIRouter(prefix="/items", dependencies=[Depends(verify_client)])


@router.get("/")
async def list_items(db: SessionDep):
    result = await db.execute(select(Item))
    return result.scalars().all()


@router.post("/", status_code=201)
async def create_item(
    sku: str,
    user: CurrentUser,
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(get_db),
):
    pricing = PricingService(RateTable())
    item = Item(sku=sku, price_cents=pricing.price(sku))
    db.add(item)
    await db.commit()
    # Runs after the response is sent: a fire-and-forget edge.
    background_tasks.add_task(notify_new_item, item.id)
    return item


# One handler for two methods.
@router.api_route("/{item_id}", methods=["GET", "HEAD"])
async def get_item(item_id: int, db: SessionDep):
    return await db.get(Item, item_id)
