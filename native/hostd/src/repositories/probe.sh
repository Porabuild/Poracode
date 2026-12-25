# Looks at each folder in "$@" after the first argument and prints three fields
# for it, each ended by a NUL: state, Git folder, common Git folder. Mirrors
# `probe_folder` in discovery.rs. With $1 = inside, the folders are relative and
# must stay inside the current folder once links are resolved.
scope=$1
shift
root=$(pwd -P) || exit 1

for folder in "$@"; do
  git_dir= common_dir=
  case $folder in
    /*) ;;
    *) folder=./$folder ;;
  esac
  if ! real=$(cd -P "$folder" 2>/dev/null && pwd -P); then
    state=missing
  else
    state=
    if [ "$scope" = inside ]; then
      case $real/ in
        "${root%/}"/*) ;;
        *) state=outside ;;
      esac
    fi
    if [ -z "$state" ]; then
      if git_folder "$real" link; then
        state=ready
      else
        state=empty git_dir= common_dir=
      fi
    fi
  fi
  printf '%s\0%s\0%s\0' "$state" "$git_dir" "$common_dir"
done
