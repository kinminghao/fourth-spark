PYTHON ?= python3
export PYTHONDONTWRITEBYTECODE=1
export PYTHONUTF8=1
.PHONY: build validate preview release verify
build:
	@mkdir -p design-tokens/css design-tokens/typescript validation preview/boards
	node scripts/tokens.mjs
	$(PYTHON) scripts/identity.py
	$(PYTHON) scripts/export.py
	$(PYTHON) scripts/check.py
	$(PYTHON) scripts/manual.py
	node scripts/print.mjs
	$(PYTHON) scripts/package.py index
verify:
	$(PYTHON) scripts/package.py verify
validate: build
	node node_modules/typescript/bin/tsc --target ES2022 --noEmit --strict design-tokens/typescript/tokens.ts
	$(PYTHON) scripts/package.py verify
preview:
	$(PYTHON) -m http.server 4173 --bind 127.0.0.1
release: validate
	$(PYTHON) scripts/package.py zip
