import httpx

WEBHOOK_URL = "https://hooks.example.com/items"


async def notify_new_item(item_id: int) -> None:
    async with httpx.AsyncClient(timeout=5) as client:
        await client.post(WEBHOOK_URL, json={"item_id": item_id})
