# The same launcher runs before Codex on the local machine, over SSH and
# behind the write lease. Do not use the dispatcher's profile on an SSH host.
set -eu
fail_profile() { printf '%s\n' "Relay 无法建立隔离的 Codex 初始上下文：$1" >&2; exit 78; }
saved_mask=$(umask)
umask 077
native=${CODEX_HOME:-"$HOME/.codex"}
case "$native" in /*) ;; *) fail_profile 'CODEX_HOME 必须为绝对路径。';; esac
[ -d "$native" ] || mkdir -p "$native"
native=$(cd -P "$native" && pwd -P)
clean="$native/relay-profile-v1"
[ ! -L "$clean" ] || fail_profile '配置目录不能是符号链接。'
[ -d "$clean" ] || mkdir -p "$clean"
[ -d "$clean" ] && [ ! -L "$clean" ] && [ -O "$clean" ] || fail_profile '请检查目录所有权。'
for file in AGENTS.md AGENTS.override.md; do
  if [ -e "$clean/$file" ] || [ -L "$clean/$file" ]; then fail_profile "隔离目录中发现 $file"; fi
done

# Share the account's existing CLI sign-in and session storage in place. The
# launcher never reads account data, makes a credentials copy or links prompts.
# Keep provider settings and managed rules, but no skills, memory or hooks.
bind_profile() {
  # Keep trailing newlines visible while checking each symbolic link.
  for name in config.toml auth.json rules sessions archived_sessions session_index.jsonl; do
    dst="$clean/$name"
    case "$name" in
      sessions|archived_sessions) [ -d "$native/$name" ] || mkdir -p "$native/$name" ;;
      session_index.jsonl) ;;
      *) [ -e "$native/$name" ] || [ -L "$dst" ] || [ -e "$dst" ] || continue ;;
    esac
    if [ ! -L "$dst" ]; then
      # Another worker can finish this link between the two checks.
      [ ! -e "$dst" ] || [ -L "$dst" ] || fail_profile "已有非托管的 $name"
      ln -sn "../$name" "$dst" 2>/dev/null || [ -L "$dst" ] || fail_profile "$name"
    fi
    [ "$(readlink -n "$dst" && printf '.')" = "../$name." ] || fail_profile "非预期的 $name 链接"
  done
}
bind_profile

# Override user-configured model instruction files at process startup, before
# the app server resolves the thread's developer instructions.
base='You are a coding agent assigned one independent Relay task. Observe the runtime permissions and work only within the current task.'
file="$clean/relay-base-v1.md"
[ ! -L "$file" ] || fail_profile '基础说明不能是链接。'
if [ ! -e "$file" ]; then
  tmp="$clean/.base-$$"
  (set -C; printf '%s\n' "$base" > "$tmp") || fail_profile '无法初始化基础说明。'
  mv -f "$tmp" "$file"
fi
check_base() {
  IFS= read -r line && [ "$line" = "$base" ] || return 1
  if IFS= read -r line; then return 1; fi
  [ -z "$line" ]
}
[ ! -L "$file" ] && [ -f "$file" ] && check_base < "$file" || fail_profile '隔离基础说明已变更。'
export CODEX_HOME="$clean"
export CODEX_SQLITE_HOME=${CODEX_SQLITE_HOME:-"$native"}
unset CODEX_THREAD_ID CODEX_SESSION_ID
umask "$saved_mask"
exec "$@" -c "model_instructions_file=$file"
