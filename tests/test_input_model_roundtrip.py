import random

import pytest

import selfgraph
from selfgraph import (
    CertificationInput,
    DecisionTraceInput,
    Definition,
    EntityInput,
    EntityType,
    EvidenceInput,
    ExportFacts,
    Extraction,
    ExtractionInstructions,
    ExtractionPrompts,
    LLMConfig,
    PlanFilter,
    PlanNode,
    PlanOrder,
    PlanRelation,
    PreferenceInput,
    PromptTemplate,
    PropertySpec,
    QueryPlan,
    RelationEndpoint,
    RelationInput,
    RelationType,
    Schema,
    TermMapping,
    models,
)
from selfgraph.models import InputModel, _nested_input, key_hint

_PERSON = {"name": "Person"}
_RELATION_TYPE = {"type": "KNOWS", "from": {"types": ["Person"], "max_count": 2}}
_EVIDENCE = {"source_id": "source", "quote": "Alice knows Bob."}
_CERTIFICATION = {"by": "reviewer", "at": "2026-01-01"}
_RELATION = {
    "from_entity": "person:alice",
    "type": "KNOWS",
    "to_entity": "person:bob",
    "evidence": [_EVIDENCE],
    "certifications": [_CERTIFICATION],
}
_PROMPT = {"system": "Extract named people.", "user": "{text}", "version": "1"}
_PLAN = {
    "nodes": [{"var": "p", "type": "Person"}, {"var": "c", "type": "Company"}],
    "relations": [{"var": "r", "type": "WORKS_AT", "from_node": "p", "to_node": "c"}],
    "where": [{"field": "p.name", "op": "in", "value": ["Alice"]}],
    "select": ["p.name"],
    "order_by": [{"field": "p.name", "descending": True}],
}

_INPUTS = {
    CertificationInput: _CERTIFICATION,
    DecisionTraceInput: {"title": "Use SelfGraph", "steps": ["relation:knows"]},
    Definition: {"name": "Contact", "expression": "A person you know"},
    EntityInput: {"type": "Person", "name": "Alice"},
    EntityType: _PERSON,
    EvidenceInput: _EVIDENCE,
    ExportFacts: {"relations": [_RELATION]},
    Extraction: {"relations": [_RELATION]},
    ExtractionInstructions: {"entities": "Include named people."},
    ExtractionPrompts: {"entities": _PROMPT},
    LLMConfig: {"provider": "openai", "model": "gpt-4o-mini"},
    PlanFilter: _PLAN["where"][0],
    PlanNode: _PLAN["nodes"][0],
    PlanOrder: _PLAN["order_by"][0],
    PlanRelation: _PLAN["relations"][0],
    PreferenceInput: {"subject_entity": "person:alice", "key": "friend", "value_entity": "person:bob"},
    PromptTemplate: _PROMPT,
    PropertySpec: {"name": "active", "type": "boolean"},
    QueryPlan: _PLAN,
    RelationEndpoint: _RELATION_TYPE["from"],
    RelationInput: _RELATION,
    RelationType: _RELATION_TYPE,
    Schema: {"entities": [_PERSON], "relations": [_RELATION_TYPE]},
    TermMapping: {"table": "contacts", "column": "name"},
}


@pytest.mark.parametrize("mode", ["python", "json"])
def test_input_model_accepts_its_default_dump(mode):
    exports = [vars(selfgraph).get(name) for name in selfgraph.__all__]
    assert set(_INPUTS) == {model for model in exports if isinstance(model, type) and issubclass(model, InputModel)}
    for model_type, payload in _INPUTS.items():
        model = model_type.model_validate(payload)
        assert model_type.model_validate(model.model_dump(mode=mode)) == model, model_type.__name__


def _reference_unknown_keys(model, value, path=""):
    if not isinstance(value, dict):
        return []
    fields = {field.alias or name: field for name, field in model.model_fields.items()}
    fields.update(model.model_fields)
    found = [(path, key, list(fields)) for key in sorted(str(k) for k in value if k not in fields)]
    for key, field in fields.items():
        nested, many = _nested_input(field.annotation)
        if nested is None or key not in value:
            continue
        items = value[key] if many else [value[key]]
        if many and not isinstance(items, list | tuple):
            continue
        for i, item in enumerate(items):
            at = f"{path}.{key}" if path else key
            found += _reference_unknown_keys(nested, item, f"{at}[{i}]" if many else at)
    return found


def _reference_unknown_key(model, value, label):
    found = _reference_unknown_keys(model, value)
    if not found:
        return None
    path, key, valid = found[0]
    where = f"{label}.{path}" if path else label
    message = f"unknown key {key!r} in {where}{key_hint(key, valid)}"
    more = [f"{at}.{name}" if at else name for at, name, _ in found[1:]]
    if more:
        message += f"; also unknown: {', '.join(more[:8])}" + (f" and {len(more) - 8} more" if len(more) > 8 else "")
    return (message, f"{path}.{key}" if path else key)


def _sprinkle(rng, value):
    if isinstance(value, list):
        return [_sprinkle(rng, item) for item in value]
    if not isinstance(value, dict):
        return value
    out = {key: _sprinkle(rng, item) for key, item in value.items()}
    if rng.random() < 0.3:
        out[rng.choice(["nmae", "zz", "Type", "evidnce", "from_entity_"])] = 1
    return out


@pytest.mark.parametrize("seed", range(10))
def test_unknown_key_check_matches_the_per_call_walk_and_reads_each_layout_once(seed, monkeypatch):
    rng = random.Random(seed)
    layouts = []
    real = models._nested_input
    monkeypatch.setattr(models, "_nested_input", lambda annotation: layouts.append(annotation) or real(annotation))
    payloads = [(model, _sprinkle(rng, payload)) for model, payload in _INPUTS.items() for _ in range(20)]
    payloads.append((Extraction, {"relations": [_sprinkle(rng, _RELATION) for _ in range(200)]}))
    for _ in range(2):
        for model_type, payload in payloads:
            found = models._unknown_key(model_type, payload, "input")
            assert (None if found is None else (str(found), found.field)) == _reference_unknown_key(
                model_type, payload, "input"
            )
    seen = len(layouts)
    for model_type, payload in payloads:
        models._unknown_key(model_type, payload, "input")
    assert len(layouts) == seen
