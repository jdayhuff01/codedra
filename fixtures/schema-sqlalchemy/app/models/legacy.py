# A second database, in the older SQLAlchemy style: declarative_base(), Column(), and a Table().
from sqlalchemy import Column, ForeignKey, Integer, String, Table
from sqlalchemy.orm import declarative_base, relationship

LegacyBase = declarative_base()

audit_tags = Table(
    "audit_tags",
    LegacyBase.metadata,
    Column("audit_id", Integer, ForeignKey("audit_log.id"), primary_key=True),
    Column("tag", String(50), primary_key=True),
)


class AuditLog(LegacyBase):
    __tablename__ = "audit_log"

    id = Column(Integer, primary_key=True)
    action = Column(String(80), nullable=False)
    detail = Column("details", String)

    tags = relationship("AuditTag", secondary=audit_tags)
