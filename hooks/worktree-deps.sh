#!/usr/bin/env bash
# post-checkout: новый git worktree получает gitignored зависимости из основной копии.
# Установка: ln -s <клон ccfzf>/hooks/worktree-deps.sh <репо>/.git/hooks/post-checkout
# Всегда exit 0: код post-checkout становится кодом `git worktree add`.

# Старый HEAD из нулей бывает при создании worktree и при clone; clone - основная копия.
[[ $1 =~ ^0+$ ]] || exit 0
{ IFS= read -r gitdir; IFS= read -r common; } < <(git rev-parse --path-format=absolute --git-dir --git-common-dir)
[[ $gitdir != "$common" ]] || exit 0
main=$(git worktree list --porcelain | head -n 1)
main=${main#worktree }

# Есть в основной копии, нет здесь и git это игнорирует. $2 - `/` для каталога: шаблоны `dir/`.
wanted() { [[ -e $main/$1 && ! -e $1 && ! -L $1 ]] && git check-ignore -q -- "$1${2-}"; }

# Корневой node_modules - жёсткими ссылками: симлинк не годится, `npm ci` через него чистит основную копию.
# Остаток риска: правка файла внутри node_modules по месту видна в основной копии.
# vendor - обычной копией: он мал, а `tsc` пишет dist по месту.
for p in node_modules vendor/node-window-manager/{node_modules,dist,build}; do
  [[ -d $main/$p && ! -L $main/$p ]] && wanted "$p" / || continue
  trap 'rm -rf -- "$p"; exit 0' INT TERM
  how=-a
  [[ $p != node_modules ]] || how=-al
  if err=$({ mkdir -p "$(dirname "$p")" && cp "$how" -- "$main/$p" "$p"; } 2>&1); then
    # Кеши и скрытый lockfile npm пишутся по месту и через жёсткую ссылку попали бы в основную копию.
    [[ $p != node_modules ]] || rm -rf -- "$p"/{.vite,.vitest-cache,.cache,.package-lock.json}
  else
    rm -rf -- "$p"
    echo "worktree-deps: $p не скопирован: ${err%%$'\n'*}" >&2
  fi
  trap - INT TERM
done

for p in .venv data/private-patterns.txt; do
  slash=
  [[ ! -d $main/$p ]] || slash=/
  wanted "$p" "$slash" || continue
  if ! err=$({ mkdir -p "$(dirname "$p")" && ln -s -- "$main/$p" "$p"; } 2>&1); then
    echo "worktree-deps: $p не связан: ${err%%$'\n'*}" >&2
    continue
  fi
  git check-ignore -q -- "$p" && continue
  # Шаблон `.venv/` симлинк не ловит, и `git worktree remove` отказал бы без --force.
  ex=$common/info/exclude
  {
    mkdir -p "$common/info" &&
      { [[ ! -s $ex || -z $(tail -c 1 "$ex") ]] || echo >> "$ex"; } &&
      echo "/$p" >> "$ex"
  } 2>/dev/null || echo "worktree-deps: /$p не дописан в $ex" >&2
done
exit 0
