UV_CACHE_DIR ?= $(TMPDIR)/uv-cache
NPM_CACHE ?= $(TMPDIR)/npm-cache
export UV_CACHE_DIR

NODE_PACKAGES := api convert session web
PIP_LOCK := --generate-hashes --python-version 3.13 --python-platform x86_64-manylinux_2_28 \
	--only-binary :all: --exclude-newer "7 days" --no-header --no-annotate

.PHONY: build test fmt lock install user

## terraform applyの前に実行する。Terraformはここで作ったファイルをzipにしてアップロードする。
build: install build/pipeline-zip/orchestrator.py build/api/index.js web/dist/index.html

install:
	cd pipeline && uv sync
	cd train && uv sync
	for p in $(NODE_PACKAGES); do (cd $$p && npm ci --cache $(NPM_CACHE) --ignore-scripts --no-audit --no-fund) || exit 1; done

# startとorchestratorのzip。依存は純粋なPythonだけなので、手元(macOS)でもLinux向けと同じものが入る。
# 依存の取得に失敗すると空のフォルダが残り、フォルダを目標にしていたときは次のmakeで飛ばされて空のzipになった。
# 最後にコピーするファイルを目標にする。
build/pipeline-zip/orchestrator.py: pipeline/requirements-zip.txt pipeline/src/*.py
	rm -rf $(@D) && mkdir -p $(@D)
	uv pip install --target $(@D) --require-hashes --no-deps --only-binary :all: \
		--python-version 3.13 --python-platform x86_64-manylinux_2_28 -r pipeline/requirements-zip.txt
	cp pipeline/src/common.py pipeline/src/start.py pipeline/src/orchestrator.py $(@D)/

build/api/index.js: api/src/*.mjs api/package-lock.json
	cd api && npm run build

web/dist/index.html: web/index.html web/src/*.ts web/src/*.css web/package-lock.json
	cd web && npm run build

test:
	cd pipeline && uv run pytest -q
	cd train && uv run pytest -q
	for p in $(NODE_PACKAGES); do (cd $$p && npx vitest run) || exit 1; done

fmt:
	cd pipeline && uv run ruff format src tests
	cd train && uv run ruff format src tests
	npx prettier --write api convert session web --ignore-path .gitignore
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
	cd pipeline && uv pip compile requirements-cpu.in $(PIP_LOCK) -o requirements-cpu.txt
	cd pipeline && uv pip compile requirements-zip.in $(PIP_LOCK) -o requirements-zip.txt
	# torchとCUDAの依存(requirements-torch.txt)はGPU検証環境のロックを流用している。
	# 追加の依存は、そのロックと矛盾しないように制約を付けて解決する。
	grep -E '^[a-z]' train/requirements-torch.txt | grep -v '^torch @' | sed 's/ \\$$//' > $(TMPDIR)/torch-constraints.txt
	cd train && uv pip compile requirements-extra.in -c $(TMPDIR)/torch-constraints.txt $(PIP_LOCK) -o requirements-extra.txt
