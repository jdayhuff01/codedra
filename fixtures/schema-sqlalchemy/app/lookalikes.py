# Classes that look like tables but aren't. None of these may become a table on the map.
import uuid
from dataclasses import dataclass

import factory
from pydantic import BaseModel
from sqlmodel import Field, SQLModel


class CommentOut(BaseModel):
    id: uuid.UUID
    body: str


@dataclass
class Bookmark:
    id: int
    url: str


class HeroBase(SQLModel):
    name: str


class CommentFactory(factory.Factory):
    class Meta:
        model = dict

    body = "hello"
