import random
import sys
import unicodedata

import pytest
from helpers import fresh_graph, run

from selfgraph import ids
from selfgraph.errors import ValidationError


def test_entity_id_lowercases_and_hyphenates():
    assert ids.entity_id("Person", "Soham") == "person:soham"
    assert ids.entity_id("Company", "Hydra DB") == "company:hydra-db"
    assert ids.entity_id("Graph Database", "New  York") == "graph-database:new-york"


def test_derived_ids_are_deterministic():
    a = ids.relation_id("person:soham", "WORKS_AT", "company:hydradb")
    b = ids.relation_id("person:soham", "WORKS_AT", "company:hydradb")
    assert a == b
    assert a.startswith("relation:")
    assert a != ids.relation_id("company:hydradb", "WORKS_AT", "person:soham")
    assert ids.relation_id("a", "bc", "x") != ids.relation_id("ab", "c", "x")


def test_preference_and_decision_ids():
    p = ids.preference_id("person:soham", "preference", "database", "company:hydradb")
    assert p.startswith("preference:")
    assert p != ids.preference_id("person:soham", "disinterest", "database", "company:hydradb")

    d = ids.decision_id("team:core", "Select db")
    assert d.startswith("decision:")
    assert d == ids.decision_id("team:core", "Select db")
    assert d != ids.decision_id(None, "Select db")
    with pytest.raises(ValidationError):
        ids.decision_id("", "t")


@pytest.mark.parametrize(
    ("raw", "canonical"),
    [
        (" Person : Jane  Doe ", "person:jane-doe"),
        ("Person:Cafe\u0301", "person:café"),
        (" Doc : V1.2 ", "doc:v1.2"),
    ],
)
def test_fact_id_helpers_canonicalize_entity_references(raw, canonical):
    assert ids.relation_id(raw, "worksAt", raw) == ids.relation_id(canonical, "WORKS_AT", canonical)
    assert ids.preference_id(raw, "preference", "k", raw) == ids.preference_id(canonical, "preference", "k", canonical)
    assert ids.decision_id(raw, "Pick") == ids.decision_id(canonical, "Pick")
    assert ids.profile_id(raw) == ids.profile_id(canonical)


def test_quote_label():
    assert ids.quote_label("Person") == "Person"
    assert ids.quote_label("WORKS_AT") == "WORKS_AT"
    assert ids.quote_label("Graph Database") == "`Graph Database`"
    assert ids.quote_label("we`ird") == "`we``ird`"
    assert ids.quote_label("a\n") == "`a\n`"
    assert ids.quote_label("Person\n") == "`Person\n`"


def test_explicit_entity_ids_are_canonicalized_like_derived_ones():
    assert ids.canonical_entity_id("T:X") == "t:x"
    assert ids.canonical_entity_id(" Person : Jane  Doe ") == "person:jane-doe"
    assert ids.canonical_entity_id("Person:Café") == ids.entity_id("Person", "Café")
    assert ids.canonical_entity_id(ids.entity_id("Big Company", "Acme, Inc.")) == "big-company:acme-inc"
    assert ids.canonical_entity_id("doc:a:B") == "doc:a:b"
    for bad in ("jane", "person:", "person: ", ":x", None):
        with pytest.raises(ValidationError, match="entity id must"):
            ids.canonical_entity_id(bad)


def test_relation_types_split_camel_case():
    assert ids.normalize_rel_type("worksAt") == "WORKS_AT"
    assert ids.normalize_rel_type("WorksAt") == "WORKS_AT"
    assert ids.normalize_rel_type("HTTPServer") == "HTTP_SERVER"
    assert ids.normalize_rel_type("WORKS_AT") == "WORKS_AT"
    assert ids.normalize_rel_type("works at") == "WORKS_AT"
    assert ids.relation_id("a:b", "worksAt", "c:d") == ids.relation_id("a:b", "WORKS_AT", "c:d")


def test_a_normalized_relation_type_normalizes_to_itself():
    assert ids.normalize_rel_type("uses k8s") == ids.normalize_rel_type("USES_K8S") == "USES_K8_S"
    assert ids.normalize_rel_type("has 3d model") == "HAS_3_D_MODEL"
    assert ids.normalize_rel_type("Has2FA") == "HAS2_FA"
    for raw in ["uses k8s", "has 2fa", "isPartOf2Things", "x2ß", "ß\u0307", "56İ", "OAuth2Token", "élève de"]:
        once = ids.normalize_rel_type(raw)
        assert ids.normalize_rel_type(once) == once, raw
        assert ids.relation_id("a:b", raw, "c:d") == ids.relation_id("a:b", once, "c:d")


def test_combining_marks_stay_in_derived_ids():
    names = ["राम", "रीमा", "रोम", "กิน", "กัน", "কাল", "কুল", "கவி", "கவு", "דָּוִד", "דּוֹד"]
    derived = [ids.entity_id("Person", name) for name in names]
    assert derived == [f"person:{name}" for name in names]
    assert ids.entity_id("City", "दिल्ली, भारत") == "city:दिल्ली-भारत"
    assert ids.entity_id("Company", "टाटा लिमिटेड Ltd") == "company:टाटा-लिमिटेड"
    assert ids.normalize_rel_type("पिता") == "पिता" != ids.normalize_rel_type("पोता")
    assert ids.normalize_rel_type("काम करता है!") == "काम_करता_है"
    assert ids.relation_id("a:b", "पिता", "c:d") != ids.relation_id("a:b", "पोता", "c:d")


@pytest.mark.parametrize(
    ("type", "name"),
    [
        ("Person", "İ\u0327"),
        ("İ\u0327", "Ada"),
        ("Company", "İ\u0327stanbul Holdings Ltd"),
    ],
)
def test_a_derived_id_with_a_lowercased_dotted_capital_i_canonicalizes_to_itself(type, name):
    eid = ids.entity_id(type, name)
    assert unicodedata.is_normalized("NFC", eid)
    assert ids.canonical_entity_id(eid) == eid
    assert ids.canonical_entity_id(eid.upper()) == eid
    assert ids.slug(ids.slug(type)) == ids.slug(type)


def test_names_without_combining_marks_keep_their_ids():
    assert ids.entity_id("Person", "Zoe\u0308 A\u030angstro\u0308m") == ids.entity_id("Person", "Zoë Ångström")
    assert ids.entity_id("Person", "Bob \U0001f600") == "person:bob-\U0001f600"
    assert ids.entity_id("Person", "Bob \u2764\ufe0f") == "person:bob-\u2764"
    assert ids.entity_id("Thing", "1\ufe0f\u20e3 first") == "thing:1-first"
    assert ids.entity_id("Company", "Acme, Inc.") == "company:acme"
    assert ids.normalize_rel_type("Works-At!!") == "WORKS_AT"


def test_plus_and_sharp_stay_in_derived_ids():
    names = ["C++", "C#", "C", "F#", "F", "Disney+", "Disney", "Notepad++", "Notepad"]
    derived = [ids.entity_id("Language", name) for name in names]
    assert derived == [
        "language:c-plus-plus",
        "language:c-sharp",
        "language:c",
        "language:f-sharp",
        "language:f",
        "language:disney-plus",
        "language:disney",
        "language:notepad-plus-plus",
        "language:notepad",
    ]
    assert len(set(derived)) == len(names)


def test_sign_percent_and_bang_stay_in_derived_ids():
    names = ["-5", "5", "\u22125", "-5\u00b0C", "5\u00b0C", "Churn 50%", "Churn 50", "!=", "=", "Yahoo!", "a -1.5"]
    assert [ids.entity_id("Value", name) for name in names] == [
        "value:minus-5",
        "value:5",
        "value:minus-5",
        "value:minus-5-\u00b0-c",
        "value:5-\u00b0-c",
        "value:churn-50-percent",
        "value:churn-50",
        "value:bang-=",
        "value:=",
        "value:yahoo-bang",
        "value:a-minus-1-5",
    ]
    hyphens = ["e-mail", "COVID-19", "5-10", "Wi-Fi 6", "x-5", "- 5"]
    assert [ids.entity_id("Value", name) for name in hyphens] == [
        "value:e-mail",
        "value:covid-19",
        "value:5-10",
        "value:wi-fi-6",
        "value:x-5",
        "value:5",
    ]


def test_sign_percent_and_bang_keep_inserted_names_apart():
    g = fresh_graph("sign-ids")
    pairs = [("-5\u00b0C", "5\u00b0C"), ("Churn 50%", "Churn 50"), ("!=", "=")]
    result = run(g.insert.facts({"entities": [{"type": "Value", "name": n} for pair in pairs for n in pair]}))
    assert result.warnings == []
    run(g.insert.facts({"entities": [{"type": "Value", "name": "-7"}]}))
    later = run(g.insert.facts({"entities": [{"type": "Value", "name": "7"}]}))
    assert [e.id for e in later.entities] == ["value:7"]
    assert sorted((e.id, e.name, e.aliases) for e in run(g.entities.list()).items) == [
        ("value:5-\u00b0-c", "5\u00b0C", []),
        ("value:7", "7", []),
        ("value:=", "=", []),
        ("value:bang-=", "!=", []),
        ("value:churn-50", "Churn 50", []),
        ("value:churn-50-percent", "Churn 50%", []),
        ("value:minus-5-\u00b0-c", "-5\u00b0C", []),
        ("value:minus-7", "-7", []),
    ]


def test_plus_and_sharp_ids_ignore_spacing_and_case():
    assert {ids.entity_id("Language", name) for name in ["C++", "c ++", "C + +", "C plus plus", "c  PLUS  Plus"]} == {
        "language:c-plus-plus"
    }
    assert {ids.entity_id("Language", name) for name in ["C#", "c #", "C Sharp", "C\u200b#"]} == {"language:c-sharp"}
    assert ids.entity_id("Service", "Disney+") == ids.entity_id("Service", "Disney Plus")


def test_leading_dot_stays_in_derived_ids():
    names = [".NET", "NET", ".NET Core", "Microsoft .NET", "(.NET)", ".io", "io", "/.config", ".5", "\u200b.NET"]
    assert [ids.entity_id("Language", name) for name in names] == [
        "language:dot-net",
        "language:net",
        "language:dot-net-core",
        "language:microsoft-dot-net",
        "language:dot-net",
        "language:dot-io",
        "language:io",
        "language:dot-config",
        "language:dot-5",
        "language:dot-net",
    ]
    assert ids.entity_id("Language", ".NET") == ids.entity_id("Language", "Dot NET")
    kept = ["ASP.NET", "Node.js", "v1.2", "1.5", "foo_.net", ". NET", ".-NET", ".", "...", "..NET", "...Then"]
    assert [ids.entity_id("Thing", name) for name in kept] == [
        "thing:asp-net",
        "thing:node-js",
        "thing:v1-2",
        "thing:1-5",
        "thing:foo_-net",
        "thing:net",
        "thing:net",
        "thing:.",
        "thing:...",
        "thing:net",
        "thing:then",
    ]
    assert ids.entity_id("Company", "Acme, Inc.") == "company:acme"


def test_leading_dot_rule_runs_after_nfkc():
    names = [
        "\uff0eNET",
        "\u2024NET",
        "\ufe52NET",
        ".\uff2e\uff25\uff34",
        "\uff2e\uff25\uff34",
        "\u2026NET",
        "\u2025NET",
    ]
    assert [ids.entity_id("Language", name) for name in names] == [
        "language:dot-net",
        "language:dot-net",
        "language:dot-net",
        "language:dot-net",
        "language:net",
        "language:net",
        "language:net",
    ]
    assert ids.entity_id("Thing", "\u33c7.NET") == "thing:co-net"
    assert ids.entity_id("Thing", "\U0001f600.NET") == "thing:\U0001f600-dot-net"
    assert (
        ids.entity_id("Thing", "STRASSE .NET") == ids.entity_id("Thing", "Stra\u00dfe .NET") == "thing:strasse-dot-net"
    )


def test_leading_dot_word_is_not_a_legal_suffix():
    names = [".Co", ".Ltd", ".NET Inc.", "The .Co", "Acme .Co", "Acme Co", "Dot Co"]
    assert [ids.entity_id("Company", name) for name in names] == [
        "company:dot-co",
        "company:dot-ltd",
        "company:dot-net",
        "company:dot-co",
        "company:acme-dot-co",
        "company:acme",
        "company:dot",
    ]


def test_plus_and_sharp_inside_and_around_names():
    assert ids.entity_id("Thing", "A+B") == "thing:a-plus-b"
    assert ids.entity_id("Thing", "a#b") == "thing:a-sharp-b"
    assert ids.entity_id("Thing", "#1") == "thing:sharp-1"
    assert ids.entity_id("Thing", "+1") == "thing:plus-1"
    assert ids.entity_id("Thing", "+") == "thing:plus"
    assert ids.entity_id("Thing", "#") == "thing:sharp"
    assert ids.entity_id("Thing", "++") == "thing:plus-plus"
    assert ids.entity_id("Company", "Google+ Inc.") == "company:google-plus"
    assert ids.entity_id("Company", "The Disney+ Co") == "company:disney-plus"
    assert ids.entity_id("Company", "AT&T") == "company:at-t"
    assert ids.entity_id("Person", "Bob 😀") == "person:bob-😀"
    assert ids.entity_id("Thing", "😀") == "thing:😀"
    assert ids.entity_id("Thing", "＋") == "thing:plus"


@pytest.mark.parametrize(
    ("a", "b"),
    [("Ａｃｍｅ Inc.", "Acme Inc."), ("Straße", "STRASSE"), ("İstanbul", "istanbul")],
)
def test_compatibility_and_case_variants_of_a_name_share_an_id(a, b):
    assert ids.entity_id("Company", a) == ids.entity_id("Company", b)


def test_symbol_runs_stay_words_of_a_derived_id():
    assert ids.entity_id("Person", "👩\u200d💻 dev") == "person:👩💻-dev"
    assert ids.entity_id("Person", "👩\u200d💻dev") == "person:👩💻-dev"
    assert ids.entity_id("Person", "dev") == "person:dev"
    assert ids.entity_id("Thing", "$100") == "thing:$-100"
    assert ids.entity_id("Company", "Acme™") == ids.entity_id("Company", "ACME®") == "company:acme"
    assert ids.canonical_entity_id("Person:Straße") == ids.entity_id("Person", "STRASSE") == "person:strasse"


def test_combining_marks_follow_one_pinned_table():
    assert [ids._is_mark(ch) for ch in "\u093e\u0301\u0e34\U0001e94a"] == [True] * 4
    assert [ids._is_mark(ch) for ch in "a \ufe0f\u20e3\U000e0100\u200d"] == [False] * 6
    assert ids.entity_id("Person", "\u0628\u0898\u062a") == "person:\u0628\u0898\u062a"
    assert ids.entity_id("Person", "\u0628\u0897\u062a") == "person:\u0628-\u062a"
    if unicodedata.unidata_version != "15.0.0":
        pytest.skip("the table is checked against the Unicode 15.0 data of Python 3.12")
    marks = {
        cp
        for cp in range(sys.maxunicode + 1)
        if unicodedata.category(chr(cp)) in ("Mn", "Mc") and not (0xFE00 <= cp <= 0xFE0F or 0xE0100 <= cp <= 0xE01EF)
    }
    assert {cp for cp in range(sys.maxunicode + 1) if ids._is_mark(chr(cp))} == marks


def test_format_characters_inside_a_name_do_not_split_it():
    names = ["Ac\u200bme", "Ac\u200dme", "Ac\u00adme", "Ac\u2060me", "Ac\ufeffme", "\ufeffAcme", "Acme\u200f"]
    names += ["Ac\u180bme", "Acme\u180f"]
    names += ["Ac\u034fme", "Ac\u115fme", "Acme\u1160", "Acme\u17b4", "Acme\u3164", "Acme\uffa0"]
    assert [ids.entity_id("Person", name) for name in names] == ["person:acme"] * len(names)
    assert ids.entity_id("Company", "Acme\u200b Inc\u00ad.") == "company:acme"
    assert ids.entity_id("Person", "Jane\u200b Doe") == "person:jane-doe"
    assert ids.entity_id("Comp\u200bany\u3164", "Acme Inc") == "company:acme"


def test_a_tatweel_does_not_split_a_name():
    assert ids.entity_id("Person", "محـمد") == ids.entity_id("Person", "محمد") == "person:محمد"
    assert ids.entity_id("Person", "\u0640") == "person:\u0640"


def test_a_space_between_han_or_kana_does_not_split_a_name():
    assert {ids.entity_id("Person", name) for name in ("山田太郎", "山田 太郎", "山田\u3000太郎")} == {
        "person:山田太郎"
    }
    assert ids.entity_id("Person", "ﾔﾏﾀﾞ ﾀﾛｳ") == "person:ヤマダタロウ"
    assert ids.entity_id("Person", "김 철수") == "person:김-철수"
    assert ids.entity_id("Person", "Li 山田") == "person:li-山田"


def test_a_name_made_only_of_format_characters_is_empty():
    for name in ("\u200b", "\u2060", "\ufeff", " \u200b ", "\u200b\u2060", "\u00ad", "\u180b", "\u3164"):
        with pytest.raises(ValidationError, match="entity name cannot be empty"):
            ids.entity_id("Person", name)


def test_format_characters_follow_one_pinned_table():
    assert [ids._FORMAT.match(ch) is not None for ch in "\u00ad\u180b\u200b\u2060\ufeff\U000e0001"] == [True] * 6
    assert [ids._FORMAT.match(ch) is not None for ch in "a \u0301\ufe0f\u3000"] == [False] * 5
    if unicodedata.unidata_version != "15.0.0":
        pytest.skip("the table is checked against the Unicode 15.0 data of Python 3.12")
    formats = {cp for cp in range(sys.maxunicode + 1) if unicodedata.category(chr(cp)) == "Cf"}
    formats |= {0x34F, 0x115F, 0x1160, 0x17B4, 0x17B5, *range(0x180B, 0x1810), 0x3164, 0xFFA0}
    assert {cp for cp in range(sys.maxunicode + 1) if ids._FORMAT.match(chr(cp))} == formats


def test_require_identifier_accepts_plain_identifiers():
    for name in ("id", "sid", "index", "external_ids", "name", "k_Entity_1"):
        assert ids.require_identifier(name) == name


def test_require_identifier_rejects_injection_and_non_identifiers():
    for bad in ("id` RETURN 1 //", "a`b", "a b", "1name", "na.me", "", "n`) DETACH DELETE (m"):
        with pytest.raises(ValidationError):
            ids.require_identifier(bad)


@pytest.mark.parametrize("bad_type", [":a", "a:b", "Person:"])
def test_entity_type_colons_rejected(bad_type):
    with pytest.raises(ValidationError) as caught:
        ids.entity_id(bad_type, "X")
    assert caught.value.code == "invalid_argument"
    assert caught.value.field == "type"
    assert (
        str(caught.value)
        == f"entity type {bad_type!r} cannot contain ':', which separates an entity id's type and name"
    )


_ID_ALPHABET = [
    "a",
    "B",
    " ",
    "-",
    ":",
    ".",
    "+",
    "#",
    "\u0130",
    "\ufb01",
    "\u00e9",
    "e\u0301",
    "\u2122",
    "\t",
    "",
    "1",
]


def _random_text(rng):
    return "".join(rng.choice(_ID_ALPHABET) for _ in range(rng.randint(0, 8)))


def _outcome(fn, *args):
    try:
        return fn(*args)
    except ValidationError as exc:
        return ("error", exc.code, exc.field, str(exc))


@pytest.mark.parametrize("seed", range(20))
def test_cached_id_derivations_match_the_uncached_ones_on_random_text(seed):
    rng = random.Random(seed)
    for _ in range(50):
        a, b, c = _random_text(rng), _random_text(rng), _random_text(rng)
        cases = [
            (ids.entity_id, (rng.choice(["Company", "Person", a]), b)),
            (ids._canonical_id, (f"{a}:{b}",)),
            (ids.normalize_rel_type, (a,)),
            (ids.relation_id, (f"x:{a}", b, f"y:{c}")),
        ]
        for fn, args in cases:
            expected = _outcome(fn.__wrapped__, *args)
            assert _outcome(fn, *args) == expected
            assert _outcome(fn, *args) == expected


def test_repeated_entity_ids_canonicalise_each_name_once(monkeypatch):
    calls = []
    real = ids._canonical_name
    monkeypatch.setattr(ids, "_canonical_name", lambda *args: calls.append(args) or real(*args))
    assert {ids.entity_id("Company", "Repeat Once Holdings") for _ in range(50)} == {"company:repeat-once"}
    assert len(calls) <= 1
    assert ids.entity_id(type="Person", name="Kw Ann") == "person:kw-ann"
    assert ids.relation_id(from_entity="a:x", type="knows", to_entity="b:y") == ids.relation_id("a:x", "KNOWS", "b:y")
    for bad in (["x"], {"a": 1}, None, 3):
        with pytest.raises(ValidationError) as caught:
            ids.entity_id("Person", bad)
        assert str(caught.value) == f"entity name must be a string, got {ids.type_name(bad)}"
    assert ids._canonical_id({"a": 1}) == {"a": 1}


def test_source_ids_share_the_entity_id_size_limit_and_stored_longer_ones_stay_usable(monkeypatch):
    g = fresh_graph("longsource")
    facts = {"entities": [{"type": "Person", "name": "Ann"}]}
    long = "s" * 1025
    run(g.insert.facts(facts, source_id="s" * 1024))
    for insert in (lambda: g.insert.facts(facts, source_id=long), lambda: g.insert.text("Ann.", source_id=long)):
        with pytest.raises(ValidationError, match=r"source id is too long \(1025 bytes\); keep ids under 1024 bytes"):
            run(insert())
    monkeypatch.setattr(ids, "_require_id_size", lambda kind, oid: None)
    run(g.insert.facts(facts, source_id=long))
    monkeypatch.undo()
    assert {s.source_id for s in run(g.sources.list()).items} == {"s" * 1024, long}
    assert run(g.sources.get(long)).source_id == long
    run(g.sources.retire(long))
    run(g.sources.erase(long))
    assert [s.source_id for s in run(g.sources.list()).items] == ["s" * 1024]
