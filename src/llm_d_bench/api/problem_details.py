"""Problem Details helpers for incremental error-contract migration."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, Optional

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from llm_d_bench.api.middleware import REQUEST_ID_STATE_KEY

DEFAULT_PROBLEM_TYPE = "about:blank"


@dataclass
class ProblemDetails:
    """RFC 7807 payload with optional extension members."""

    status: int
    title: str
    detail: Optional[str] = None
    type: str = DEFAULT_PROBLEM_TYPE
    code: Optional[str] = None
    extensions: Dict[str, Any] = field(default_factory=dict)

    def as_dict(self, request: Optional[Request] = None) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "type": self.type,
            "title": self.title,
            "status": self.status,
        }
        if self.detail:
            payload["detail"] = self.detail
        if request is not None:
            payload["instance"] = str(request.url.path)
            request_id = getattr(request.state, REQUEST_ID_STATE_KEY, None)
            if request_id:
                payload["request_id"] = request_id
        if self.code:
            payload["code"] = self.code
        payload.update(self.extensions)
        return payload


class ProblemDetailsException(Exception):
    """Opt-in exception to return RFC 7807 responses without changing legacy errors."""

    def __init__(
        self,
        *,
        status: int,
        title: str,
        detail: Optional[str] = None,
        type: str = DEFAULT_PROBLEM_TYPE,
        code: Optional[str] = None,
        extensions: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> None:
        super().__init__(detail or title)
        self.problem = ProblemDetails(
            status=status,
            title=title,
            detail=detail,
            type=type,
            code=code,
            extensions=extensions or {},
        )
        self.headers = headers or {}


def problem_response(problem: ProblemDetails, request: Optional[Request] = None) -> JSONResponse:
    """Build a JSON response for a ProblemDetails payload."""
    return JSONResponse(status_code=problem.status, content=problem.as_dict(request=request))


def install_problem_details_handler(app: FastAPI) -> None:
    """Install only opt-in Problem Details handler to preserve legacy behavior."""

    @app.exception_handler(ProblemDetailsException)
    async def _problem_details_exception_handler(
        request: Request,
        exc: ProblemDetailsException,
    ) -> JSONResponse:
        response = problem_response(exc.problem, request=request)
        for key, value in exc.headers.items():
            response.headers[key] = value
        return response
