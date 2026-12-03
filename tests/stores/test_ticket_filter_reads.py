"""Filtered Factory ticket reads on every supported database: one index range per board
cell, stage pages merged newest first, lane skip scans and capped cell counts.

These live with the store tests so the MySQL, PostgreSQL and CockroachDB lanes run them.
"""

from __future__ import annotations

import contextlib
import json
import uuid
from collections.abc import Callable, Iterator
from typing import Any

import pytest
import sqlalchemy as sa

from omnigent.db.db_models import SqlProjectTicket, workspace_scope
from omnigent.factory import ticket_store
from omnigent.factory.ticket_store import (
    EventActor,
    Page,
    SqlAlchemyProjectTicketStore,
    Ticket,
    TicketFilter,
    TicketStoreError,
    ticket_filter,
)
from tests._helpers.statements import recorded_statements

ACTOR = EventActor(user_id="filer@example.com")
STAGES = ("open", "review", "done", "empty")
ROLES = ("a" * 32, "b" * 32)
PEOPLE = ("pat@example.com", "Sam@Example.com")
#: Requester, assignee label and kind label of each seeded ticket, in creation order.
OWNERS = (*PEOPLE, None)
ASSIGNEES = (f"identity:{ROLES[0]}", f"identity:{ROLES[1]}", "pat@example.com", None)
KINDS = ("bug", "feature", "customer prose", None)
INDEXES = {
    "owner": "ix_project_tickets_owner",
    "assignee": "ix_project_tickets_assignee",
    "kind": "ix_project_tickets_kind",
}
PRIMARY_KEYS = {
    "mysql": "PRIMARY",
    "postgresql": "project_tickets_pkey",
    "sqlite": "sqlite_autoindex_project_tickets_1",
}


@pytest.fixture
def store(db_uri: str) -> SqlAlchemyProjectTicketStore:
    return SqlAlchemyProjectTicketStore(db_uri)


@pytest.fixture(autouse=True)
def _default_workspace() -> Iterator[None]:
    with workspace_scope(0):
        yield


def _seed(
    store: SqlAlchemyProjectTicketStore,
    project: str,
    monkeypatch: pytest.MonkeyPatch,
    count: int = 24,
) -> list[tuple[Ticket, dict[str, str | None]]]:
    """Tickets in three stages, each block of three holding one filter value in every
    stage, six to a timestamp so ties break on id; each with the values it should project."""
    now = [0]
    seeded = []
    with monkeypatch.context() as patch:
        patch.setattr(ticket_store, "now_epoch", lambda: now[0])
        for index in range(count):
            now[0] = 1_000 + index // 6
            requester = OWNERS[index // 3 % 3]
            assignee = ASSIGNEES[index // 3 % 4]
            kind = KINDS[index // 3 % 4]
            labels = [
                {"key": key, "value": value}
                for key, value in (("assignee", assignee), ("kind", kind))
                if value
            ]
            ticket = store.create_ticket(
                project,
                title=f"t{index}",
                description="",
                stage_id=STAGES[index % 3],
                actor=ACTOR,
                labels=labels,
                requested_by=requester,
            )
            expected = {
                "owner": requester,
                "assignee": assignee.removeprefix("identity:")
                if assignee and assignee.startswith("identity:")
                else None,
                "kind": kind if kind in ("bug", "feature") else None,
            }
            seeded.append((ticket, expected))
    return seeded


def _walk(fetch: Callable[[str | None], Page[Ticket]]) -> list[list[str]]:
    pages: list[list[str]] = []
    cursor = None
    while True:
        page = fetch(cursor)
        pages.append([ticket.id for ticket in page.items])
        if page.next_cursor is None:
            return pages
        cursor = page.next_cursor


def _newest(tickets: list[Ticket]) -> list[str]:
    return [
        ticket.id for ticket in sorted(tickets, key=lambda t: (t.created_at, t.id), reverse=True)
    ]


def _reads(statements: list[str]) -> list[str]:
    """The ticket reads among *statements*, without connection setup."""
    return [statement for statement in statements if "project_tickets" in statement]


def _by_id(statement: str) -> bool:
    """Whether *statement* reads tickets by primary key."""
    return "project_tickets.id IN (" in statement


@pytest.mark.parametrize(
    "field,value",
    [
        ("owner", PEOPLE[0]),
        ("owner", PEOPLE[1]),
        ("owner", ""),
        ("assignee", ROLES[0]),
        ("assignee", str(uuid.UUID(ROLES[1]))),
        ("assignee", ""),
        ("kind", "bug"),
        ("kind", ""),
    ],
)
def test_filtered_pages_hold_every_match_once(
    store: SqlAlchemyProjectTicketStore,
    monkeypatch: pytest.MonkeyPatch,
    field: str,
    value: str,
) -> None:
    project = uuid.uuid4().hex
    seeded = _seed(store, project, monkeypatch)
    wanted = ticket_filter(**{field: value})
    assert wanted is not None
    # Across the project's stages (merged), in one stage, and in a stage with none.
    for stage in (None, "review", "empty"):
        expected = _newest(
            [
                ticket
                for ticket, values in seeded
                if values[field] == wanted.value and stage in (None, ticket.stage_id)
            ]
        )

        def fetch(after: str | None, stage: str | None = stage) -> Page[Ticket]:
            return store.list_tickets(
                project, stage_id=stage, stage_ids=STAGES, after=after, limit=2, **{field: value}
            )

        pages = _walk(fetch)
        # Every page but the last is full; together they hold each match once, in order.
        assert all(len(page) == 2 for page in pages[:-1]), stage
        assert [ticket for page in pages for ticket in page] == expected, stage
        assert stage == "empty" or expected


def test_a_filter_names_one_field_with_a_value_some_ticket_can_hold(
    store: SqlAlchemyProjectTicketStore, db_uri: str
) -> None:
    # Omitted is no filter, empty is "without one", and anything else is a value, exactly.
    assert ticket_filter() is None
    assert ticket_filter(kind="") == TicketFilter("kind", None)
    assert ticket_filter(owner="") == TicketFilter("owner", None)
    assert ticket_filter(owner="Pat@Example.com") == TicketFilter("owner", "Pat@Example.com")
    assert ticket_filter(owner="none") == TicketFilter("owner", "none")
    assert ticket_filter(kind="none") == TicketFilter("kind", "none")
    project = uuid.uuid4().hex
    refused: list[dict[str, Any]] = [
        {"owner": "pat@example.com", "kind": "bug"},
        {"assignee": "", "kind": ""},
        {"owner": "x" * 257},
        # PostgreSQL text can't hold NUL, and no stored owner does.
        {"owner": "a\x00b"},
        {"assignee": "builder"},
        {"kind": "Bug"},
        {"kind": "private prose"},
        {"kind": "x" * 65},
        # A filter across stages needs the project's stages, at most 20 of them.
        {"kind": "bug", "stage_ids": ()},
        {"kind": "bug", "stage_ids": [f"s{index}" for index in range(21)]},
    ]
    with recorded_statements(db_uri) as statements:
        for arguments in refused:
            with pytest.raises(TicketStoreError):
                store.list_tickets(project, **arguments)
        with pytest.raises(TicketStoreError, match="unknown filter"):
            store.filter_lanes(project, "stage")
        with pytest.raises(TicketStoreError):
            store.filter_counts(project, "kind", ["bug"] * 2 + ["Bug"], STAGES, cap=1)
        for values, stages in (
            (["bug"] * 9 + [f"k{n}" for n in range(9)], STAGES),
            (["bug"], [f"s{n}" for n in range(21)]),
        ):
            with pytest.raises(TicketStoreError, match="count at most"):
                store.filter_counts(project, "kind", values, stages, cap=1)
    assert statements == []


def test_lanes_seek_each_value_and_probe_once_for_none(
    store: SqlAlchemyProjectTicketStore, db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = uuid.uuid4().hex
    _seed(store, project, monkeypatch)
    expected = {"owner": list(PEOPLE), "assignee": list(ROLES), "kind": ["bug", "feature"]}
    for field, values in expected.items():
        with recorded_statements(db_uri) as statements:
            lanes = store.filter_lanes(project, field)
        # Index order follows each database's collation, so compare the values as a set.
        assert sorted(lanes.values) == sorted(values)
        assert (lanes.has_none, lanes.has_more) == (True, False)
        # A seek for each value and one that finds none, then the NULL probe.
        assert len(_reads(statements)) == len(values) + 2
        assert all("LIMIT" in statement.upper() for statement in _reads(statements))

    monkeypatch.setattr(ticket_store, "FILTER_LANES_MAX", 1)
    with recorded_statements(db_uri) as statements:
        capped = store.filter_lanes(project, "kind")
    # A page that isn't the last seeks one past its cap and skips the NULL probe.
    assert (capped.values, capped.has_none, capped.has_more) == (["bug"], False, True)
    assert len(_reads(statements)) == 2
    monkeypatch.setattr(ticket_store, "FILTER_LANES_MAX", 2)
    exact = store.filter_lanes(project, "kind")
    assert (exact.values, exact.has_none, exact.has_more) == (["bug", "feature"], True, False)

    # Pages resume past their last value until every value, then the NULL lane, is listed.
    monkeypatch.setattr(ticket_store, "FILTER_LANES_MAX", 1)
    for field, values in expected.items():
        pages, after = [], None
        while True:
            page = store.filter_lanes(project, field, after=after)
            pages.append(page)
            if not page.has_more:
                break
            after = page.values[-1]
        assert sorted(value for page in pages for value in page.values) == sorted(values)
        assert [page.has_none for page in pages] == [False] * (len(pages) - 1) + [True]
    with pytest.raises(TicketStoreError):
        store.filter_lanes(project, "assignee", after="not-a-role")


@pytest.mark.parametrize(
    "change",
    [{"kind": "feature"}, {"stage_id": "empty"}],
    ids=["kind", "unlisted-stage"],
)
def test_rows_that_leave_the_filter_before_they_are_read_are_not_returned(
    store: SqlAlchemyProjectTicketStore, monkeypatch: pytest.MonkeyPatch, change: dict[str, str]
) -> None:
    project = uuid.uuid4().hex
    _seed(store, project, monkeypatch)
    session_maker = store._session

    @contextlib.contextmanager
    def change_before_rows(query_name: str) -> Iterator[Any]:
        # Change rows in the reader's own transaction, so every isolation level sees it,
        # after the keys are read and before the rows are.
        with session_maker(query_name) as session:
            execute = session.execute
            reads = 0

            def change_then_read(statement: Any, *args: Any, **kwargs: Any) -> Any:
                nonlocal reads
                if isinstance(statement, (sa.Select, sa.CompoundSelect)):
                    reads += 1
                    if reads == 2:
                        execute(
                            sa.update(SqlProjectTicket)
                            .where(SqlProjectTicket.project_id == project)
                            .values(**change)
                        )
                return execute(statement, *args, **kwargs)

            with monkeypatch.context() as patch:
                patch.setattr(session, "execute", change_then_read)
                yield session

    with monkeypatch.context() as patch:
        patch.setattr(store, "_session", change_before_rows)
        page = store.list_tickets(project, kind="bug", stage_ids=STAGES[:-1], limit=2)
    # The keys read were in the listing, so the cursor moves on; no row outside it returns.
    assert page.items == [] and page.next_cursor is not None


#: Each moves every ticket on to another stage that holds tickets, with the stage order a
#: listing names, so stage-by-stage reads would see one stage's tickets three times.
ROTATIONS = {
    "forward": ({"open": "review", "review": "done", "done": "open"}, STAGES),
    "backward": ({"open": "done", "done": "review", "review": "open"}, STAGES[::-1]),
}


@pytest.mark.parametrize("direction", sorted(ROTATIONS))
def test_tickets_moving_between_listed_stages_during_a_read_are_listed_once(
    store: SqlAlchemyProjectTicketStore, monkeypatch: pytest.MonkeyPatch, direction: str
) -> None:
    project = uuid.uuid4().hex
    seeded = _seed(store, project, monkeypatch)
    expected = _newest([ticket for ticket, values in seeded if values["kind"] == "bug"])
    rotation, stages = ROTATIONS[direction]
    session_maker = store._session

    def rotate(execute: Any) -> None:
        for step in ("moving-", ""):
            for old, new in rotation.items():
                execute(
                    sa.update(SqlProjectTicket)
                    .where(
                        SqlProjectTicket.project_id == project,
                        SqlProjectTicket.stage_id == (f"moving-{new}" if step == "" else old),
                    )
                    .values(stage_id=f"{step}{new}")
                )

    @contextlib.contextmanager
    def move_before_key_reads(query_name: str) -> Iterator[Any]:
        # Before each read every ticket moves stage, in the reader's own transaction, so keys
        # read stage by stage in separate statements would hold a ticket twice or never.
        with session_maker(query_name) as session:
            execute = session.execute

            def move_then_read(statement: Any, *args: Any, **kwargs: Any) -> Any:
                if isinstance(statement, (sa.Select, sa.CompoundSelect)):
                    rotate(execute)
                return execute(statement, *args, **kwargs)

            with monkeypatch.context() as patch:
                patch.setattr(session, "execute", move_then_read)
                yield session

    with monkeypatch.context() as patch:
        patch.setattr(store, "_session", move_before_key_reads)
        first = store.list_tickets(project, kind="bug", stage_ids=stages, limit=4)
    rest = _walk(
        lambda after: store.list_tickets(
            project, kind="bug", stage_ids=stages, after=after or first.next_cursor, limit=4
        )
    )
    listed = [ticket.id for ticket in first.items] + [ticket for page in rest for ticket in page]
    # Every match once, in order, although each moved stage during the first page.
    assert len(set(listed)) == len(listed) and listed == expected


def test_owners_are_exact_canonical_ids(
    store: SqlAlchemyProjectTicketStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    if not store.owner_comparisons_exact():
        # MySQL's default collation folds case and accents: Owner isn't offered there until
        # the owner column compares exactly, so on such a column this checks the gate only.
        assert store._dialect == "mysql" and store.filter_groups() == ("assignee", "kind")
        return
    project = uuid.uuid4().hex
    owners = ["BuildBot", "buildbot", "pat@example.com", "pát@example.com", "none", "NONE"]
    for owner in [*owners, None]:
        store.create_ticket(
            project,
            title=owner or "nobody",
            description="",
            stage_id="open",
            actor=ACTOR,
            requested_by=owner,
        )
    lanes = store.filter_lanes(project, "owner")
    assert sorted(lanes.values) == sorted(owners) and lanes.has_none
    # Each canonical id is its own lane, matched exactly; only the empty value is "no owner".
    for owner in [*owners, ""]:
        page = store.list_tickets(project, owner=owner, stage_id="open")
        assert [ticket.title for ticket in page.items] == [owner or "nobody"], owner
    counts = store.filter_counts(project, "owner", ["BuildBot", "buildbot", ""], ["open"], cap=5)
    assert counts == {("BuildBot", "open"): 1, ("buildbot", "open"): 1, ("", "open"): 1}


def test_owner_exactness_follows_the_column_collation(
    store: SqlAlchemyProjectTicketStore, db_uri: str
) -> None:
    with recorded_statements(db_uri) as statements:
        verdicts = [store.owner_comparisons_exact() for _ in range(2)]
    lookups = [statement for statement in statements if "information_schema" in statement]
    if store._dialect != "mysql":
        assert (verdicts, lookups) == ([True, True], [])
        assert store.filter_groups() == ("owner", "assignee", "kind")
        return
    with store._engine.connect() as connection:
        collation = connection.exec_driver_sql(
            "SELECT COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = "
            "DATABASE() AND TABLE_NAME = 'project_tickets' AND COLUMN_NAME = 'owner_id'"
        ).scalar_one()
    # One lookup serves later checks; only an exact column collation offers Owner.
    assert verdicts == [collation == "utf8mb4_0900_bin"] * 2 and len(lookups) == 1


@pytest.mark.parametrize(
    "collation,exact",
    [
        ("utf8mb4_0900_bin", True),
        ("utf8mb4_bin", False),
        ("utf8mb4_0900_ai_ci", False),
        (None, False),
    ],
)
def test_mysql_owner_exactness_takes_the_exact_collation_and_caches_it(
    store: SqlAlchemyProjectTicketStore,
    monkeypatch: pytest.MonkeyPatch,
    collation: str | None,
    exact: bool,
) -> None:
    # Answer the lookup the way MySQL would, whatever this test runs on.
    lookups: list[str] = []
    clock = [100.0]

    class Lookup:
        def scalar(self, statement: Any) -> str | None:
            lookups.append(str(statement))
            return collation

    @contextlib.contextmanager
    def session(query_name: str) -> Iterator[Lookup]:
        yield Lookup()

    monkeypatch.setattr(type(store), "_dialect", property(lambda self: "mysql"))
    monkeypatch.setattr(store, "_session", session)
    monkeypatch.setattr(ticket_store.time, "monotonic", lambda: clock[0])
    assert [store.owner_comparisons_exact() for _ in range(2)] == [exact, exact]
    assert len(lookups) == 1 and "owner_id" in lookups[0]
    assert ("owner" in store.filter_groups()) is exact
    clock[0] += ticket_store.OWNER_COLLATION_TTL_SECONDS
    store.owner_comparisons_exact()
    assert len(lookups) == 2


def test_a_failed_owner_collation_lookup_counts_as_inexact(
    store: SqlAlchemyProjectTicketStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    @contextlib.contextmanager
    def failing(query_name: str) -> Iterator[Any]:
        raise sa.exc.OperationalError("SELECT", {}, Exception("gone"))
        yield

    monkeypatch.setattr(type(store), "_dialect", property(lambda self: "mysql"))
    monkeypatch.setattr(store, "_session", failing)
    assert store.owner_comparisons_exact() is False
    assert store.filter_groups() == ("assignee", "kind")


def test_cell_counts_stop_one_past_the_cap(
    store: SqlAlchemyProjectTicketStore, db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = uuid.uuid4().hex
    seeded = _seed(store, project, monkeypatch)
    values = [PEOPLE[1], "", PEOPLE[1]]
    with recorded_statements(db_uri) as statements:
        counts = store.filter_counts(project, "owner", values, STAGES, cap=2)
    assert len(_reads(statements)) == 2 * len(STAGES)
    assert all("LIMIT" in statement.upper() for statement in _reads(statements))
    for value, owner in ((PEOPLE[1], PEOPLE[1]), ("", None)):
        for stage in STAGES:
            held = sum(
                1
                for ticket, filters in seeded
                if filters["owner"] == owner and ticket.stage_id == stage
            )
            assert counts[value, stage] == min(held, 3), (value, stage)
    assert counts[PEOPLE[1], "open"] == 3 and counts[PEOPLE[1], "empty"] == 0


def test_filtered_reads_stay_in_their_workspace_and_project(
    store: SqlAlchemyProjectTicketStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    project, neighbour = uuid.uuid4().hex, uuid.uuid4().hex
    _seed(store, neighbour, monkeypatch, count=6)
    with workspace_scope(7):
        _seed(store, project, monkeypatch, count=6)
    [mine] = [ticket for ticket, _ in _seed(store, project, monkeypatch, count=1)]
    assert [
        ticket.id for ticket in store.list_tickets(project, kind="bug", stage_ids=STAGES).items
    ] == [mine.id]
    assert store.list_tickets(project, kind="", stage_ids=STAGES).items == []
    lanes = store.filter_lanes(project, "assignee")
    assert (lanes.values, lanes.has_none) == ([ROLES[0]], False)
    counts = store.filter_counts(project, "owner", [PEOPLE[0], ""], STAGES, cap=10)
    assert counts[PEOPLE[0], "open"] == 1 and sum(counts.values()) == 1


def _filtered_reads(store: SqlAlchemyProjectTicketStore, project: str, field: str) -> None:
    """One of each filtered read on *field*: cells, a resumed cell, the merged list, the
    lane scan and counts."""
    value = {"owner": PEOPLE[0], "assignee": ROLES[0], "kind": "bug"}[field]
    for filtered in (value, ""):
        first = store.list_tickets(project, stage_id="open", limit=1, **{field: filtered})
        if first.next_cursor is not None:
            store.list_tickets(
                project, stage_id="open", after=first.next_cursor, limit=1, **{field: filtered}
            )
    store.list_tickets(project, stage_ids=STAGES[:2], limit=1, **{field: value})
    store.filter_lanes(project, field)
    store.filter_counts(project, field, [value, ""], ["open"], cap=5)


@pytest.mark.parametrize("field", sorted(INDEXES))
def test_filtered_reads_name_their_index_only_on_mysql(
    store: SqlAlchemyProjectTicketStore,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
    field: str,
) -> None:
    project = uuid.uuid4().hex
    _seed(store, project, monkeypatch, count=12)
    with recorded_statements(db_uri) as statements:
        _filtered_reads(store, project, field)
    reads = _reads(statements)
    by_id = [statement for statement in reads if _by_id(statement)]
    ranges = [statement for statement in reads if not _by_id(statement)]
    # Index ranges carry a LIMIT; the merged list reads both stages' keys in one statement,
    # then its rows by primary key. Cells, the key read, lane seeks and counts make seven.
    assert len(ranges) >= 7 and all("LIMIT" in statement.upper() for statement in ranges)
    assert len(by_id) == 1
    [union] = [statement for statement in ranges if "UNION ALL" in statement]
    hint = f"FORCE INDEX ({INDEXES[field]})"
    if store._dialect == "mysql":
        assert all(hint in statement for statement in ranges)
        # Every stage's subquery names the index, not just the first.
        assert union.count(hint) == union.upper().count("LIMIT") == 2
        assert "FORCE INDEX (PRIMARY)" in by_id[0]
    else:
        assert not any("FORCE INDEX" in statement for statement in reads)


def test_a_list_across_stages_reads_only_the_rows_it_returns(
    store: SqlAlchemyProjectTicketStore, db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = uuid.uuid4().hex
    _seed(store, project, monkeypatch)
    with recorded_statements(db_uri) as statements:
        page = store.list_tickets(project, kind="bug", stage_ids=STAGES, limit=2)
    keys, rows = _reads(statements)
    # One statement reads every stage's keys, from one snapshot; the page's rows, with their
    # sealed fields, come once.
    assert "UNION ALL" in keys and keys.upper().count("LIMIT") == len(STAGES)
    assert "project_tickets.tags" not in keys
    assert _by_id(rows) and "project_tickets.tags" in rows
    # The id list binds one parameter per returned row, however each driver spells them.
    ids = rows.split("project_tickets.id IN (", 1)[1].split(" AND ", 1)[0]
    assert ids.count(",") + 1 == 2
    assert len(page.items) == 2 and page.next_cursor is not None


def _plan_problems(dialect: str, plan: Any, index: str) -> list[str]:
    """Why a captured plan isn't one range of *index* without a sort, if it isn't."""
    if dialect == "mysql":
        rows = [row for row in plan if row["table"] == "project_tickets"]
        return [
            f"{row}"
            for row in rows
            if row["key"] != index or "filesort" in (row["Extra"] or "").lower()
        ] + ([] if rows else ["no project_tickets row"])
    if dialect == "postgresql":
        nodes, pending = [], [plan[0]["Plan"]]
        while pending:
            node = pending.pop()
            nodes.append(node)
            pending.extend(node.get("Plans", []))
        tables = [node for node in nodes if node.get("Relation Name") == "project_tickets"]
        return [
            json.dumps(node)
            for node in nodes
            if "Sort" in node["Node Type"] or (node in tables and node.get("Index Name") != index)
        ] + ([] if tables else ["no project_tickets scan"])
    details = [row[-1] for row in plan if "project_tickets" in row[-1]]
    return [
        detail
        for detail in [row[-1] for row in plan]
        if "TEMP B-TREE" in detail
        or ("project_tickets" in detail and f"INDEX {index} " not in f"{detail} ")
    ] + ([] if details else ["no project_tickets search"])


@pytest.mark.parametrize("field", sorted(INDEXES))
def test_filtered_reads_use_their_index_without_sorting(
    store: SqlAlchemyProjectTicketStore, monkeypatch: pytest.MonkeyPatch, field: str
) -> None:
    dialect = store._dialect
    if dialect not in ("mysql", "postgresql", "sqlite"):
        pytest.skip("Plan shapes are checked on MySQL, PostgreSQL and SQLite.")
    project = uuid.uuid4().hex
    for other in [uuid.uuid4().hex for _ in range(3)]:
        _seed(store, other, monkeypatch, count=12)
    _seed(store, project, monkeypatch)
    captured: list[tuple[str, Any]] = []

    def capture(conn: Any, cursor: Any, statement: str, parameters: Any, *args: Any) -> None:
        if statement.lstrip().upper().startswith("SELECT") and "project_tickets" in statement:
            captured.append((statement, parameters))

    sa.event.listen(store._engine, "before_cursor_execute", capture)
    try:
        _filtered_reads(store, project, field)
    finally:
        sa.event.remove(store._engine, "before_cursor_execute", capture)
    # The reads above, the primary-key read included, as counted for the hint test.
    assert len(captured) >= 8
    problems: dict[str, list[str]] = {}
    with store._engine.begin() as connection:
        if dialect == "postgresql":
            connection.exec_driver_sql("ANALYZE project_tickets")
            # A table this small favours scanning and sorting; with those priced out, a
            # read its index can't serve in order shows another index or a sort.
            for method in ("seqscan", "bitmapscan", "sort"):
                connection.exec_driver_sql(f"SET LOCAL enable_{method} = off")
        for statement, parameters in captured:
            if dialect == "mysql":
                # Statistics stay stale: the hint must hold without them.
                result = connection.exec_driver_sql("EXPLAIN " + statement, parameters)
                plan: Any = [dict(row) for row in result.mappings()]
            elif dialect == "postgresql":
                raw = connection.exec_driver_sql(
                    "EXPLAIN (FORMAT JSON) " + statement, parameters
                ).scalar_one()
                plan = raw if isinstance(raw, list) else json.loads(raw)
            else:
                plan = connection.exec_driver_sql(
                    "EXPLAIN QUERY PLAN " + statement, parameters
                ).all()
            index = PRIMARY_KEYS[dialect] if _by_id(statement) else INDEXES[field]
            found = _plan_problems(dialect, plan, index)
            if found:
                problems[statement] = found
    print(f"{dialect} filtered-read plans checked: {len(captured)}")
    assert problems == {}
