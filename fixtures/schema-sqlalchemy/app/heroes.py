# SQLModel: only classes with table=True are tables. HeroBase (in lookalikes.py) adds its fields to Hero.
from sqlmodel import Field, Relationship, SQLModel

from app.lookalikes import HeroBase


class Team(SQLModel, table=True):
    id: int | None = Field(default=None, primary_key=True)
    name: str = Field(index=True)

    heroes: list["Hero"] = Relationship(back_populates="team")


class Hero(HeroBase, table=True):
    id: int | None = Field(default=None, primary_key=True)
    team_id: int | None = Field(default=None, foreign_key="team.id")

    team: Team | None = Relationship(back_populates="heroes")
