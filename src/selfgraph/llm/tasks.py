from __future__ import annotations

from collections.abc import Mapping
from typing import TypedDict

from ..errors import ValidationError, needs_llm
from ..ids import MAX_SAFE_INTEGER
from ..models import LLMConfig, as_input
from ..protocols import LLMClient
from ..tiers import clamp
from .base import EmbedderArg, LLMArg, model_shorthand, resolve_llm, with_max_tokens

__all__ = ["LLMTasks", "LLMTask", "EmbeddingTask"]

PASSES = ("entities", "relations", "preferences", "decisions")
QUOTED_PASSES = ("relations", "preferences", "decisions")
_EMBEDDING_TASKS = ("seeds", "rerank")


class LLMTask(TypedDict, total=False):
    enabled: bool
    model: LLMArg | None
    max_tokens: int
    quotes: bool


class EmbeddingTask(TypedDict, total=False):
    enabled: bool
    model: EmbedderArg | None


class LLMTasks(TypedDict, total=False):
    entities: LLMTask
    relations: LLMTask
    preferences: LLMTask
    decisions: LLMTask
    resolution: LLMTask
    contradiction: LLMTask
    seeds: EmbeddingTask
    rerank: EmbeddingTask


def check_llm_tasks(tasks: LLMTasks | None) -> LLMTasks:
    """Validate task names and option shapes.

    @param tasks (LLMTasks | None): task settings.
    @return (LLMTasks): the checked settings.
    """
    if tasks is None:
        return {}
    if not isinstance(tasks, Mapping):
        raise ValidationError("llm_tasks must be an object", code="invalid_setting", field="llm_tasks")
    for name, task in tasks.items():
        if name not in LLMTasks.__annotations__:
            raise ValidationError("llm_tasks contains an unknown task", code="invalid_setting", field="llm_tasks")
        embedding = name in _EMBEDDING_TASKS
        limit = task.get("max_tokens", 1) if isinstance(task, Mapping) else 1
        allowed = {
            "enabled",
            "model",
            *(() if embedding else ("max_tokens",)),
            *(("quotes",) if name in QUOTED_PASSES else ()),
        }
        if (
            not isinstance(task, Mapping)
            or task.keys() - allowed
            or any(key in task and type(task[key]) is not bool for key in ("enabled", "quotes"))
            or type(limit) is not int
            or not 1 <= limit <= MAX_SAFE_INTEGER
        ):
            fields = (
                "enabled (boolean) and model"
                if embedding
                else "enabled (boolean), model, max_tokens (positive integer), and quotes (boolean)"
                if name in QUOTED_PASSES
                else "enabled (boolean), model, and max_tokens (positive integer)"
            )
            raise ValidationError(
                f"llm_tasks.{name} must be an object with optional {fields} fields",
                code="invalid_setting",
                field=f"llm_tasks.{name}",
            )
    return tasks


def task_client(tasks: LLMTasks, name: str, model: LLMClient | None, fallback: LLMClient | None) -> LLMClient | None:
    """Apply a task's max_tokens, or the graph's when the task's own model leaves it unset.

    @param tasks (LLMTasks): the task settings.
    @param name (str): the task.
    @param model (LLMClient | None): the task's resolved model.
    @param fallback (LLMClient | None): the graph LLM.
    @return (LLMClient | None): the model with its output token limit.
    """
    if model is None:
        return None
    limit = tasks.get(name, {}).get("max_tokens")
    if limit is None and model is not fallback and getattr(model, "max_tokens", 0) is None:
        limit = getattr(fallback, "max_tokens", None)
    return with_max_tokens(model, limit, f"llm_tasks.{name}.max_tokens")


def task_tier(name: str, requested: str, enabled: bool | None, cap: str) -> str:
    """Apply the graph and task ceilings.

    @param name (str): the tier ladder.
    @param requested (str): the requested tier.
    @param enabled (bool | None): the task switch.
    @param cap (str): the graph ceiling.
    @return (str): the effective tier.
    """
    if enabled is False and cap == "max":
        cap = "balanced"
    return clamp(name, requested, cap)


def _llm_config(llm: LLMArg | None) -> LLMConfig | None:
    """Read an llm argument as settings.

    @param llm (LLMArg | None): a shorthand, an LLMConfig, a mapping of its fields, or a client.
    @return (LLMConfig | None): its settings, or None for a client or no LLM.
    """
    if isinstance(llm, str):
        return model_shorthand(llm)
    if isinstance(llm, LLMConfig):
        return llm
    if isinstance(llm, Mapping) and ("provider" in llm or "model" in llm):
        return as_input(LLMConfig, llm, "llm config")
    return None


def task_llm(model: LLMArg | None, graph: LLMArg | None) -> LLMClient | None:
    """Resolve a task model, filling its unset api_key and base_url from a graph LLM of the same provider.

    @param model (LLMArg | None): the task model.
    @param graph (LLMArg | None): the graph llm argument.
    @return (LLMClient | None): the task client, or None when the task names no model.
    """
    own = _llm_config(model)
    base = _llm_config(graph) if own is not None else None
    if own is None or base is None or own.provider.lower() != base.provider.lower():
        return resolve_llm(model)
    inherited = {key: getattr(base, key) for key in ("api_key", "base_url") if getattr(own, key) is None}
    return resolve_llm(LLMConfig.model_validate({**dict(own), **inherited}))


def extraction_models(
    tasks: LLMTasks, fallback: LLMClient | None, graph: LLMArg | None = None
) -> dict[str, LLMClient | None]:
    """Resolve enabled extraction passes.

    @param tasks (LLMTasks): the task settings.
    @param fallback (LLMClient | None): the graph LLM.
    @param graph (LLMArg | None): the graph llm argument whose api_key and base_url task models inherit.
    @return (dict): each pass model, or None for a disabled pass; raises ValidationError when every pass is disabled.
    """
    if all(tasks.get(name, {}).get("enabled") is False for name in PASSES):
        raise ValidationError(
            f"llm_tasks disables every extraction pass, so LLM extraction would find nothing; enable one of "
            f"{', '.join(PASSES)}, or set extraction to 'regex'",
            code="invalid_setting",
            field="llm_tasks",
        )
    models = {}
    for name in PASSES:
        task = tasks.get(name, {})
        model = None
        if task.get("enabled") is not False:
            override = task_llm(task.get("model"), graph)
            model = task_client(tasks, name, fallback if override is None else override, fallback)
            if model is None:
                raise needs_llm("extraction 'llm'")
        models[name] = model
    return models


def resolved_passes(tasks: LLMTasks, fallback: LLMClient | None, graph: LLMArg | None = None) -> LLMTasks:
    return {
        name: {
            "enabled": model is not None,
            "model": model,
            **({"quotes": True} if tasks.get(name, {}).get("quotes") else {}),
        }
        for name, model in extraction_models(tasks, fallback, graph).items()
    }
