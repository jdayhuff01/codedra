from datetime import datetime

from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class TimestampMixin:
    """Not a table: its columns are added to every table that inherits it."""

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class SoftDelete(Base):
    __abstract__ = True

    deleted_at: Mapped[datetime | None]
