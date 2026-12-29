from store import load


def test_load():
    assert load(1) == 1
