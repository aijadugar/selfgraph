from __future__ import annotations

import asyncio
import functools
import inspect
import threading
from collections.abc import AsyncIterator, Callable, Coroutine, Iterator
from typing import Any, Concatenate, ParamSpec, TypeVar, cast, get_args

from typing_extensions import Unpack

from .client import SelfGraph, _ConnectionOptions, _GraphOptions
from .code import Code
from .errors import CLOSED_MESSAGE, StoreError, ValidationError
from .ids import type_name
from .insert import Insert
from .protocols import GraphStore
from .resources import Decisions, Entities, Maintenance, Preferences, Relations, Sources
from .schema import Schema

__all__ = ["SyncSelfGraph"]


_P = ParamSpec("_P")
_Result = TypeVar("_Result")
_Item = TypeVar("_Item")


def _sync(
    method: Callable[Concatenate[Any, _P], Coroutine[Any, Any, _Result]],
) -> Callable[Concatenate[Any, _P], _Result]:
    """Mirror an async method as a blocking one with the same parameters and result type."""

    @functools.wraps(method)
    def call(self: SyncSelfGraph | _SyncResource, *args: _P.args, **kwargs: _P.kwargs) -> _Result:
        return self._run(getattr(self._target, method.__name__)(*args, **kwargs))

    return call


def _sync_iter(
    method: Callable[Concatenate[Any, _P], AsyncIterator[_Item]],
) -> Callable[Concatenate[Any, _P], Iterator[_Item]]:
    """Mirror a method that returns an async iterator as one that returns a blocking iterator."""

    @functools.wraps(method)
    def call(self: SyncSelfGraph | _SyncResource, *args: _P.args, **kwargs: _P.kwargs) -> Iterator[_Item]:
        return _drain(self._run, getattr(self._target, method.__name__)(*args, **kwargs))

    sig = inspect.signature(method, eval_str=True)
    call.__signature__ = sig.replace(return_annotation=Iterator[get_args(sig.return_annotation)[0]])  # type: ignore[attr-defined]
    return call


async def _cancel_tasks() -> None:
    """Cancel every other task on the running loop and wait for each to end, so the loop can close.

    @return (None): nothing.
    """
    tasks = asyncio.all_tasks() - {asyncio.current_task()}
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


def _drain(run: Callable[[Coroutine[Any, Any, _Item]], _Item], items: AsyncIterator[_Item]) -> Iterator[_Item]:
    """Yield each item of an async iterator, awaiting every step on the graph's event loop."""
    while True:
        try:
            yield run(cast(Coroutine[Any, Any, _Item], items.__anext__()))
        except StopAsyncIteration:
            return


class _SyncResource:
    def __init__(self, target: object, run: Callable[[Coroutine[Any, Any, Any]], Any]) -> None:
        self._target = target
        self._run = run


class _SyncEntities(_SyncResource):
    create = _sync(Entities.create)
    get = _sync(Entities.get)
    get_many = _sync(Entities.get_many)
    count = _sync(Entities.count)
    list = _sync(Entities.list)
    find = _sync(Entities.find)
    evidence = _sync(Entities.evidence)
    merges = _sync(Entities.merges)
    merge = _sync(Entities.merge)
    unmerge = _sync(Entities.unmerge)
    retype = _sync(Entities.retype)
    iterate = _sync_iter(Entities.iterate)
    update = _sync(Entities.update)
    update_many = _sync(Entities.update_many)
    delete = _sync(Entities.delete)
    delete_many = _sync(Entities.delete_many)


class _SyncRelations(_SyncResource):
    create = _sync(Relations.create)
    get = _sync(Relations.get)
    list = _sync(Relations.list)
    iterate = _sync_iter(Relations.iterate)
    count = _sync(Relations.count)
    update = _sync(Relations.update)
    correct = _sync(Relations.correct)
    end = _sync(Relations.end)
    update_many = _sync(Relations.update_many)
    evidence = _sync(Relations.evidence)
    versions = _sync(Relations.versions)
    certify = _sync(Relations.certify)
    uncertify = _sync(Relations.uncertify)
    delete = _sync(Relations.delete)
    delete_many = _sync(Relations.delete_many)


class _SyncPreferences(_SyncResource):
    create = _sync(Preferences.create)
    get = _sync(Preferences.get)
    list = _sync(Preferences.list)
    iterate = _sync_iter(Preferences.iterate)
    versions = _sync(Preferences.versions)
    update = _sync(Preferences.update)
    correct = _sync(Preferences.correct)
    delete = _sync(Preferences.delete)


class _SyncDecisions(_SyncResource):
    create = _sync(Decisions.create)
    get = _sync(Decisions.get)
    list = _sync(Decisions.list)
    iterate = _sync_iter(Decisions.iterate)
    update = _sync(Decisions.update)
    correct = _sync(Decisions.correct)
    delete = _sync(Decisions.delete)


class _SyncSources(_SyncResource):
    list = _sync(Sources.list)
    get = _sync(Sources.get)
    check_quotes = _sync(Sources.check_quotes)
    retire = _sync(Sources.retire)
    erase = _sync(Sources.erase)


class _SyncMaintenance(_SyncResource):
    decay = _sync(Maintenance.decay)
    prune = _sync(Maintenance.prune)
    dedupe_relations = _sync(Maintenance.dedupe_relations)
    duplicate_entities = _sync(Maintenance.duplicate_entities)
    rename_type = _sync(Maintenance.rename_type)
    migrate_attributes = _sync(Maintenance.migrate_attributes)


class _SyncInsert(_SyncResource):
    text = _sync(Insert.text)
    sync = _sync(Insert.sync)
    facts = _sync(Insert.facts)
    extract = _sync(Insert.extract)
    waiting = _sync(Insert.waiting)
    upsert_text = text
    upsert_facts = facts


class _SyncCode(_SyncResource):
    index = _sync(Code.index)
    commits = _sync(Code.commits)
    impact = _sync(Code.impact)
    change_impact = _sync(Code.change_impact)
    unused = _sync(Code.unused)
    endpoints = _sync(Code.endpoints)


class SyncSelfGraph:
    """Build and query a knowledge graph through synchronous methods."""

    def __init__(self, store: GraphStore | None = None, **kwargs: Unpack[_GraphOptions]) -> None:
        self._bind(SelfGraph(store, **kwargs))

    @classmethod
    def from_env(cls, **overrides: Unpack[_ConnectionOptions]) -> SyncSelfGraph:
        """Build a graph from SELFGRAPH_* environment variables.

        Args:
            **overrides: GraphSettings fields that take precedence over the environment.

        Returns:
            The constructed graph.
        """
        return cls._of(SelfGraph.from_env(**overrides))

    @classmethod
    def connect(cls, **settings: Unpack[_ConnectionOptions]) -> SyncSelfGraph:
        """Build a graph from store and LLM settings without importing a store class.

        Args:
            **settings: GraphSettings fields such as store, uri, auth, namespace, llm_provider, llm_model.

        Returns:
            The constructed graph.
        """
        return cls._of(SelfGraph.connect(**settings))

    @classmethod
    def from_graph(cls, graph: SelfGraph) -> SyncSelfGraph:
        """Wrap an existing SelfGraph, which keeps its store, namespace and options.

        Calls run on this wrapper's own event loop. Closing either one closes the graph.

        Args:
            graph: the SelfGraph to wrap.

        Returns:
            The blocking graph.
        """
        if not isinstance(graph, SelfGraph):
            raise ValidationError(f"graph must be a SelfGraph, got {type_name(graph)}", field="graph")
        return cls._of(graph)

    @classmethod
    def _of(cls, graph: SelfGraph) -> SyncSelfGraph:
        obj = cls.__new__(cls)
        obj._bind(graph)
        return obj

    def _bind(self, graph: SelfGraph) -> None:
        self._loop = asyncio.new_event_loop()
        self._loop_lock = threading.RLock()
        self._target = graph
        self.store = graph.store
        self.entities = _SyncEntities(graph.entities, self._run)
        self.relations = _SyncRelations(graph.relations, self._run)
        self.preferences = _SyncPreferences(graph.preferences, self._run)
        self.decisions = _SyncDecisions(graph.decisions, self._run)
        self.sources = _SyncSources(graph.sources, self._run)
        self.maintenance = _SyncMaintenance(graph.maintenance, self._run)
        self.insert = _SyncInsert(graph.insert, self._run)
        self.content = self.insert
        self.code = _SyncCode(graph.code, self._run)

    @property
    def graph(self) -> SelfGraph:
        """The SelfGraph behind this one, for async code that shares it.

        @return (SelfGraph): the graph.
        """
        return self._target

    @property
    def namespace(self) -> str:
        """The namespace this graph reads and writes, read-only; open another graph for another one.

        @return (str): the namespace.
        """
        return self._target.namespace

    @property
    def schema(self) -> Schema | None:
        """The graph-level schema, read-only.

        @return (Schema | None): the schema, or None when none is set.
        """
        return self._target.schema

    @property
    def tiers(self) -> dict[str, str]:
        """The level and the tier each capability runs at by default.

        @return (dict[str, str]): the level, the cap, and each capability's default tier.
        """
        return self._target.tiers

    def _run(self, coro: Coroutine[Any, Any, _Result]) -> _Result:
        """Run a graph operation to completion on the graph's private event loop."""
        with self._loop_lock:
            if self._loop.is_closed():
                coro.close()
                raise StoreError(CLOSED_MESSAGE, code="graph_closed")
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                return self._loop.run_until_complete(coro)

            out: dict[str, Any] = {}

            def worker() -> None:
                try:
                    out["value"] = self._loop.run_until_complete(coro)
                except BaseException as exc:  # noqa: BLE001
                    out["error"] = exc

            thread = threading.Thread(target=worker)
            thread.start()
            thread.join()
            if "error" in out:
                raise out["error"]
            return cast(_Result, out["value"])

    initialize = _sync(SelfGraph.initialize)

    def close(self) -> None:
        """Close the underlying store connection and the private event loop; safe to call twice.

        @return (None): nothing.
        """
        with self._loop_lock:
            if self._loop.is_closed():
                return
            try:
                self._run(self._target.close())
            finally:
                if not self._loop.is_closed():
                    self._run(_cancel_tasks())
                    self._loop.close()

    run_cypher = _sync(SelfGraph.run_cypher)
    query = _sync(SelfGraph.query)
    retrieve = _sync(SelfGraph.retrieve)
    check_citations = _sync(SelfGraph.check_citations)
    search = _sync(SelfGraph.search)
    check_answerable = _sync(SelfGraph.check_answerable)
    neighbors = _sync(SelfGraph.neighbors)
    find_path = _sync(SelfGraph.find_path)
    diff = _sync(SelfGraph.diff)
    readiness = _sync(SelfGraph.readiness)
    suggest_schema = _sync(SelfGraph.suggest_schema)
    namespaces = _sync(SelfGraph.namespaces)
    export_obsidian = _sync(SelfGraph.export_obsidian)
    export_facts = _sync(SelfGraph.export_facts)
    export_snapshot = _sync(SelfGraph.export_snapshot)
    import_snapshot = _sync(SelfGraph.import_snapshot)
    drop_namespace = _sync(SelfGraph.drop_namespace)

    def __enter__(self) -> SyncSelfGraph:
        """Initialize the store and return the graph for use in a with block, closing it when that fails.

        @return (SyncSelfGraph): this graph.
        """
        try:
            self.initialize()
        except BaseException:
            self.close()
            raise
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
