UV_CACHE_DIR ?= $(TMPDIR)/uv-cache
NPM_CACHE ?= $(TMPDIR)/npm-cache
export UV_CACHE_DIR

NODE_PACKAGES := apps/api apps/convert apps/session apps/web
PIP_LOCK := --generate-hashes --python-version 3.13 --python-platform x86_64-manylinux_2_28 \
	--only-binary :all: --exclude-newer "7 days" --no-header --no-annotate

.PHONY: build test fmt lock install user

## terraform applyの前に実行する。Terraformはここで作ったファイルをzipにしてアップロードする。
build: install build/pipeline-zip/orchestrator.py build/api/index.js apps/web/dist/index.html

install:
	cd apps/pipeline && uv sync
	cd apps/train && uv sync
	for p in $(NODE_PACKAGES); do (cd $$p && npm ci --cache $(NPM_CACHE) --ignore-scripts --no-audit --no-fund) || exit 1; done

# startとorchestratorのzip。依存は純粋なPythonだけなので、手元(macOS)でもLinux向けと同じものが入る。
# 依存の取得に失敗すると空のフォルダが残り、フォルダを目標にしていたときは次のmakeで飛ばされて空のzipになった。
# 最後にコピーするファイルを目標にする。
build/pipeline-zip/orchestrator.py: apps/pipeline/requirements-zip.txt apps/pipeline/src/*.py
	rm -rf $(@D) && mkdir -p $(@D)
	uv pip install --target $(@D) --require-hashes --no-deps --only-binary :all: \
		--python-version 3.13 --python-platform x86_64-manylinux_2_28 -r apps/pipeline/requirements-zip.txt
	cp apps/pipeline/src/common.py apps/pipeline/src/start.py apps/pipeline/src/orchestrator.py $(@D)/

build/api/index.js: apps/api/src/*.mjs apps/api/package-lock.json
	cd apps/api && npm run build

apps/web/dist/index.html: apps/web/index.html apps/web/src/*.ts apps/web/src/*.css apps/web/package-lock.json
	cd apps/web && npm run build

test:
	cd apps/pipeline && uv run pytest -q
	cd apps/train && uv run pytest -q
	for p in $(NODE_PACKAGES); do (cd $$p && npx vitest run) || exit 1; done

fmt:
	cd apps/pipeline && uv run ruff format src tests
	cd apps/train && uv run ruff format src tests
	npx prettier --write $(NODE_PACKAGES) --ignore-path .gitignore
	terraform -chdir=terraform fmt

## ログインするユーザーを作る(セルフサインアップは無効)。例：make user EMAIL=you@example.com
## 仮パスワードはCognitoからメールで届く。
user:
	@test -n "$(EMAIL)" || { echo "EMAILを指定してください。例：make user EMAIL=you@example.com"; exit 1; }
	@# ユーザープールIDは「<リージョン>_<ID>」の形なので、リージョンもそこから取る。
	@pool=$$(terraform -chdir=terraform output -raw user_pool_id) && \
	aws cognito-idp admin-create-user --region $${pool%%_*} --user-pool-id $$pool --username "$(EMAIL)" \
		--user-attributes Name=email,Value="$(EMAIL)" Name=email_verified,Value=true \
		--query User.UserStatus --output text
	@echo "ログインするURL：$$(terraform -chdir=terraform output -raw url)"

## 依存のロックを作り直す。公開から7日以上経った版だけを使う。
lock:
	cd apps/pipeline && uv pip compile requirements-cpu.in $(PIP_LOCK) -o requirements-cpu.txt
	cd apps/pipeline && uv pip compile requirements-zip.in $(PIP_LOCK) -o requirements-zip.txt
	# torchとCUDAの依存(requirements-torch.txt)はGPU検証環境のロックを流用している。
	# 追加の依存は、そのロックと矛盾しないように制約を付けて解決する。
	grep -E '^[a-z]' apps/train/requirements-torch.txt | grep -v '^torch @' | sed 's/ \\$$//' > $(TMPDIR)/torch-constraints.txt
	cd apps/train && uv pip compile requirements-extra.in -c $(TMPDIR)/torch-constraints.txt $(PIP_LOCK) -o requirements-extra.txt
