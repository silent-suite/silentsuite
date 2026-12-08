#!/usr/bin/env bash
set -euo pipefail

# The directory itself is the lock. update.sh and close-signups.sh take the
# same lock, and replacing either script cannot change its inode.
lock_installation() {
  local lock_command
  lock_command="$(command -v flock || true)"
  if [ -z "$lock_command" ] && [ -x /usr/bin/flock ]; then lock_command=/usr/bin/flock; fi
  if [ -z "$lock_command" ]; then
    [ "$#" -eq 0 ] || die "flock is required for a version upgrade."
    return
  fi
  exec 9<"$INSTALL_DIR"
  "$lock_command" -n 9 || die "Another SilentSuite maintenance command is running."
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

usage() {
  echo 'Usage: ./update.sh [upgrade --version TAG | upgrade --install-dir DIR]' >&2
  exit 2
}

manifest_get() {
  jq -er --arg field "$2" '.[$field] | strings' "$1/server-image.json"
}

image_ref() {
  printf '%s@%s\n' "$(manifest_get "$1" imageRepository)" "$(manifest_get "$1" indexDigest)"
}

valid_version() {
  [[ "$1" =~ ^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(-beta(\.([1-9][0-9]{0,5}))?)?$ ]]
}

version_order() {
  local tag="$1" major minor patch beta
  valid_version "$tag" || return 1
  major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}" patch="${BASH_REMATCH[3]}"
  if [ -z "${BASH_REMATCH[4]}" ]; then beta=1000000; else beta="${BASH_REMATCH[6]:-0}"; fi
  printf '%06d%06d%06d%07d\n' "$major" "$minor" "$patch" "$beta"
}

assert_plain_file() {
  [ -f "$1" ] && [ ! -L "$1" ] || die "Expected a regular file at $1."
}

publisher_for() {
  case "$(manifest_get "$1" imageRepository)" in
    ghcr.io/silent-suite/silentsuite-server) printf '%s\n' current ;;
    ghcr.io/silentsuite-io/silentsuite-server) printf '%s\n' transferred ;;
    *) die "This release does not name a recognized SilentSuite server image." ;;
  esac
}

stage_verified() {
  bash "$SCRIPT_DIR/install.sh" --verify-upgrade "$1" --version "$2" --stage-only "$3"
}

compose_at() {
  local directory="$1" env_file="$2" with_proxy="$3"
  shift 3
  local options=(--project-directory "$INSTALL_DIR" --env-file "$env_file"
    -p "$PROJECT" -f "$directory/docker-compose.yml")
  if [ "$with_proxy" = yes ] && [ -f "$INSTALL_DIR/docker-compose.override.yml" ]; then
    options+=(-f "$INSTALL_DIR/docker-compose.override.yml")
  fi
  docker compose "${options[@]}" "$@"
}

compose_live() {
  compose_at "$INSTALL_DIR" "$INSTALL_DIR/.env" yes "$@"
}

container_field() {
  docker container inspect --format "$2" "$1"
}

assert_generated_override() {
  local override="$INSTALL_DIR/docker-compose.override.yml" proxy
  [ -e "$override" ] || [ -L "$override" ] || return 0
  assert_plain_file "$override"
  proxy="$(sed -n 's/^    name: //p' "$override")"
  [[ "$proxy" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "The proxy network name is unsupported."
  cmp -s "$override" - <<OVERRIDE || die "Only the installer-generated proxy override is supported."
# Auto-generated: connects the server to your reverse proxy network.
# Delete this file if you no longer need proxy network integration.
services:
  server:
    networks:
      - silentsuite
      - proxy

networks:
  silentsuite:
    driver: bridge
  proxy:
    external: true
    name: $proxy
OVERRIDE
}

assert_local_settings() {
  local extra
  for extra in compose.yml compose.yaml compose.override.yml compose.override.yaml \
    docker-compose.yaml docker-compose.override.yaml; do
    [ ! -e "$extra" ] && [ ! -L "$extra" ] || die "Unsupported Compose file $extra."
  done
  [ -z "${COMPOSE_FILE:-}${COMPOSE_ENV_FILES:-}${COMPOSE_PROFILES:-}" ] ||
    die "Unset Compose file, environment-file and profile overrides first."
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?COMPOSE_(FILE|ENV_FILES|PROFILES)[[:space:]]*=' .env; then
    die "Custom Compose file, environment-file and profile settings are unsupported."
  fi
  assert_generated_override
}

assert_service() {
  local cid="$1" service="$2" expected_image="$3" expected_config="$4" format
  [ "$(container_field "$cid" '{{.Id}}')" = "$cid" ] || die "The $service container is ambiguous."
  [ "$(container_field "$cid" '{{.Image}}')" = "$expected_image" ] || die "The running $service image differs from the verified release."
  [ "$(container_field "$cid" '{{.State.Health.Status}}')" = healthy ] || die "The $service container is not healthy."
  format='{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "com.docker.compose.project.working_dir"}}|{{index .Config.Labels "com.docker.compose.config-hash"}}'
  [ "$(container_field "$cid" "$format")" = "$PROJECT|$service|$INSTALL_DIR|$expected_config" ] ||
    die "The running $service settings differ from the installed Compose configuration."
}

service_hash() {
  awk -v service="$1" '$1 == service { print $2 }' "$2"
}

assert_live_bindings() {
  local cid="$1" service="$2" network_json port_json
  network_json="$(jq -c --arg service "$service" '
    . as $config | [$config.services[$service].networks | keys[] | $config.networks[.].name] | sort
  ' "$3")"
  port_json="$(jq -c --arg service "$service" '
    [.services[$service].ports[]? | [(.target | tostring) + "/" + .protocol, .host_ip, (.published | tostring)]] | sort
  ' "$3")"
  docker container inspect "$cid" | jq -e --arg service "$service" --arg dir "$INSTALL_DIR" \
    --argjson networks "$network_json" --argjson ports "$port_json" '
    .[0] | .State.Running and (.State.Paused | not) and
    (.NetworkSettings.Networks | keys == $networks) and
    ([(.HostConfig.PortBindings // {}) | to_entries[] | .key as $port |
      .value[] | [$port, .HostIp, .HostPort]] | sort) == $ports and
    (if $service == "server" then
      ([.Mounts[] | {Type,Source,Destination,RW}] | sort_by(.Destination)) == ([
        {Type:"volume", Source:null, Destination:"/data", RW:true},
        {Type:"bind", Source:($dir+"/etebase-server.ini"), Destination:"/etc/etebase-server/etebase-server.ini", RW:false},
        {Type:"bind", Source:($dir+"/success.html"), Destination:"/app/etebase_server/templates/success.html", RW:false}
      ] | sort_by(.Destination) | map(if .Type == "volume" then .Source = $volume else . end))
    else
      (.Mounts | length == 1 and .[0].Type == "volume" and .[0].Destination == "/var/lib/postgresql/data" and .[0].RW)
    end)
  ' --arg volume "$(container_field "$cid" '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}')" >/dev/null ||
    die "The running $service has unsupported mounts or networks."
}

volume_at() {
  container_field "$1" '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{end}}{{end}}'
}

assert_standard_volume() {
  local name="$1" purpose="$2"
  [ "$name" = "${PROJECT}_$purpose" ] || die "Unexpected $purpose volume name."
  [ "$(docker volume inspect --format '{{.Driver}}|{{.Scope}}|{{len .Options}}|{{index .Labels "com.docker.compose.project"}}|{{index .Labels "com.docker.compose.volume"}}' "$name")" = "local|local|0|$PROJECT|$purpose" ] ||
    die "The $purpose volume is not a standard local Compose volume."
}

assert_secret_path() {
  KEY_PATH="$(awk '
    /^[[:space:]]*\[/ { global = ($0 ~ /^[[:space:]]*\[global\][[:space:]]*$/); globals += global }
    global && /^[[:space:]]*secret_file[[:space:]]*=/ { count++; sub(/^[^=]*=[[:space:]]*/, ""); sub(/[[:space:]]*$/, ""); path = $0 }
    END { if (globals == 1 && count == 1) print path }
  ' etebase-server.ini)"
  [[ "$KEY_PATH" =~ ^/data/[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$ ]] &&
    [[ "$KEY_PATH" != */../* && "$KEY_PATH" != */./* && "$KEY_PATH" != */.. && "$KEY_PATH" != */. ]] ||
    die "The server key must be a regular file inside /data for an upgrade."
}

key_digest() {
  local image="$1"
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=volume,src=$SERVER_VOLUME,dst=/data,readonly,volume-nocopy" \
    --entrypoint sh "$image" -ec '
      [ -f "$1" ] && [ -s "$1" ] && [ "$(readlink -f "$1")" = "$1" ]
      sha256sum "$1" | cut -d" " -f1
    ' sh "$KEY_PATH"
}

assert_space() {
  local database_bytes volume_bytes free_kib
  database_bytes="$(docker exec "$POSTGRES_ID" sh -ec '
    exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atqc "select pg_database_size(current_database())"
  ')"
  volume_bytes="$(docker exec "$SOURCE_ID" du -sk /data | awk 'NR == 1 { print $1 }')"
  free_kib="$(df -Pk "$RUN_DIR" | awk 'NR == 2 { print $4 }')"
  [[ "$database_bytes" =~ ^[0-9]+$ && "$volume_bytes" =~ ^[0-9]+$ && "$free_kib" =~ ^[0-9]+$ ]] ||
    die "Could not estimate space for the backup."
  [ "$free_kib" -gt "$((2 * (database_bytes / 1024 + volume_bytes) + 16384))" ] ||
    die "There is not enough free space for the upgrade backup."
}

atomic_copy() {
  cp -p -- "$1" "$RUN_DIR/replacement"
  sync -f "$RUN_DIR/replacement"
  mv -fT -- "$RUN_DIR/replacement" "$2"
}

record_phase() {
  printf '%s %s\n' "$1" "${RUN_DIR##*/}" > "$RUN_DIR/next-state"
  sync -f "$RUN_DIR/next-state"
  mv -fT -- "$RUN_DIR/next-state" "$JOURNAL"
  sync -f "$INSTALL_DIR"
}

read_phase() {
  assert_plain_file "$JOURNAL"
  read -r PHASE run_name extra < "$JOURNAL"
  [[ "$run_name" =~ ^run\.[A-Za-z0-9]+$ && -z "$extra" ]] || die "The upgrade recovery record is invalid."
  RUN_DIR="$HISTORY/$run_name"
  [ -d "$RUN_DIR" ] && [ ! -L "$RUN_DIR" ] || die "The upgrade recovery files are missing."
}

clear_phase() {
  rm -- "$JOURNAL"
  sync -f "$INSTALL_DIR"
}

stop_target() {
  local name="$1" id found_project found_image
  id="$(docker ps --all --no-trunc --quiet --filter "name=^/${name}$")" || return 1
  [ -n "$id" ] || return 0
  found_project="$(container_field "$id" '{{index .Config.Labels "com.docker.compose.project"}}')" || return 1
  found_image="$(container_field "$id" '{{.Image}}')" || return 1
  [ "$found_project" = "$PROJECT" ] || return 1
  if [ "$found_image" = "$SOURCE_IMAGE_ID" ] && [ "$id" = "$SOURCE_ID" ]; then
    [ "$(container_field "$id" '{{.State.Running}}')" = false ] || docker stop "$id" >/dev/null
    return
  fi
  [ "$found_image" = "$TARGET_IMAGE_ID" ] || return 1
  [ "$(container_field "$id" '{{.State.Running}}')" = false ] || docker stop "$id" >/dev/null
}

recover_interrupted() {
  read_phase
  read -r PROJECT SOURCE_ID SOURCE_IMAGE_ID TARGET_IMAGE_ID < "$RUN_DIR/identity"
  case "$PHASE" in
    quiescing)
      # Target Compose and .env are still untouched. Restore the installed
      # helper scripts and resume this exact old container, without recreating it.
      [ "$(container_field "$SOURCE_ID" '{{.Image}}')" = "$SOURCE_IMAGE_ID" ] ||
        die "The original container changed. Keep the recovery record and inspect the stack."
      atomic_copy "$RUN_DIR/source/update.sh" "$INSTALL_DIR/update.sh"
      atomic_copy "$RUN_DIR/source/close-signups.sh" "$INSTALL_DIR/close-signups.sh"
      docker start "$SOURCE_ID" >/dev/null
      wait_healthy "$SOURCE_ID"
      clear_phase
      echo "The original version is running. Run the upgrade again to retry." >&2
      return 1
      ;;
    migration)
      # Either command may find a stopped container if the process died before
      # starting it. The exact project and local image ID constrain what we stop.
      if ! stop_target "${PROJECT}-upgrade-check" || ! stop_target silentsuite-server; then
        echo "Could not confirm all server containers are stopped. Inspect the stack before recovery." >&2
      fi
      printf 'The target may have changed the database. Keep this stack stopped.\n' >&2
      printf 'Backup: %s/backup\nOriginal release files: %s/source\n' "$RUN_DIR" "$RUN_DIR" >&2
      printf 'Follow the fresh-volume recovery steps in %s/target/SELF-HOSTING.md.\n' "$RUN_DIR" >&2
      return 1
      ;;
    committed)
      clear_phase
      echo "The preceding upgrade had already completed." >&2
      ;;
    *) die "The upgrade recovery phase is invalid." ;;
  esac
}

wait_healthy() {
  local cid="$1" status attempt
  for ((attempt=0; attempt<60; attempt++)); do
    status="$(container_field "$cid" '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}')"
    case "$status" in
      running\|healthy) return 0 ;;
      exited\|*|dead\|*|running\|unhealthy) break ;;
    esac
    sleep 2
  done
  die "The server failed its health check."
}

on_upgrade_exit() {
  local status=$?
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ] && [ -f "$JOURNAL" ]; then
    # Keep normal errexit semantics inside recovery. The explicit return status
    # belongs to the failed upgrade even when the previous version resumes.
    recover_interrupted
  fi
  exit "$status"
}

find_installed_stack() {
  local directory_label configs expected_configs
  SOURCE_ID="$(container_field silentsuite-server '{{.Id}}')"
  POSTGRES_ID="$(container_field silentsuite-postgres '{{.Id}}')"
  PROJECT="$(container_field "$SOURCE_ID" '{{index .Config.Labels "com.docker.compose.project"}}')"
  [[ "$PROJECT" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "Cannot identify the Compose project."
  directory_label='{{index .Config.Labels "com.docker.compose.project.working_dir"}}'
  configs='{{index .Config.Labels "com.docker.compose.project.config_files"}}'
  expected_configs="$INSTALL_DIR/docker-compose.yml"
  if [ -f docker-compose.override.yml ]; then expected_configs+=",$INSTALL_DIR/docker-compose.override.yml"; fi
  for id in "$SOURCE_ID" "$POSTGRES_ID"; do
    [ "$(container_field "$id" "$directory_label")" = "$INSTALL_DIR" ] &&
      [ "$(container_field "$id" "$configs")" = "$expected_configs" ] ||
      die "The running stack belongs to another installation or used different Compose files."
  done
  [ "$(compose_live ps --all --quiet server)" = "$SOURCE_ID" ] &&
    [ "$(compose_live ps --all --quiet postgres)" = "$POSTGRES_ID" ] ||
    die "Expected one server and one PostgreSQL container in the Compose project."
}

check_effective_config() {
  compose_live config --format json > "$RUN_DIR/source-config"
  compose_at "$RUN_DIR/target" "$RUN_DIR/target-env" yes config --format json > "$RUN_DIR/target-config"
  compose_live config --hash '*' > "$RUN_DIR/source-hashes"
  compose_at "$RUN_DIR/target" "$RUN_DIR/target-env" yes config --hash '*' > "$RUN_DIR/target-hashes"

  jq -e --arg server "$SOURCE_IMAGE" --arg pg "$POSTGRES_IMAGE" '
    (.services | keys == ["postgres", "server"]) and
    (.volumes | keys == ["pgdata", "server_data"]) and
    .services.server.image == $server and .services.postgres.image == $pg
  ' "$RUN_DIR/source-config" >/dev/null || die "The effective images or services do not match the verified source."
  jq -e --arg server "$TARGET_IMAGE" '.services.server.image == $server' "$RUN_DIR/target-config" >/dev/null ||
    die "The effective server image does not match the verified target."
  cmp -s <(jq -S 'del(.services.server.image)' "$RUN_DIR/source-config") \
    <(jq -S 'del(.services.server.image)' "$RUN_DIR/target-config") ||
    die "The target changes the installed Compose services or resource bindings."

  assert_service "$SOURCE_ID" server "$SOURCE_IMAGE_ID" "$(service_hash server "$RUN_DIR/source-hashes")"
  assert_service "$POSTGRES_ID" postgres "$POSTGRES_IMAGE_ID" "$(service_hash postgres "$RUN_DIR/source-hashes")"
  assert_live_bindings "$SOURCE_ID" server "$RUN_DIR/source-config"
  assert_live_bindings "$POSTGRES_ID" postgres "$RUN_DIR/source-config"
  local network
  network="$(jq -er '.networks.silentsuite.name' "$RUN_DIR/source-config")"
  docker network inspect "$network" |
    jq -e --arg server "$SOURCE_ID" --arg postgres "$POSTGRES_ID" '
      .[0] | .Driver == "bridge" and (.Containers | keys == ([$server, $postgres] | sort))
    ' >/dev/null || die "Only the installed services may use the private Compose network during an upgrade."
  SERVER_VOLUME="$(volume_at "$SOURCE_ID")"
  POSTGRES_VOLUME="$(volume_at "$POSTGRES_ID")"
  assert_standard_volume "$SERVER_VOLUME" server_data
  assert_standard_volume "$POSTGRES_VOLUME" pgdata
}

verify_backup() {
  bash "$RUN_DIR/target/backup.sh" verify "$RUN_DIR/backup"
  local metadata="$RUN_DIR/backup/backup-metadata.txt" archive_digest
  grep -qxF "compose_project=$PROJECT" "$metadata"
  grep -qxF "server_volume=$SERVER_VOLUME" "$metadata"
  grep -qxF "postgres_volume=$POSTGRES_VOLUME" "$metadata"
  grep -qxF "server_image_id=$SOURCE_IMAGE_ID" "$metadata"
  grep -qxF 'secret_file_scope=archived' "$metadata"
  archive_digest="$(tar -xOzf "$RUN_DIR/backup/server-data.tar.gz" "./${KEY_PATH#/data/}" | sha256sum | cut -d' ' -f1)"
  [ "$archive_digest" = "$SOURCE_KEY_DIGEST" ] || die "The backup does not contain the original server key."
}

activate_target() {
  local candidate_name="${PROJECT}-upgrade-check" candidate_id target_id
  record_phase migration
  if [ "$MIGRATE_VOLUME_OWNER" = yes ]; then
    # The source has stopped and its archive and key have been verified. Mount
    # only the admitted local volume. The server itself always starts non-root.
    docker run --rm --network none --read-only --user 0:0 --cap-drop ALL \
      --cap-add CHOWN --cap-add DAC_OVERRIDE --security-opt no-new-privileges \
      --mount "type=volume,src=$SERVER_VOLUME,dst=/data,volume-nocopy" \
      --entrypoint /usr/local/libexec/upgrade-volume-owner "$TARGET_IMAGE_ID"
  fi
  # Run on the private database network with no published ports or proxy
  # attachment. --rm overrides the configured restart policy.
  compose_at "$RUN_DIR/target" "$RUN_DIR/target-env" no run --no-deps --pull never \
    --rm -d --name "$candidate_name" server >/dev/null
  candidate_id="$(container_field "$candidate_name" '{{.Id}}')"
  wait_healthy "$candidate_id"
  [ "$(container_field "$candidate_id" '{{.Image}}')" = "$TARGET_IMAGE_ID" ]
  [ "$(volume_at "$candidate_id")" = "$SERVER_VOLUME" ]
  docker exec "$candidate_id" python /app/manage.py migrate --check >/dev/null
  [ "$(key_digest "$TARGET_IMAGE_ID")" = "$SOURCE_KEY_DIGEST" ] || die "The server key changed on the target."
  docker stop "$candidate_id" >/dev/null

  for file in "${MANAGED_FILES[@]}"; do
    atomic_copy "$RUN_DIR/target/$file" "$INSTALL_DIR/$file"
  done
  atomic_copy "$RUN_DIR/target-env" "$INSTALL_DIR/.env"
  sync -f "$INSTALL_DIR"
  # PostgreSQL keeps its original container. Compose cannot swap in a different
  # dependency while starting the server.
  compose_live up --pull never --no-deps --force-recreate --no-start server
  target_id="$(container_field silentsuite-server '{{.Id}}')"
  docker update --restart no "$target_id" >/dev/null
  docker start "$target_id" >/dev/null
  wait_healthy "$target_id"
  assert_service "$target_id" server "$TARGET_IMAGE_ID" "$(service_hash server "$RUN_DIR/target-hashes")"
  assert_service "$POSTGRES_ID" postgres "$POSTGRES_IMAGE_ID" "$(service_hash postgres "$RUN_DIR/target-hashes")"
  assert_live_bindings "$target_id" server "$RUN_DIR/target-config"
  [ "$(volume_at "$target_id")" = "$SERVER_VOLUME" ]
  [ "$(volume_at "$POSTGRES_ID")" = "$POSTGRES_VOLUME" ]
  docker exec "$target_id" python /app/manage.py migrate --check >/dev/null
  docker update --restart unless-stopped "$target_id" >/dev/null
  record_phase committed
  clear_phase
}

run_upgrade() {
  local target_tag="$1" staged="$2" source_tag source_publisher src_order target_order target_publisher file
  for command in docker jq sync sha256sum; do
    command -v "$command" >/dev/null || die "$command is required for an upgrade."
  done
  docker compose version >/dev/null || die "Docker Compose v2 is required for an upgrade."
  # Prevent an image/volume lookup on one daemon and file updates on another.
  [ -z "${DOCKER_HOST:-}${DOCKER_CONTEXT:-}" ] || die "Use the local Docker context for an upgrade."
  [[ "$(docker context inspect --format '{{.Endpoints.docker.Host}}')" == unix://* ]] ||
    die "Use the local Docker context for an upgrade."
  if [ -e "$JOURNAL" ] || [ -L "$JOURNAL" ]; then
    recover_interrupted
    return
  fi
  assert_plain_file "$SCRIPT_DIR/install.sh"
  for file in .env etebase-server.ini "${MANAGED_FILES[@]}"; do assert_plain_file "$file"; done
  assert_local_settings
  assert_secret_path
  source_tag="$(manifest_get "$INSTALL_DIR" tag)"
  source_publisher="$(publisher_for "$INSTALL_DIR")"
  src_order="$(version_order "$source_tag")" || die "The installed version is outside the supported upgrade path."
  local minimum
  minimum="$(version_order v0.5.21-beta.2)"
  [[ "$src_order" > "$minimum" || "$src_order" == "$minimum" ]] ||
    die "The upgrade requires v0.5.21-beta.2 or a later compatible release."
  if [ "$staged" = yes ]; then
    assert_plain_file "$SCRIPT_DIR/server-image.json"
    target_tag="$(manifest_get "$SCRIPT_DIR" tag)"
    target_publisher="$(publisher_for "$SCRIPT_DIR")"
  fi
  target_order="$(version_order "$target_tag")" || die "Enter a valid SilentSuite release tag."
  [[ "$target_order" > "$src_order" ]] || die "Choose a version newer than $source_tag."
  [[ "${target_order:0:6}" == "${src_order:0:6}" ]] || die "This upgrade does not support a major version change."
  [ "$(grep -c '^SILENTSUITE_SERVER_IMAGE=' .env)" = 1 ] || die "Expected one managed server image pin in .env."
  find_installed_stack

  if [ ! -e "$HISTORY" ]; then mkdir -m 700 -- "$HISTORY"; fi
  [ -d "$HISTORY" ] && [ ! -L "$HISTORY" ] &&
    [ -n "$(find "$HISTORY" -maxdepth 0 -uid "$(id -u)" ! -perm /077 -print)" ] ||
    die "The upgrade backup directory must be private and owned by this user."
  RUN_DIR="$(mktemp -d "$HISTORY/run.XXXXXXXX")"
  assert_space
  stage_verified "$source_publisher" "$source_tag" "$RUN_DIR/source"
  for file in "${MANAGED_FILES[@]}"; do
    cmp -s "$file" "$RUN_DIR/source/$file" || die "$file differs from the verified installed release."
  done
  if [ "$staged" = yes ]; then
    stage_verified "$target_publisher" "$target_tag" "$RUN_DIR/target"
    for file in server-image.json update.sh "silentsuite-self-host-$target_tag.tar.gz" "silentsuite-self-host-$target_tag.tar.gz.sha256"; do
      assert_plain_file "$SCRIPT_DIR/$file"
      cmp -s "$SCRIPT_DIR/$file" "$RUN_DIR/target/$file" || die "The staged release no longer matches the published release."
    done
  elif [ "$source_publisher" = current ]; then
    if stage_verified current "$target_tag" "$RUN_DIR/target"; then
      target_publisher=current
    else
      stage_verified transferred "$target_tag" "$RUN_DIR/target"
      target_publisher=transferred
    fi
  else
    stage_verified transferred "$target_tag" "$RUN_DIR/target"
    target_publisher=transferred
  fi
  [ "$source_publisher" != transferred ] || [ "$target_publisher" = transferred ] ||
    die "Upgrading back to the former publisher is unsupported."

  SOURCE_IMAGE="$(image_ref "$RUN_DIR/source")"
  TARGET_IMAGE="$(image_ref "$RUN_DIR/target")"
  [ "$(grep '^SILENTSUITE_SERVER_IMAGE=' .env)" = "SILENTSUITE_SERVER_IMAGE=$SOURCE_IMAGE" ] ||
    die "The .env image pin does not match the installed release."
  SOURCE_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$SOURCE_IMAGE")"
  TARGET_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$TARGET_IMAGE")"
  POSTGRES_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$POSTGRES_IMAGE")"
  for id in "$SOURCE_IMAGE_ID" "$TARGET_IMAGE_ID" "$POSTGRES_IMAGE_ID"; do
    [[ "$id" =~ ^sha256:[0-9a-f]{64}$ ]] || die "A verified image is missing locally."
  done
  [ "$SOURCE_IMAGE_ID" != "$TARGET_IMAGE_ID" ] || die "Both releases resolve to the same image."
  sed "s|^SILENTSUITE_SERVER_IMAGE=.*$|SILENTSUITE_SERVER_IMAGE=$TARGET_IMAGE|" .env > "$RUN_DIR/target-env"
  check_effective_config
  SOURCE_KEY_DIGEST="$(key_digest "$SOURCE_IMAGE_ID")" || die "The server key is missing or unreadable."
  [[ "$SOURCE_KEY_DIGEST" =~ ^[0-9a-f]{64}$ ]] || die "Could not verify the server key."
  MIGRATE_VOLUME_OWNER=no
  local target_key_digest
  if ! target_key_digest="$(key_digest "$TARGET_IMAGE_ID" 2>/dev/null)" || [ "$target_key_digest" != "$SOURCE_KEY_DIGEST" ]; then
    # Only the historical identity transition has an automatic migration.
    # Refuse any other unreadable target before stopping the source.
    local preflight=(--rm --read-only --network none --cap-drop ALL --security-opt no-new-privileges --entrypoint sh)
    docker run "${preflight[@]}" --mount "type=volume,src=$SERVER_VOLUME,dst=/data,readonly,volume-nocopy" \
      "$SOURCE_IMAGE_ID" -ec '
        [ "$(id -u):$(id -g)" = 100:101 ] &&
        [ "$(stat -c %u:%g /data)" = 100:101 ] &&
        [ "$(stat -c %u:%g "$1")" = 100:101 ]
      ' sh "$KEY_PATH" &&
      docker run "${preflight[@]}" "$TARGET_IMAGE_ID" -ec \
        '[ "$(id -u):$(id -g)" = 101:102 ] && [ -x /usr/local/libexec/upgrade-volume-owner ]' ||
      die "The target cannot read the server key and has no compatible ownership migration."
    MIGRATE_VOLUME_OWNER=yes
  fi
  printf '%s %s %s %s\n' "$PROJECT" "$SOURCE_ID" "$SOURCE_IMAGE_ID" "$TARGET_IMAGE_ID" > "$RUN_DIR/identity"
  rm -- "$RUN_DIR/source-config"

  printf 'Upgrading SilentSuite from %s to %s (Compose project %s).\n' "$source_tag" "$target_tag" "$PROJECT"
  printf 'Sync will be unavailable while the backup is taken and the new version is checked.\n'
  printf 'Private backup: %s/backup\n' "$RUN_DIR"
  trap on_upgrade_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  record_phase quiescing
  # Install the lock/journal-aware helpers before the version pin can change.
  atomic_copy "$RUN_DIR/target/update.sh" "$INSTALL_DIR/update.sh"
  atomic_copy "$RUN_DIR/target/close-signups.sh" "$INSTALL_DIR/close-signups.sh"
  sync -f "$INSTALL_DIR"
  docker stop "$SOURCE_ID" >/dev/null
  bash "$RUN_DIR/target/backup.sh" backup-for-upgrade "$RUN_DIR/backup" "$PROJECT" "$SOURCE_ID" "$POSTGRES_ID"
  verify_backup
  activate_target
  rm -- "$RUN_DIR/target-config" "$RUN_DIR/target-env"
  printf 'Upgrade complete. SilentSuite %s is healthy.\n' "$target_tag"
}

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
INSTALL_DIR="$SCRIPT_DIR"
POSTGRES_IMAGE="postgres@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e"
MANAGED_FILES=(.env.example SELF-HOSTING.md backup.sh close-signups.sh docker-compose.yml install.sh server-image.json success.html update.sh verify.sh)

if [ "$#" -gt 0 ]; then
  [ "$#" -eq 3 ] && [ "$1" = upgrade ] && [ -n "$3" ] || usage
  case "$2" in
    --version) target="$3"; staged=no ;;
    --install-dir) INSTALL_DIR="$(cd -- "$3" && pwd -P)"; target=""; staged=yes ;;
    *) usage ;;
  esac
fi

cd -- "$INSTALL_DIR"
JOURNAL="$INSTALL_DIR/.silentsuite-upgrade-active"
HISTORY="$INSTALL_DIR/.silentsuite-upgrades"
lock_installation "$@"
if [ "$#" -gt 0 ]; then
  umask 077
  [ -n "$(find "$INSTALL_DIR" -maxdepth 0 -uid "$(id -u)" ! -perm /022 -print)" ] ||
    die "The installation directory must be owned by this user and cannot be writable by other users."
  run_upgrade "$target" "$staged"
  exit
fi
if [ -e "$JOURNAL" ] || [ -L "$JOURNAL" ]; then
  die "An upgrade needs attention. Repeat the upgrade command to see recovery instructions."
fi

if docker compose version &>/dev/null; then
  COMPOSE="docker compose"
elif command -v docker-compose &>/dev/null; then
  COMPOSE="docker-compose"
else
  echo "ERROR: 'docker compose' is not available."
  exit 1
fi

echo "Pulling pinned images..."
$COMPOSE pull

echo "Recreating containers..."
$COMPOSE up -d

echo ""
echo "Waiting for services to become healthy..."

MAX_WAIT=120
ELAPSED=0
while [ $ELAPSED -lt $MAX_WAIT ]; do
  HEALTHY=0

  for container in silentsuite-postgres silentsuite-server; do
    status=$(docker inspect --format='{{.State.Health.Status}}' "$container" 2>/dev/null || echo "unknown")
    if [ "$status" = "healthy" ]; then
      HEALTHY=$((HEALTHY + 1))
    fi
  done

  if [ "$HEALTHY" -ge 2 ]; then
    echo "All services healthy."
    break
  fi

  sleep 5
  ELAPSED=$((ELAPSED + 5))
  echo "  $HEALTHY/2 services healthy ($ELAPSED/${MAX_WAIT}s)..."
done

if [ "$HEALTHY" -lt 2 ]; then
  echo ""
  echo "WARNING: Not all services are healthy after ${MAX_WAIT}s."
  echo "Run '$COMPOSE logs' to troubleshoot."
  exit 1
fi

echo ""
echo "Restart complete — the stack is running the exact images this release pinned."
echo "This script does not change SilentSuite versions."
echo ""
echo "If your reverse proxy reaches the server over a Docker network,"
echo "make sure TRUSTED_PROXY_IPS in .env contains that proxy container's"
echo "exact IP, then run: $COMPOSE up -d --force-recreate server"
