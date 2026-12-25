# Sets git_dir and common_dir for the checkout at $1. $2 = link accepts a
# linked .git.
git_folder() {
  git_dir= common_dir=
  if [ -L "$1/.git" ] && [ "$2" != link ]; then return 1; fi
  if [ -d "$1/.git" ]; then
    git_dir=$1/.git
  elif [ -f "$1/.git" ]; then
    line=
    IFS= read -r line < "$1/.git" || [ -n "$line" ] || return 1
    case $line in
      "gitdir: "*) git_dir=${line#gitdir: } ;;
      *) return 1 ;;
    esac
    case $git_dir in
      /*) ;;
      *) git_dir=$1/$git_dir ;;
    esac
  else
    return 1
  fi
  [ -f "$git_dir/HEAD" ] || return 1
  git_dir=$(cd -P "$git_dir" 2>/dev/null && pwd -P) || return 1
  common_dir=$git_dir
  if [ -f "$git_dir/commondir" ]; then
    line=
    IFS= read -r line < "$git_dir/commondir" || [ -n "$line" ] || return 1
    common_dir=$(cd -P "$git_dir" && cd -P "$line" 2>/dev/null && pwd -P) || return 1
  fi
}

