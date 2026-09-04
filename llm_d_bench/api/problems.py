"""Uniform Problem Details responses for Prism API modules."""

from __future__ import annotations

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from llm_d_bench.utils.problems import problem

__all__ = ["install_problem_handlers", "problem"]


def install_problem_handlers(app: FastAPI) -> None:
    @app.exception_handler(HTTPException)
    async def http_problem(_request: Request, error: HTTPException) -> JSONResponse:
        return problem(error.status_code, "Request failed", error.detail, "request_failed")

    @app.exception_handler(RequestValidationError)
    async def validation_problem(_request: Request, error: RequestValidationError) -> JSONResponse:
        details = []
        for item in error.errors():
            location = ".".join(str(part) for part in item.get("loc", ()) if part != "body")
            message = str(item.get("msg") or "invalid value")
            details.append(f"{location}: {message}" if location else message)
        return problem(422, "Request validation failed", "; ".join(details), "validation_failed")