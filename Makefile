PYTHON ?= $(if $(wildcard .venv/bin/python),.venv/bin/python,python3)
BASE ?= FETCH_HEAD
STORE ?= kuzu
EXTRAS ?= dev,tokenizer,kuzu,ladybug,falkordb,code,llm
SELFGRAPH_PY = $(if $(findstring /,$(PYTHON)),$(abspath $(PYTHON)),$(PYTHON))

.PHONY: dev test test-store ci precheck probes docs

dev:
	[ -x .venv/bin/python ] || $(PYTHON) -m venv .venv
	.venv/bin/python -m pip install -e ".[$(EXTRAS)]"
	cd typescript && npm ci

test:
	SELFGRAPH_TEST_STORES=sqlite $(PYTHON) -m pytest -n auto -q
	cd typescript && SELFGRAPH_TEST_STORES=sqlite SELFGRAPH_PY=$(SELFGRAPH_PY) npm test

test-store:
	SELFGRAPH_TEST_STORES=$(STORE) $(PYTHON) -m pytest -n auto -q
	cd typescript && SELFGRAPH_TEST_STORES=$(STORE) SELFGRAPH_PY=$(SELFGRAPH_PY) npm test

ci:
	SELFGRAPH_PY=$(SELFGRAPH_PY) $(PYTHON) -m pre_commit run --all-files
	cd typescript && npm run build
	SELFGRAPH_TEST_STORES=kuzu $(PYTHON) -m pytest -n auto -q
	cd typescript && SELFGRAPH_TEST_STORES=kuzu SELFGRAPH_PY=$(SELFGRAPH_PY) npm test
	$(MAKE) probes

precheck:
	git fetch -q https://github.com/hydra-db/selfgraph main
	$(PYTHON) scripts/precheck.py --base $(BASE)

docs:
	SELFGRAPH_TEST_STORES=sqlite $(PYTHON) -m pytest -q tests/test_docs_drift.py tests/test_docs_snippets.py tests/test_examples.py
	cd typescript && SELFGRAPH_TEST_STORES=sqlite npx vitest run test/docsDrift.test.ts test/docsSnippets.test.ts

probes:
	@fail=0; for p in parity_table plan_apply secret_echo unmerge_order; do \
		echo "===== $$p ====="; \
		$(PYTHON) scripts/probes/$$p.py || fail=1; \
		echo; \
	done; \
	exit $$fail
