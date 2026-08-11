"""Result-publication models kept independent from benchmark Run state."""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Any, Dict, List, Optional
from uuid import uuid4

from pydantic import BaseModel, Field


def publication_utcnow() -> datetime:
    return datetime.now(timezone.utc)


class PublicationStatus(str, Enum):
    PENDING = "pending"
    SUBMITTED = "submitted"
    FAILED = "failed"


class ResultPublication(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid4()))
    run_id: str
    payload_hash: str
    target_state: str = "submitted_pending_review"
    status: PublicationStatus = PublicationStatus.PENDING
    prism_run_id: Optional[str] = None
    prism_state: Optional[str] = None
    warnings: List[str] = Field(default_factory=list)
    failure_code: Optional[str] = None
    failure_detail: Optional[str] = None
    created_at: datetime = Field(default_factory=publication_utcnow)
    updated_at: datetime = Field(default_factory=publication_utcnow)
    version: int = 1
