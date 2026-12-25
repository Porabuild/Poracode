# Lists the repositories of the current folder as groups of four fields, each
# ended by a NUL: kind, relative path, Git folder, common Git folder. Mirrors
# `scan_native` in discovery.rs. Links are never followed. $1 limits the number
# of folders looked at.
limit=$1
count=0
[ -r . ] && [ -x . ] || { echo "Cannot read the project folder." >&2; exit 1; }
root=$(pwd -P) || exit 1

emit() { printf '%s\0%s\0%s\0%s\0' "$1" "$2" "$git_dir" "$common_dir"; }

if git_folder "$root" link; then
  emit root ''
else
  up=$root
  while [ "$up" != / ]; do
    up=${up%/*}
    [ -n "$up" ] || up=/
    if git_folder "$up" link; then
      emit outer ''
      break
    fi
  done
fi
git_dir= common_dir=

# The first path segments of `ignored_tree` in poracode-paths, so a large build
# folder is not searched. The host filters the reported paths by the full rule.
skipped() {
  case ${1##*/} in
    .git | node_modules | .next | dist | build | .turbo | __pycache__ | .venv | .vite | .cache | .swc | .parcel-cache | .tmp) return 0 ;;
    *) return 1 ;;
  esac
}

# Reports the repositories directly inside $1, which is empty or ends in a slash.
look() {
  for entry in "./$1"* "./$1".[!.]*; do
    if [ -L "$entry" ] || [ ! -d "$entry" ]; then continue; fi
    count=$((count + 1))
    if [ "$count" -gt "$limit" ]; then
      truncated=1
      return
    fi
    if skipped "$entry"; then continue; fi
    if git_folder "$entry"; then
      emit found "${entry#./}"
    fi
  done
}
truncated=
look ''
if [ -z "$truncated" ]; then
  for parent in ./* ./.[!.]*; do
    if [ -L "$parent" ] || [ ! -d "$parent" ]; then continue; fi
    if skipped "$parent"; then continue; fi
    if git_folder "$parent"; then continue; fi
    git_dir= common_dir=
    emit folder "${parent#./}"
    look "${parent#./}/"
    if [ -n "$truncated" ]; then break; fi
  done
fi
git_dir= common_dir=
if [ -n "$truncated" ]; then emit truncated ''; fi
emit end ''
