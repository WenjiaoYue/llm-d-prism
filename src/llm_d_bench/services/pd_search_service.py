"""PD candidate normalization and provenance capture for Search Runs."""

from __future__ import annotations

from typing import Any

from llm_d_bench.api.models.pd_search import PDSearchRequest
from llm_d_bench.core.run_models import stable_hash
from llm_d_bench.services.aic_provider import AICProvider, CandidateBatch


class PDSearchService:
    """Turns explicit or provider-generated AIC seeds into frozen PD candidates."""

    def __init__(self, provider: AICProvider | None = None) -> None:
        self._provider = provider

    async def generate_candidates(self, request: PDSearchRequest) -> CandidateBatch:
        if request.aic_candidates:
            batch = CandidateBatch(
                candidates=request.aic_candidates,
                provider_name="request-seeds",
                provider_version="v1",
                source_payload={"candidate_count": len(request.aic_candidates)},
            )
        elif self._provider is not None:
            batch = await self._provider.generate(request.model_dump(mode="json"))
        else:
            batch = CandidateBatch(candidates=[], provider_name="none", provider_version="v1")

        candidates: list[dict[str, Any]] = []
        seen: set[tuple[int, int, int, int]] = set()
        for seed in batch.candidates:
            normalized = self._normalize_pd_seed(seed, request.total_gpus)
            if normalized is None:
                continue
            identity = (
                normalized["prefill_tp"], normalized["prefill_replicas"],
                normalized["decode_tp"], normalized["decode_replicas"],
            )
            if identity in seen:
                continue
            seen.add(identity)
            candidates.append(normalized)

        source = {
            "provider": batch.provider_name,
            "provider_version": batch.provider_version,
            "source_payload": batch.source_payload,
        }
        return CandidateBatch(
            candidates=candidates,
            provider_name=batch.provider_name,
            provider_version=batch.provider_version,
            source_payload={**source, "source_payload_hash": stable_hash(source)},
        )

    @staticmethod
    def _normalize_pd_seed(seed: dict[str, Any], total_gpus: int) -> dict[str, Any] | None:
        try:
            prefill_tp = int(seed.get("prefill_tp", seed.get("p_tp", 1)))
            prefill_replicas = int(seed.get("prefill_replicas", seed.get("p_replicas", 1)))
            decode_tp = int(seed.get("decode_tp", seed.get("d_tp", 1)))
            decode_replicas = int(seed.get("decode_replicas", seed.get("d_replicas", 1)))
        except (TypeError, ValueError):
            return None
        if min(prefill_tp, prefill_replicas, decode_tp, decode_replicas) < 1:
            return None
        used_gpus = prefill_tp * prefill_replicas + decode_tp * decode_replicas
        if used_gpus > total_gpus:
            return None
        return {
            "type": "pd",
            "guide": "pd-disaggregation",
            "prefill_tp": prefill_tp,
            "prefill_replicas": prefill_replicas,
            "decode_tp": decode_tp,
            "decode_replicas": decode_replicas,
            "prefill_gpus": prefill_tp * prefill_replicas,
            "decode_gpus": decode_tp * decode_replicas,
            "total_gpus_used": used_gpus,
            "config_id": f"aic-p{prefill_tp}x{prefill_replicas}-d{decode_tp}x{decode_replicas}",
            "source": "aiconfigurator_seed",
        }