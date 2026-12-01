from fastapi import FastAPI, Request

from app.routers import items, users

app = FastAPI(title="Fixture")


# Middleware registered with a decorator: runs before every route.
@app.middleware("http")
async def add_timing_header(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Timing"] = "0"
    return response


# include_router with an extra prefix on top of the router's own prefix: /api/items/...
app.include_router(items.router, prefix="/api")
app.include_router(users.router)


@app.get("/health")
async def health():
    return {"ok": True}
